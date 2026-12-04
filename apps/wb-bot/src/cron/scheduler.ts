import type { Logger } from 'pino';
import { cronMatches, cronMinuteKey, parseCron } from '../../../../packages/core/src/cron/cron-expr.js';
import { isFinishedOnce, scheduledTaskThreadId, type BindingStore, type ScheduledTask } from '../binding/store.js';
import { runCondition, type ConditionOptions, type ConditionResult } from './condition.js';

/** Checked a few times a minute so a minute is never skipped while the bot is up. */
const TICK_MS = 20_000;
/** A one-shot task stays in /cron list this long after its fire, then goes with its session. */
export const FINISHED_ONCE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

export type CronSchedulerOptions = {
  store: Pick<BindingStore,
    'listScheduledTasks' | 'claimScheduledFire' | 'setScheduledTaskStatus' | 'setScheduledTaskEnabled' | 'deleteScheduledTask' | 'clearThreadScope'>;
  botId: string;
  /** The task's previous run (or a follow-up of it) is still going. */
  isBusy: (task: ScheduledTask) => boolean;
  /** WB_ALLOWED_OPEN_IDS check; an owner taken off the list loses their tasks. */
  isAllowed: (openId: string) => boolean;
  /** Posts the task's message and starts the run. */
  fire: (task: ScheduledTask) => Promise<void>;
  /** Where and with what env a task's `--if` command runs: the directory its runs use. */
  conditionContext?: (task: ScheduledTask) => Omit<ConditionOptions, 'timeoutMs'>;
  /** For tests. */
  runCondition?: (command: string, options: ConditionOptions) => Promise<ConditionResult>;
  logger: Pick<Logger, 'info' | 'warn' | 'error'>;
  now?: () => Date;
  tickMs?: number;
};

/**
 * Fires /cron tasks in the bot's process. Each tick fires the enabled tasks whose expression
 * matches the current minute, and the one-shot tasks whose time has come; claimScheduledFire makes
 * that at-most-once per minute, so a restart within the minute does not fire twice. Minutes the
 * bot was down are not made up for cron tasks; a one-shot task that came due meanwhile fires late.
 * A one-shot task is disabled when it fires and kept, so replies under its message continue its
 * session, until FINISHED_ONCE_KEEP_MS later.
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

  /** Fires what is due now; returns the ids it started (for tests). Tasks with `--if` start after their check. */
  tick(): number[] {
    const { store, botId, logger } = this.options;
    const now = this.options.now?.() ?? new Date();
    const minute = cronMinuteKey(now);
    const started: number[] = [];
    for (const task of store.listScheduledTasks(botId)) {
      if (isFinishedOnce(task)) {
        this.pruneFinished(task, now);
        continue;
      }
      if (!task.enabled || !this.isDue(task, now)) continue;
      // A one-shot task has one fire: wait for the run in its session to end instead of losing it.
      if (task.runAt !== null && this.options.isBusy(task)) continue;
      if (!store.claimScheduledFire(botId, task.id, minute)) continue;
      if (task.runAt !== null) store.setScheduledTaskEnabled(botId, task.id, false);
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
      started.push(task.id);
      // Not awaited: a run can take as long as it likes, other tasks still fire on time.
      void this.checkAndFire(task);
    }
    return started;
  }

  private isDue(task: ScheduledTask, now: Date): boolean {
    if (task.runAt !== null) return now.getTime() >= task.runAt;
    try {
      return cronMatches(parseCron(task.schedule), now);
    } catch (error) {
      this.options.logger.warn({ taskId: task.id, schedule: task.schedule, error: String(error) }, 'scheduled task has an invalid expression');
      return false;
    }
  }

  /** Runs the task's `--if` command, if any; fires the task when there is none or it passed. */
  private async checkAndFire(task: ScheduledTask): Promise<void> {
    const { store, botId, logger } = this.options;
    try {
      if (task.condition) {
        const context = this.options.conditionContext?.(task) ?? { cwd: process.cwd() };
        const result = await (this.options.runCondition ?? runCondition)(task.condition, context);
        if (!result.passed) {
          store.setScheduledTaskStatus(botId, task.id, 'skipped_condition');
          logger.info({
            taskId: task.id,
            condition: task.condition,
            cwd: context.cwd,
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            ...(result.error ? { error: result.error } : {}),
            output: result.output.slice(0, 500),
          }, 'scheduled task skipped: its --if command did not pass');
          return;
        }
      }
      store.setScheduledTaskStatus(botId, task.id, 'started');
      logger.info({ taskId: task.id, schedule: task.schedule, chatId: task.chatId }, 'firing scheduled task');
      await this.options.fire(task);
    } catch (error) {
      store.setScheduledTaskStatus(botId, task.id, 'failed');
      logger.error({ taskId: task.id, error: error instanceof Error ? error.message : String(error) }, 'scheduled task failed to start');
    }
  }

  private pruneFinished(task: ScheduledTask, now: Date): void {
    if (now.getTime() - task.lastFiredAt! < FINISHED_ONCE_KEEP_MS || this.options.isBusy(task)) return;
    const { store, botId, logger } = this.options;
    store.deleteScheduledTask(botId, task.id);
    store.clearThreadScope(botId, task.ownerOpenId, scheduledTaskThreadId(task.id));
    logger.info({ taskId: task.id }, 'removed a finished one-shot task');
  }
}
