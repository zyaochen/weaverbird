export type CliCommand = 'init' | 'doctor' | 'service';
export type ServiceAction = 'install' | 'uninstall' | 'status';

export type CliArgs = { command?: CliCommand; serviceAction?: ServiceAction; botId?: string; help?: boolean; force?: boolean; dryRun?: boolean };

const COMMANDS: readonly string[] = ['init', 'doctor', 'service'];
const SERVICE_ACTIONS: readonly string[] = ['install', 'uninstall', 'status'];

export const USAGE = [
  'Usage:',
  '  wb-bot [--bot <botId>]                  启动 bot (--bot 读取 ~/.weaverbird/configs/.env.<botId>)',
  '  wb-bot init [--bot <botId>] [--force]   交互式生成上面的配置文件',
  '  wb-bot doctor [--bot <botId>]           检查配置、飞书凭证、agent 命令和数据目录',
  '  wb-bot service install|uninstall|status [--bot <botId>] [--dry-run]',
  '                                          装成开机自启的后台服务 (macOS launchd / Linux systemd --user)',
].join('\n');

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {};
  if (argv[0] && COMMANDS.includes(argv[0])) out.command = argv[0] as CliCommand;
  let start = out.command ? 1 : 0;
  if (out.command === 'service') {
    const action = argv[1];
    if (!action || !SERVICE_ACTIONS.includes(action)) throw new Error('wb-bot service needs one of: install, uninstall, status');
    out.serviceAction = action as ServiceAction;
    start = 2;
  }
  for (let i = start; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--force') { out.force = true; continue; }
    if (a === '--dry-run') { out.dryRun = true; continue; }
    if (a === '--bot') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) throw new Error('--bot requires a value');
      out.botId = v;
      continue;
    }
  }
  return out;
}
