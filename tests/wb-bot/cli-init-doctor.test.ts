import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { renderBotEnv, runInit, type Prompter } from '../../apps/wb-bot/src/cli/init.js';
import { needsSetupChecklist, renderDoctorReport, runDoctorChecks, type DoctorDeps } from '../../apps/wb-bot/src/cli/doctor.js';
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

describe('wb-bot subcommands', () => {
  it('parses init / doctor with their flags', () => {
    expect(parseArgs(['init', '--bot', 'b1', '--force'])).toEqual({ command: 'init', botId: 'b1', force: true });
    expect(parseArgs(['doctor'])).toEqual({ command: 'doctor' });
    expect(parseArgs(['positional', 'init'])).toEqual({});
  });
});
