import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderBotEnv, runInit, type Prompter } from '../../apps/wb-bot/src/cli/init.js';
import { needsSetupChecklist, renderDoctorReport, residentProbeResult, runDoctorChecks, type DoctorDeps, type ResidentProbeInput } from '../../apps/wb-bot/src/cli/doctor.js';
import type { ResidentProbe } from '../../packages/core/src/resident/probe.js';
import { writeResidentCheckState } from '../../apps/wb-bot/src/resident/self-check.js';
import { parseArgs } from '../../apps/wb-bot/src/cli/parse-args.js';
import { loadBotEnvFromFile } from '../../apps/wb-bot/src/config/bot-env.js';

let dir = '';
let configDir = '';
let workDir = '';
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'wb-cli-init-')));
  configDir = join(dir, 'configs');
  workDir = join(dir, 'work');
  mkdirSync(workDir);
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** 按顺序回答; 空串表示直接回车用默认值. */
function scripted(answers: string[]): Prompter & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    async ask(question, opts = {}) {
      asked.push(question);
      const answer = answers.shift();
      if (answer === undefined) throw new Error(`unexpected question: ${question}`);
      return answer || opts.defaultValue || '';
    },
    close() {},
  };
}

describe('wb-bot init', () => {
  it('writes a 0600 bot env that the normal --bot loader accepts', async () => {
    const lines: string[] = [];
    const code = await runInit({}, {
      prompter: scripted(['', 'cli_abc', 's3cret', workDir, 'claude-w --model gpt-5.4', '', 'plan-only', 'ou_me, ou_friend']),
      configDir,
      commandExists: (command) => command === 'claude-w',
      print: (line) => lines.push(line),
    });
    expect(code).toBe(0);
    const path = join(configDir, '.env.default');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const config = loadBotEnvFromFile(path);
    expect(config).toMatchObject({
      botId: 'default',
      larkAppId: 'cli_abc',
      larkAppSecret: 's3cret',
      defaultCwd: workDir,
      claudeCommand: 'claude-w --model gpt-5.4',
      codexCommand: 'codex',
      agentAllowed: ['claude-code'],
      consentLevel: 'plan-only',
      extraEnv: { WB_ALLOWED_OPEN_IDS: 'ou_me,ou_friend' },
    });
    expect(lines.join('\n')).not.toContain('WB_ALLOWED_OPEN_IDS');
    expect(lines.join('\n')).toContain('wb-bot --bot default');
    expect(lines.join('\n')).toContain('im.message.receive_v1');
    expect(lines.filter((line) => /^\n?\d\/3 /.test(line)).map((line) => line.trim())).toEqual(['1/3 飞书应用', '2/3 agent', '3/3 谁能用']);
    // The agent check comes right after the command questions, before the consent question.
    expect(lines.findIndex((line) => line.includes('claude-code: 命令可用'))).toBeLessThan(lines.findIndex((line) => line.includes('plan-only  只出方案不动手')));
  });

  it('re-asks on invalid input and refuses to overwrite without --force', async () => {
    const prompter = scripted(['Bad_Id', 'mybot', 'not-an-app', 'cli_x', 'k', '/definitely/missing', workDir, '', '', 'yolo', '', 'alice', '']);
    const lines: string[] = [];
    expect(await runInit({}, { prompter, configDir, commandExists: () => true, print: (l) => lines.push(l) })).toBe(0);
    expect(lines.filter((line) => line.startsWith('  ✗'))).toHaveLength(5);
    expect(lines.join('\n')).toContain('没有设置 WB_ALLOWED_OPEN_IDS');
    const written = readFileSync(join(configDir, '.env.mybot'), 'utf8');
    expect(written).toContain('WB_CLAUDE_CONSENT_LEVEL=auto');
    expect(written).toContain('# WB_ALLOWED_OPEN_IDS=');

    const again = await runInit({ botId: 'mybot' }, { prompter: scripted(['']), configDir, commandExists: () => true, print: (l) => lines.push(l) });
    expect(again).toBe(1);
    expect(lines.at(-1)).toContain('--force');
    expect(await runInit({ botId: 'mybot', force: true }, {
      prompter: scripted(['', 'cli_y', 'k2', workDir, '', '', '', '']), configDir, commandExists: () => true, print: () => {},
    })).toBe(0);
    expect(readFileSync(join(configDir, '.env.mybot'), 'utf8')).toContain('LARK_APP_ID=cli_y');
  });

  it('quotes values with spaces so dotenv reads them back intact', () => {
    const env = renderBotEnv({
      botId: 'b', appId: 'cli_1', appSecret: 'a#b', defaultCwd: '/tmp/my dir', claudeCommand: 'claude', codexCommand: 'codex -c model=x', agentAllowed: ['codex'], consentLevel: 'auto', allowedOpenIds: [],
    });
    expect(env).toContain('LARK_APP_SECRET="a#b"');
    expect(env).toContain('WB_DEFAULT_CWD="/tmp/my dir"');
    expect(env).toContain('WB_CODEX_COMMAND="codex -c model=x"');
  });
});

