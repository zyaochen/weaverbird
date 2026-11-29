export type CliCommand = 'init' | 'doctor';

export type CliArgs = { command?: CliCommand; botId?: string; help?: boolean; force?: boolean };

const COMMANDS: readonly string[] = ['init', 'doctor'];

export const USAGE = [
  'Usage:',
  '  wb-bot [--bot <botId>]                  启动 bot (--bot 读取 ~/.weaverbird/configs/.env.<botId>)',
  '  wb-bot init [--bot <botId>] [--force]   交互式生成上面的配置文件',
  '  wb-bot doctor [--bot <botId>]           检查配置、飞书凭证、agent 命令和数据目录',
].join('\n');

export function parseArgs(argv: string[]): CliArgs {
  const out: CliArgs = {};
  if (argv[0] && COMMANDS.includes(argv[0])) out.command = argv[0] as CliCommand;
  for (let i = out.command ? 1 : 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--force') { out.force = true; continue; }
    if (a === '--bot') {
      const v = argv[++i];
      if (!v || v.startsWith('-')) throw new Error('--bot requires a value');
      out.botId = v;
      continue;
    }
  }
  return out;
}
