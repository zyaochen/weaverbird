export type CliCommand = 'init' | 'doctor' | 'service' | 'send' | 'upgrade' | 'cron' | 'hooks';
export type ServiceAction = 'install' | 'uninstall' | 'status' | 'restart';

export type CliArgs = {
  command?: CliCommand;
  serviceAction?: ServiceAction;
  botId?: string;
  help?: boolean;
  force?: boolean;
  dryRun?: boolean;
  /** service restart: right away, stopping the runs, instead of waiting for them. */
  now?: boolean;
  /** service restart: how long to wait for the runs, in minutes. */
  timeoutMinutes?: number;
  /** doctor: also start a claude in tmux and run one turn on it. */
  resident?: boolean;
  /** upgrade: only report whether a newer version is out. */
  check?: boolean;
  /** upgrade: do not ask before installing. */
  yes?: boolean;
  /** upgrade: this version instead of the latest. */
  version?: string;
  /** send: everything after `send`, as given. */
  sendArgs?: string[];
  /** cron: everything after `cron`, as given. */
  cronArgs?: string[];
  /** hooks: everything after `hooks`, as given. */
  hookArgs?: string[];
};

const COMMANDS: readonly string[] = ['init', 'doctor', 'service', 'send', 'upgrade', 'cron', 'hooks'];
const SERVICE_ACTIONS: readonly string[] = ['install', 'uninstall', 'status', 'restart'];

export const USAGE = [
  'Usage:',
  '  wb-bot [--bot <botId>]                  启动 bot (--bot 读取 ~/.weaverbird/configs/.env.<botId>)',
  '  wb-bot init [--bot <botId>] [--force]   交互式生成上面的配置文件',
  '  wb-bot doctor [--bot <botId>] [--resident]',
  '                                          检查配置、飞书凭证、agent 命令和数据目录; --resident 再起一个 claude 在 tmux 里跑一轮,',
  '                                          看装的 claude 和 tmux 能不能常驻 (会用掉一次很短的对话)',
  '  wb-bot service install|uninstall|status [--bot <botId>] [--dry-run]',
  '                                          装成开机自启的后台服务 (macOS launchd / Linux systemd --user)',
  '  wb-bot service restart [--bot <botId>] [--timeout <分钟>] [--now]',
  '                                          等在跑的任务都结束再重启 (默认最多等 30 分钟); --now 立即重启, 会停掉在跑的任务',
  '  wb-bot upgrade [--check] [--yes] [--version <版本>] [--bot <botId>] [--timeout <分钟>]',
  '                                          从 npm 官方源升级 (只限 npm 全局安装), 装好后等在跑的任务都结束再重启服务;',
  '                                          --check 只看有没有新版本, --yes 不再确认, --bot 只重启这个 bot 的服务',
  '  wb-bot send [文字] [--file <路径>]...     任务进行中往发起它的飞书对话发一条消息、图片或文件 (agent 在任务里用)',
  '  wb-bot cron add|once|list|remove ...    任务进行中给发起它的飞书对话加、看、删定时任务 (agent 在任务里用)',
  '  wb-bot hooks install|uninstall|status   往 ~/.claude/settings.json 加 / 删 hook, 让 /adopt 接管的 claude 也能弹权限卡和提问卡',
].join('\n');

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {};
  if (argv[0] && COMMANDS.includes(argv[0])) out.command = argv[0] as CliCommand;
  // The message may itself contain --help or --bot; it is not ours to parse.
  if (out.command === 'send') return { command: 'send', sendArgs: argv.slice(1) };
  if (out.command === 'cron') return { command: 'cron', cronArgs: argv.slice(1) };
  if (out.command === 'hooks') return { command: 'hooks', hookArgs: argv.slice(1) };
  let start = out.command ? 1 : 0;
  if (out.command === 'service') {
    const action = argv[1];
    if (!action || !SERVICE_ACTIONS.includes(action)) throw new Error('wb-bot service needs one of: install, uninstall, status, restart');
    out.serviceAction = action as ServiceAction;
    start = 2;
  }
  for (let i = start; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--force') { out.force = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--now') { out.now = true; continue; }
    if (a === '--resident' && out.command === 'doctor') { out.resident = true; continue; }
    if (out.command === 'upgrade') {
      if (a === '--check') { out.check = true; continue; }
      if (a === '--yes' || a === '-y') { out.yes = true; continue; }
      if (a === '--version') {
        const v = argv[++i];
        if (!v || v.startsWith('-')) throw new Error('--version requires a value');
        out.version = v.replace(/^v/, '');
        continue;
      }
    }
    if (a === '--timeout') {
      const v = Number(argv[++i]);
      if (!Number.isFinite(v) || v <= 0) throw new Error('--timeout requires a number of minutes');
      out.timeoutMinutes = v;
      continue;
    }
    if (a === '--bot') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) throw new Error('--bot requires a value');
      out.botId = v;
      continue;
    }
  }
  return out;
}