describe('wb-bot doctor', () => {
  const baseDeps = (): DoctorDeps => ({
    nodeVersion: 'v22.12.0',
    configDir,
    dataDir: join(dir, 'data'),
    commandExists: () => true,
    fetchBotIdentity: async () => ({ openId: 'ou_bot', appName: 'Bear' }),
    fetchGrantedScopes: async () => ['im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly', 'im:message:send_as_bot', 'im:resource', 'cardkit:card:write'],
    openSqlite: () => {},
  });
  const writeConfig = (extra = '') => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.env.default'), `BOT_ID=default\nLARK_APP_ID=cli_1\nLARK_APP_SECRET=s\nWB_DEFAULT_CWD=${workDir}\n${extra}`);
  };

  it('passes when config, credentials, agents and data dir are fine', async () => {
    writeConfig();
    const results = await runDoctorChecks('default', baseDeps());
    expect(results.map((r) => r.status)).not.toContain('error');
    const report = renderDoctorReport(results);
    expect(report).toContain('✅ 飞书凭证           应用「Bear」');
    expect(results.find((r) => r.name === '使用名单')).toMatchObject({ status: 'warn' });
    expect(results.find((r) => r.name === '应用权限')).toMatchObject({ status: 'ok', notes: expect.arrayContaining(['· 群里不 @ 也响应 (im:message.group_msg)']) });
    expect(report).toContain(`\n${' '.repeat(22)}· 群里不 @ 也响应 (im:message.group_msg)\n`);
    expect(report.split('\n').at(-1)).toMatch(/^共 \d+ 项: \d+ 通过 · 1 提醒 · 0 失败$/);
    expect(needsSetupChecklist(results)).toBe(false);
  });

  it('reports missing scopes, and only warns when the scope list cannot be read', async () => {
    writeConfig();
    const missing = await runDoctorChecks('default', { ...baseDeps(), fetchGrantedScopes: async () => ['im:message', 'cardkit:card:write'] });
    expect(missing.find((r) => r.name === '应用权限')).toMatchObject({ status: 'error', detail: '缺少 1 项必需权限, 开通后要发布新版本才生效', notes: ['· 下载图片和文件 (im:resource)', '可选未开 2 项:', '· 群里不 @ 也响应 (im:message.group_msg)', '· 合并转发里显示发送人名字 (contact:user.base:readonly)'] });
    expect(renderDoctorReport(missing)).toContain('先处理 ❌ 项');
    expect(needsSetupChecklist(missing)).toBe(true);
    const unreadable = await runDoctorChecks('default', { ...baseDeps(), fetchGrantedScopes: async () => { throw new Error('code 99991672'); } });
    expect(unreadable.find((r) => r.name === '应用权限')).toMatchObject({ status: 'warn' });
  });

  it('turns a NODE_MODULE_VERSION failure into a reinstall hint', async () => {
    writeConfig();
    const results = await runDoctorChecks('default', { ...baseDeps(), openSqlite: () => {
      throw new Error('The module was compiled against a different Node.js version using NODE_MODULE_VERSION 127. This version of Node.js requires NODE_MODULE_VERSION 137.');
    } });
    expect(results.find((r) => r.name === '数据目录')).toMatchObject({ status: 'error', detail: expect.stringContaining('npm rebuild better-sqlite3') });
  });

  it('checks WB_ALLOWED_OPEN_IDS and honours WB_DATA_DIR from the config file', async () => {
    writeConfig(`WB_ALLOWED_OPEN_IDS=ou_a,ou_b\nWB_DATA_DIR=${join(dir, 'other-data')}\n`);
    const results = await runDoctorChecks('default', baseDeps());
    // Two people and no owner: both can run commands as you.
    expect(results.find((r) => r.name === '使用名单')).toMatchObject({ status: 'warn', detail: expect.stringContaining('没设 WB_OWNER_OPEN_IDS') });
    expect(results.find((r) => r.name === '数据目录')?.detail).toContain('other-data');

    writeConfig('WB_ALLOWED_OPEN_IDS=ou_a,ou_b\nWB_OWNER_OPEN_IDS=ou_a\n');
    const owned = await runDoctorChecks('default', baseDeps());
    expect(owned.find((r) => r.name === '使用名单')).toMatchObject({ status: 'ok', detail: expect.stringContaining('其中 1 个是主人') });

    writeConfig('WB_ALLOWED_OPEN_IDS=alice\n');
    const bad = await runDoctorChecks('default', baseDeps());
    expect(bad.find((r) => r.name === '使用名单')).toMatchObject({ status: 'error' });
  });

  it('reports a missing config with the init hint and still checks the data dir', async () => {
    const results = await runDoctorChecks('default', baseDeps());
    expect(results.find((r) => r.name === '配置文件')).toMatchObject({ status: 'error' });
    expect(results.find((r) => r.name === '配置文件')?.notes).toEqual(['可以用 wb-bot init --bot default 生成']);
    expect(needsSetupChecklist(results)).toBe(true);
    expect(results.at(-1)?.name).toBe('数据目录');
  });

  it('fails on bad credentials, old Node and no usable agent', async () => {
    writeConfig();
    const results = await runDoctorChecks('default', {
      ...baseDeps(),
      nodeVersion: 'v20.10.0',
      commandExists: () => false,
      fetchBotIdentity: async () => { throw new Error('app secret invalid'); },
    });
    const errors = results.filter((r) => r.status === 'error').map((r) => r.name);
    expect(errors).toEqual(expect.arrayContaining(['Node', '飞书凭证', 'agent']));
  });
});

