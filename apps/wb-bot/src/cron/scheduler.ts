import type { Logger } from 'pino';
import { cronMatches, cronMinuteKey, parseCron } from '../../../../packages/core/src/cron/cron-expr.js';
import type { BindingStore, ScheduledTask } from '../binding/store.js';

/** Checked a few times a minute so a minute is never skipped while the bot is up. */
const TICK_MS = 20_000;

export type CronSchedulerOptions = {
  store: Pick<BindingStore, 'listScheduledTasks' | 'claimScheduledFire' | 'setScheduledTaskStatus' | 'setScheduledTaskEnabled'>;
  botId: string;
  /** The task's previous run (or a follow-up of it) is still going. */
  isBusy: (task: ScheduledTask) => boolean;
  /** WB_ALLOWED_OPEN_IDS check; an owner taken off the list loses their tasks. */
  isAllowed: (openId: string) => boolean;
  /** Posts the task's message and starts the run. */
  fire: (task: ScheduledTask) => Promise<void>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  now?: () => Date;
  tickMs?: number;
};

/**
 * Fires /cron tasks in the bot's process. Each tick fires the enabled tasks whose expression
 * matches the current minute; claimScheduledFire makes that at-most-once per minute, so a
 * restart within the minute does not fire twice. Minutes the bot was down are not made up.
 */
export class CronScheduler {
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly options: CronSchedulerOptions) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.options.tickMs ?? TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Fires what is due now; returns the ids it started (for tests). */
  tick(): number[] {
    const { store, botId, logger } = this.options;
    const now = this.options.now?.() ?? new Date();
    const minute = cronMinuteKey(now);
    const started: number[] = [];
    for (const task of store.listScheduledTasks(botId)) {
      if (!task.enabled) continue;
      try {
        if (!cronMatches(parseCron(task.schedule), now)) continue;
      } catch (error) {
        logger.warn({ taskId: task.id, schedule: task.schedule, error: String(error) }, 'scheduled task has an invalid expression');
        continue;
      }
      if (!store.claimScheduledFire(botId, task.id, minute)) continue;
      if (!this.options.isAllowed(task.ownerOpenId)) {
        store.setScheduledTaskEnabled(botId, task.id, false);
        store.setScheduledTaskStatus(botId, task.id, 'disabled_not_allowed');
        logger.warn({ taskId: task.id, ownerOpenId: task.ownerOpenId }, 'scheduled task disabled: owner is not in WB_ALLOWED_OPEN_IDS');
        continue;
      }
      if (this.options.isBusy(task)) {
        store.setScheduledTaskStatus(botId, task.id, 'skipped_busy');
        logger.info({ taskId: task.id }, 'scheduled task skipped: previous run still going');
        continue;
      }
      store.setScheduledTaskStatus(botId, task.id, 'started');
      started.push(task.id);
      logger.info({ taskId: task.id, schedule: task.schedule, chatId: task.chatId }, 'firing scheduled task');
      // Not awaited: a run can take as long as it likes, other tasks still fire on time.
      this.options.fire(task).catch((error: unknown) => {
        store.setScheduledTaskStatus(botId, task.id, 'failed');
        logger.error({ taskId: task.id, error: error instanceof Error ? error.message : String(error) }, 'scheduled task failed to start');
      });
    }
    return started;
  }
}
