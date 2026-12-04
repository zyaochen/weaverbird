import { botDbPath } from '../../../../packages/core/src/paths.js';
import { writeCronRequest, type CronRequest } from '../agent-cron/requests.js';
import { readScheduledTasks } from '../binding/store.js';
import { checkTaskSpec, describeTask, parseTaskSpec } from '../commands/cron.js';

const USAGE = [
  'Usage (只在 weaverbird 起的任务里可用, 任务发回这次任务所在的飞书对话):',
  "  wb-bot cron add [--if '<命令>'] '<5 段 cron 或 @daily 等>' '<到点让 agent 做的事>'",
  "  wb-bot cron once [--if '<命令>'] <10m|2h|1d|HH:MM|'YYYY-MM-DD HH:MM'> '<到点让 agent 做的事>'",
  '  wb-bot cron list',
  '  wb-bot cron remove <编号>',
  '--if: 每次到点先在任务目录里跑这条命令, 退出码是 0 才让 agent 做, 否则这次跳过.',
].join('\n');

type Io = { out: (line: string) => void; err: (line: string) => void; now?: () => Date };

/** Takes `--if <command>` out of argv; the command is one argument, as the shell quoted it. */
function takeIfArg(argv: readonly string[]): { condition?: string; rest: string[] } | string {
  const rest: string[] = [];
  let condition: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg !== '--if' && !arg.startsWith('--if=')) { rest.push(arg); continue; }
    if (condition !== undefined) return '--if 只能写一个';
    const value = arg === '--if' ? argv[++i] : arg.slice('--if='.length);
    if (!value?.trim()) return '--if 后面要跟一条命令';
    condition = value.trim();
  }
  return { ...(condition !== undefined ? { condition } : {}), rest };
}

function listTasks(env: NodeJS.ProcessEnv, dataDir: string, io: Io): number {
  const owner = env['WB_APPROVAL_USER_OPEN_ID'];
  if (!owner) {
    io.err('wb-bot cron list 找不到这次任务的发起人 (缺 WB_APPROVAL_USER_OPEN_ID).');
    return 2;
  }
  let tasks;
  try {
    tasks = readScheduledTasks(botDbPath(dataDir), env['WB_APPROVAL_BOT_ID'] || 'default', owner);
  } catch (error) {
    io.err(`读不到定时任务: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (tasks.length === 0) {
    io.out('还没有定时任务.');
    return 0;
  }
  const now = io.now?.() ?? new Date();
  for (const task of tasks) io.out(describeTask(task, now).join('\n'));
  return 0;
}

/**
 * `wb-bot cron`: run by the agent inside a weaverbird run. add / once / remove are queued for the
 * bot, which applies them for the run's owner and conversation and confirms there; list reads the
 * bot's database read-only. Returns the exit code.
 */
export function runCronCommand(argv: readonly string[], env: NodeJS.ProcessEnv, io: Io = { out: console.log, err: console.error }): number {
  const dataDir = env['WB_DATA_DIR'];
  const runId = env['WB_RUN_ID'] ?? env['WB_APPROVAL_RUN_ID'];
  if (!dataDir || !runId) {
    io.err('wb-bot cron 只能在 weaverbird 起的任务里用 (缺 WB_DATA_DIR / WB_RUN_ID).');
    return 2;
  }
  const [sub, ...args] = argv;
  if (sub === 'list' || sub === 'ls') return listTasks(env, dataDir, io);

  let request: CronRequest;
  let done: string;
  if (sub === 'remove' || sub === 'rm') {
    const id = Number(args[0]);
    if (args.length !== 1 || !Number.isInteger(id) || id <= 0) {
      io.err(USAGE);
      return 2;
    }
    request = { op: 'remove', id };
    done = `已提交删除 #${id}, bot 会在对话里回复结果.`;
  } else if (sub === 'add' || sub === 'once') {
    const taken = takeIfArg(args);
    if (typeof taken === 'string') {
      io.err(`${taken}\n${USAGE}`);
      return 2;
    }
    const now = io.now?.() ?? new Date();
    const spec = parseTaskSpec(taken.rest.join(' '), sub === 'once', now, taken.condition);
    if (spec === null) {
      io.err(USAGE);
      return 2;
    }
    const checked = typeof spec === 'string' ? spec : checkTaskSpec(spec, now);
    if (typeof spec === 'string' || typeof checked === 'string') {
      io.err(`${String(checked).replace(/^❌ /, '')}\n${USAGE}`);
      return 2;
    }
    request = { op: 'add', spec };
    done = '已提交, bot 几秒内会建好任务并在对话里告诉用户编号和下次运行时间.';
  } else {
    io.err(USAGE);
    return 2;
  }
  try {
    writeCronRequest(dataDir, runId, request);
  } catch (error) {
    io.err(`没有提交: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  io.out(done);
  return 0;
}