describe('wb-bot doctor --resident', () => {
  let savedBackend: string | undefined;
  beforeEach(() => {
    savedBackend = process.env['WB_CLAUDE_BACKEND'];
    delete process.env['WB_CLAUDE_BACKEND'];
  });
  afterEach(() => {
    if (savedBackend === undefined) delete process.env['WB_CLAUDE_BACKEND'];
    else process.env['WB_CLAUDE_BACKEND'] = savedBackend;
  });

  const baseDeps = (probeResident?: DoctorDeps['probeResident']): DoctorDeps => ({
    nodeVersion: 'v22.12.0',
    configDir,
    dataDir: join(dir, 'data'),
    commandExists: () => true,
    fetchBotIdentity: async () => ({ openId: 'ou_bot', appName: 'Bear' }),
    fetchGrantedScopes: async () => [],
    openSqlite: () => {},
    ...(probeResident ? { probeResident } : {}),
  });
  const writeConfig = (extra = '') => {
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, '.env.default'), `BOT_ID=default\nLARK_APP_ID=cli_1\nLARK_APP_SECRET=s\nWB_DEFAULT_CWD=${workDir}\n${extra}`);
  };
  const good: ResidentProbe = {
    start: { ok: true, ms: 3210, status: 'idle', bracketedPaste: true },
    turn: { result: 'done', ms: 5120, reply: 'pong', records: { prompt: true, assistant: true, turnDuration: true }, contextTokens: 21000 },
  };
  const row = (results: Awaited<ReturnType<typeof runDoctorChecks>>) => results.find((r) => r.name === '常驻自检');

  it('has no such row unless asked for', async () => {
    writeConfig();
    expect(row(await runDoctorChecks('default', baseDeps()))).toBeUndefined();
  });

  it('shows the check the bot ran by itself, until asked to run one now', async () => {
    writeConfig();
    const checkedAt = new Date(2026, 11, 10, 9, 5).getTime();
    writeResidentCheckState(join(dir, 'data'), 'default', {
      version: '2.2.0', status: 'warn', detail: 'no turn_duration', notes: ['each turn waits 3s more'], checkedAt, previous: '2.1.162', seen: ['2.2.0'], told: true,
    });
    expect(row(await runDoctorChecks('default', baseDeps()))).toEqual({
      name: '常驻自检',
      status: 'warn',
      detail: 'bot 在 2026-12-10 09:05 对 claude 2.2.0 自己跑的一轮: no turn_duration',
      notes: ['each turn waits 3s more', '现在重跑一轮: wb-bot doctor --bot default --resident'],
    });
    const results = await runDoctorChecks('default', baseDeps(async () => good));
    expect(results.filter((r) => r.name === '常驻自检')).toEqual([{ name: '常驻自检', status: 'ok', detail: '起 claude 3.2s, 跑一轮 5.1s, 答复「pong」', notes: [] }]);

    process.env['WB_CLAUDE_BACKEND'] = 'print';
    expect(row(await runDoctorChecks('default', baseDeps()))).toBeUndefined();
  });

  it('starts the configured claude command in a directory of the data dir', async () => {
    writeConfig('WB_CLAUDE_COMMAND=my-claude --model sonnet\nWB_TMUX_BIN=/opt/tmux\nWB_RESIDENT_MAX=3\n');
    const inputs: ResidentProbeInput[] = [];
    const results = await runDoctorChecks('default', baseDeps(async (input) => {
      inputs.push(input);
      return good;
    }));
    expect(inputs).toEqual([{
      command: ['my-claude', '--model', 'sonnet'],
      tmux: '/opt/tmux',
      cwd: join(dir, 'data', 'doctor-probe'),
      extraEnv: expect.objectContaining({ WB_RESIDENT_MAX: '3' }),
    }]);
    expect(row(results)).toEqual({ name: '常驻自检', status: 'ok', detail: '起 claude 3.2s, 跑一轮 5.1s, 答复「pong」', notes: [] });
  });

  it('does not run when claude is not resident here, and says why', async () => {
    let ran = 0;
    const probe = async () => {
      ran += 1;
      return good;
    };
    writeConfig('WB_CLAUDE_BACKEND=print\n');
    expect(row(await runDoctorChecks('default', baseDeps(probe)))).toMatchObject({ status: 'warn', detail: '没有跑: WB_CLAUDE_BACKEND=print, claude 不常驻' });
    writeConfig();
    expect(row(await runDoctorChecks('default', { ...baseDeps(probe), commandExists: (command) => command !== 'tmux' }))).toMatchObject({ status: 'warn', detail: '没有跑: 没装 tmux' });
    expect(row(await runDoctorChecks('default', { ...baseDeps(probe), commandExists: (command) => command !== 'claude' }))).toMatchObject({ status: 'warn', detail: '没有跑: `claude` 不在 PATH 上' });
    expect(ran).toBe(0);
  });

  it('reports a probe that threw as a failure', async () => {
    writeConfig();
    const results = await runDoctorChecks('default', baseDeps(async () => { throw new Error('no server running'); }));
    expect(row(results)).toEqual({ name: '常驻自检', status: 'error', detail: 'no server running' });
  });

  it('names the setup page claude stopped at, with the screen', () => {
    const result = residentProbeResult({ start: { ok: false, message: 'claude stopped at a setup page (login)', screen: '\n Select login method:\n ❯ 1. Claude account\n\n' } });
    expect(result).toMatchObject({ status: 'error', detail: 'claude 没启动起来: 停在登录页' });
    expect(result.notes).toEqual([
      '在这个终端里用 WB_CLAUDE_COMMAND 的命令跑一次 claude, 走完登录和首次设置, 再跑一次自检',
      '当时的画面:',
      '|  Select login method:',
      '|  ❯ 1. Claude account',
    ]);
    expect(residentProbeResult({ start: { ok: false, message: 'claude exited while starting (exit 127)', screen: '' } }))
      .toEqual({ name: '常驻自检', status: 'error', detail: 'claude 没启动起来: claude exited while starting (exit 127)', notes: [] });
  });

  it('warns about what the installed claude does not write', () => {
    const result = residentProbeResult({
      start: { ok: true, ms: 1000, bracketedPaste: null },
      turn: { result: 'done', ms: 4000, reply: 'pong', records: { prompt: true, assistant: true, turnDuration: false } },
    });
    expect(result.status).toBe('warn');
    expect(result.notes).toEqual([
      expect.stringContaining('状态文件里没有 status'),
      expect.stringContaining('没有回合结束记录 (turn_duration)'),
      expect.stringContaining('没有报上下文用量'),
      expect.stringContaining('报不出输入框是否就绪'),
    ]);
    // Notes alone do not make it a warning.
    expect(residentProbeResult({ ...good, start: { ok: true, ms: 1, status: 'idle', bracketedPaste: null } }).status).toBe('ok');
  });

  it('fails a turn that did not end, errored, or ended without an answer', () => {
    const records = { prompt: true, assistant: false, turnDuration: false };
    const start = { ok: true as const, ms: 1000, status: 'idle', bracketedPaste: true };
    expect(residentProbeResult({ start, turn: { result: 'timeout', ms: 90_000, reply: '', records } })).toEqual({
      name: '常驻自检',
      status: 'error',
      detail: 'claude 起来了 (1.0s), 但这一轮等了 90.0s 还没有结束',
      notes: ['transcript 里: 发出的话有, claude 的答复没有, 回合结束记录没有'],
    });
    const failed = residentProbeResult({ start, turn: { result: 'error', ms: 20_000, reply: '', error: 'claude 没有收下这条消息\n❯ Reply with', records: { ...records, prompt: false } } });
    expect(failed).toMatchObject({ status: 'error', detail: 'claude 起来了 (1.0s), 但这一轮没跑通: claude 没有收下这条消息' });
    expect(failed.notes).toEqual(['当时的画面:', '| ❯ Reply with', 'transcript 里: 发出的话没有, claude 的答复没有, 回合结束记录没有']);
    expect(residentProbeResult({ start, turn: { result: 'done', ms: 3000, reply: '', records: { ...records, turnDuration: true } } }))
      .toMatchObject({ status: 'error', detail: expect.stringContaining('没读到 claude 的答复') });
  });
});

describe('wb-bot subcommands', () => {
  it('parses init / doctor with their flags', () => {
    expect(parseArgs(['init', '--bot', 'b1', '--force'])).toEqual({ command: 'init', botId: 'b1', force: true });
    expect(parseArgs(['doctor'])).toEqual({ command: 'doctor' });
    expect(parseArgs(['doctor', '--resident', '--bot', 'b1'])).toEqual({ command: 'doctor', resident: true, botId: 'b1' });
    expect(parseArgs(['init', '--resident'])).toEqual({ command: 'init' });
    expect(parseArgs(['positional', 'init'])).toEqual({});
  });
});
