import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentRegistry } from '../../packages/core/src/index.js';
import { updateCheckPath } from '../../packages/core/src/paths.js';
import { BindingStore } from '../../apps/wb-bot/src/binding/store.js';
import { parseArgs } from '../../apps/wb-bot/src/cli/parse-args.js';
import { installedServiceBots } from '../../apps/wb-bot/src/cli/service.js';
import { runUpgrade, type UpgradeCliDeps } from '../../apps/wb-bot/src/cli/upgrade.js';
import { runCommand, type CommandContext } from '../../apps/wb-bot/src/commands/router.js';
import type { ChatUpgradeDeps } from '../../apps/wb-bot/src/commands/upgrade.js';
import { runDoctorChecks, type DoctorDeps } from '../../apps/wb-bot/src/cli/doctor.js';
import { readRestartRequest } from '../../apps/wb-bot/src/service-restart.js';
import { GUEST_REFUSAL } from '../../apps/wb-bot/src/security/sender-allowlist.js';
import {
  UpdateNotifier,
  noticeRecipients,
  pendingUpdateNotice,
  readUpdateCheckState,
  updateCheckEnabled,
} from '../../apps/wb-bot/src/upgrade/update-notice.js';
import { isUnderGlobalRoot, npmInstallArgs, planUpgrade, runsUnderServiceManager, type InstallLocation } from '../../apps/wb-bot/src/upgrade/upgrade.js';
import { compareVersions, runningVersion } from '../../apps/wb-bot/src/upgrade/version.js';

const GLOBAL: InstallLocation = {
  path: '/opt/homebrew/lib/node_modules/@zyaochen/weaverbird/dist/apps/wb-bot/src/upgrade/upgrade.js',
  globalRoot: '/opt/homebrew/lib/node_modules',
  global: true,
};
const CHECKOUT: InstallLocation = {
  path: '/Users/me/src/weaverbird/apps/wb-bot/src/upgrade/upgrade.ts',
  globalRoot: '/opt/homebrew/lib/node_modules',
  global: false,
};

describe('compareVersions', () => {
  it('orders by major, minor, patch numerically', () => {
    expect(compareVersions('0.3.0', '0.2.1')).toBe(1);
    expect(compareVersions('0.2.1', '0.3.0')).toBe(-1);
    expect(compareVersions('0.10.0', '0.9.9')).toBe(1);
    expect(compareVersions('1.0.0', '0.99.99')).toBe(1);
    expect(compareVersions('v0.2.1', '0.2.1')).toBe(0);
    expect(compareVersions('0.2.1+build.5', '0.2.1')).toBe(0);
  });

  it('puts a pre-release before its release and orders pre-release ids', () => {
    expect(compareVersions('0.3.0-beta.1', '0.3.0')).toBe(-1);
    expect(compareVersions('0.3.0-beta.1', '0.2.1')).toBe(1);
    expect(compareVersions('0.3.0-beta.2', '0.3.0-beta.10')).toBe(-1);
    expect(compareVersions('0.3.0-alpha', '0.3.0-beta')).toBe(-1);
    expect(compareVersions('0.3.0-1', '0.3.0-alpha')).toBe(-1);
    expect(compareVersions('0.3.0-beta', '0.3.0-beta.1')).toBe(-1);
  });

  it('throws on something that is not a version', () => {
    expect(() => compareVersions('latest', '0.2.1')).toThrow(/not a version/);
  });

  it('reads the running version from the package.json named @zyaochen/weaverbird', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(runningVersion()).toBe(pkg.version);
  });
});

describe('install location and service manager', () => {
  it('counts only the package directory under npm root -g as a global install', () => {
    expect(isUnderGlobalRoot(GLOBAL.path, '/opt/homebrew/lib/node_modules')).toBe(true);
    expect(isUnderGlobalRoot('/opt/homebrew/lib/node_modules/other/x.js', '/opt/homebrew/lib/node_modules')).toBe(false);
    expect(isUnderGlobalRoot(CHECKOUT.path, '/opt/homebrew/lib/node_modules')).toBe(false);
  });

  it('installs from the official registry', () => {
    expect(npmInstallArgs('0.3.0')).toEqual(['i', '-g', '@zyaochen/weaverbird@0.3.0', '--registry=https://registry.npmjs.org']);
  });

  it('knows launchd, systemd and the multi-bot supervisor restart the bot', () => {
    expect(runsUnderServiceManager({ XPC_SERVICE_NAME: 'com.weaverbird.wb-bot.default' })).toBe(true);
    expect(runsUnderServiceManager({ XPC_SERVICE_NAME: '0' })).toBe(false);
    expect(runsUnderServiceManager({ XPC_SERVICE_NAME: 'application.com.apple.Terminal.123' })).toBe(false);
    expect(runsUnderServiceManager({ INVOCATION_ID: 'abc' })).toBe(true);
    expect(runsUnderServiceManager({ WB_SUPERVISED: '1' })).toBe(true);
    expect(runsUnderServiceManager({})).toBe(false);
  });

  it('lists the bots with an installed service', () => {
    const list = () => ['com.weaverbird.wb-bot.default.plist', 'com.weaverbird.wb-bot.work.plist', 'com.weaverbird.review-notify.plist', 'other.plist'];
    expect(installedServiceBots('darwin', '/Users/me', list)).toEqual(['default', 'work']);
    expect(installedServiceBots('linux', '/home/me', () => ['wb-bot-default.service', 'foo.service'])).toEqual(['default']);
    expect(installedServiceBots('darwin', '/Users/me', () => { throw new Error('ENOENT'); })).toEqual([]);
  });
});

function upgradeDeps(over: Partial<UpgradeCliDeps> = {}) {
  const lines: string[] = [];
  const installs: string[] = [];
  let restarts = 0;
  const deps: UpgradeCliDeps = {
    currentVersion: () => '0.2.1',
    resolveVersion: async (spec) => (spec === 'latest' ? '0.3.0' : ['0.2.0', '0.2.1', '0.3.0'].includes(spec) ? spec : null),
    installLocation: async () => GLOBAL,
    install: async (version) => { installs.push(version); return { ok: true, output: '' }; },
    print: (line) => lines.push(line),
    isTTY: false,
    confirm: async () => true,
    restart: async () => { restarts += 1; return 0; },
    ...over,
  };
  return { deps, lines, installs, restarts: () => restarts };
}

describe('wb-bot upgrade', () => {
  it('parses its flags', () => {
    expect(parseArgs(['upgrade', '--check'])).toMatchObject({ command: 'upgrade', check: true });
    expect(parseArgs(['upgrade', '-y', '--version', 'v0.3.0', '--bot', 'work'])).toMatchObject({ command: 'upgrade', yes: true, version: '0.3.0', botId: 'work' });
    expect(() => parseArgs(['upgrade', '--version'])).toThrow(/--version requires a value/);
  });

  it('plans: up to date, newer, a downgrade only when asked, unknown version', async () => {
    const { deps } = upgradeDeps();
    expect(await planUpgrade({ ...deps, resolveVersion: async () => '0.2.1' })).toMatchObject({ action: 'none' });
    expect(await planUpgrade(deps)).toMatchObject({ action: 'upgrade', current: '0.2.1', target: '0.3.0' });
    expect(await planUpgrade({ ...deps, currentVersion: () => '0.4.0' })).toMatchObject({ action: 'none' });
    expect(await planUpgrade(deps, '0.2.0')).toMatchObject({ action: 'downgrade', target: '0.2.0' });
    expect(await planUpgrade(deps, '9.9.9')).toEqual({ error: 'npm 上没有 @zyaochen/weaverbird@9.9.9' });
    expect(await planUpgrade(deps, 'next')).toMatchObject({ error: expect.stringContaining('版本号不对') });
    expect(await planUpgrade({ ...deps, resolveVersion: async () => { throw new Error('ETIMEDOUT'); } }))
      .toMatchObject({ error: expect.stringContaining('ETIMEDOUT') });
  });

  it('does nothing when already up to date', async () => {
    const { deps, lines, installs } = upgradeDeps({ resolveVersion: async () => '0.2.1' });
    expect(await runUpgrade({ yes: true }, deps)).toBe(0);
    expect(installs).toEqual([]);
    expect(lines.join('\n')).toContain('已经是最新版本');
  });

  it('--check only reports', async () => {
    const { deps, lines, installs, restarts } = upgradeDeps();
    expect(await runUpgrade({ check: true }, deps)).toBe(0);
    expect(installs).toEqual([]);
    expect(restarts()).toBe(0);
    expect(lines.join('\n')).toContain('有新版本');
  });

  it('installs the newer version with --yes and then restarts', async () => {
    const { deps, lines, installs, restarts } = upgradeDeps();
    expect(await runUpgrade({ yes: true }, deps)).toBe(0);
    expect(installs).toEqual(['0.3.0']);
    expect(restarts()).toBe(1);
    expect(lines.join('\n')).toContain('npm i -g @zyaochen/weaverbird@0.3.0 --registry=https://registry.npmjs.org');
  });

  it('refuses without --yes when not on a terminal', async () => {
    const { deps, lines, installs } = upgradeDeps({ isTTY: false });
    expect(await runUpgrade({}, deps)).toBe(1);
    expect(installs).toEqual([]);
    expect(lines.join('\n')).toContain('--yes');
  });

  it('asks on a terminal and stops on no', async () => {
    const asked: string[] = [];
    const no = upgradeDeps({ isTTY: true, confirm: async (q) => { asked.push(q); return false; } });
    expect(await runUpgrade({}, no.deps)).toBe(1);
    expect(no.installs).toEqual([]);
    expect(asked).toHaveLength(1);
    const yes = upgradeDeps({ isTTY: true, confirm: async () => true });
    expect(await runUpgrade({}, yes.deps)).toBe(0);
    expect(yes.installs).toEqual(['0.3.0']);
  });

  it('refuses a copy that is not installed with npm -g and says how to update it', async () => {
    const { deps, lines, installs } = upgradeDeps({ installLocation: async () => CHECKOUT });
    expect(await runUpgrade({ yes: true }, deps)).toBe(1);
    expect(installs).toEqual([]);
    expect(lines.join('\n')).toMatch(/不是 npm 全局安装的[\s\S]*git pull/);
  });

  it('does not restart when the install fails', async () => {
    const { deps, lines, restarts } = upgradeDeps({ install: async () => ({ ok: false, output: 'EACCES' }) });
    expect(await runUpgrade({ yes: true }, deps)).toBe(1);
    expect(restarts()).toBe(0);
    expect(lines.join('\n')).toContain('EACCES');
  });

  it('--version installs that version, a downgrade included', async () => {
    const { deps, lines, installs } = upgradeDeps();
    expect(await runUpgrade({ yes: true, version: '0.2.0' }, deps)).toBe(0);
    expect(installs).toEqual(['0.2.0']);
    expect(lines.join('\n')).toContain('降级到 0.2.0');
  });
});

describe('/upgrade', () => {
  let root: string;
  let store: BindingStore;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'wb-upgrade-'));
    store = new BindingStore(join(root, 'wb-bot.db'));
  });
  afterEach(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });

  function chat(over: Partial<ChatUpgradeDeps> = {}) {
    const installs: string[] = [];
    const progress: string[] = [];
    let restartRequests = 0;
    const deps: ChatUpgradeDeps = {
      currentVersion: () => '0.2.1',
      resolveVersion: async () => '0.3.0',
      installLocation: async () => GLOBAL,
      install: async (version) => { installs.push(version); return { ok: true, output: 'added 1 package' }; },
      supervised: () => true,
      requestRestart: () => { restartRequests += 1; },
      ...over,
    };
    const ctx = (isOwner?: boolean): CommandContext => ({
      userOpenId: 'ou_me', threadId: 't1', store, botId: 'default',
      registry: { register() {}, lookup: () => null, list: () => [], async isAvailable() { return true; } } as AgentRegistry,
      upgrade: { deps, progress: async (text) => { progress.push(text); } },
      ...(isOwner === undefined ? {} : { isOwner }),
    });
    return { ctx, installs, progress, restartRequests: () => restartRequests };
  }

  it('is refused to a guest', async () => {
    const { ctx, installs } = chat();
    expect(await runCommand('/upgrade', ctx(false))).toBe(GUEST_REFUSAL);
    expect(await runCommand('/upgrade now', ctx(false))).toBe(GUEST_REFUSAL);
    expect(installs).toEqual([]);
  });

  it('reports current and latest', async () => {
    const { ctx, installs } = chat();
    const reply = await runCommand('/upgrade', ctx(true));
    expect(reply).toContain('当前版本 0.2.1 · npm 上最新 0.3.0');
    expect(reply).toContain('/upgrade now');
    expect(installs).toEqual([]);
    const upToDate = chat({ resolveVersion: async () => '0.2.1' });
    expect(await runCommand('/upgrade now', upToDate.ctx(true))).toContain('已经是最新版本');
    expect(upToDate.installs).toEqual([]);
  });

  it('now: installs, says so while it runs, and asks for an idle restart', async () => {
    const { ctx, installs, progress, restartRequests } = chat();
    const reply = await runCommand('/upgrade now', ctx(true));
    expect(installs).toEqual(['0.3.0']);
    expect(progress[0]).toContain('正在安装 0.3.0');
    expect(restartRequests()).toBe(1);
    expect(reply).toContain('✅ 已安装 0.3.0');
    expect(reply).toContain('任务都结束后重启');
  });

  it('now: no restart request when nothing would start the bot again, or when the install fails', async () => {
    const unsupervised = chat({ supervised: () => false });
    expect(await runCommand('/upgrade now', unsupervised.ctx(true))).toContain('不会自己重启');
    expect(unsupervised.restartRequests()).toBe(0);
    const failing = chat({ install: async () => ({ ok: false, output: 'npm ERR! EACCES' }) });
    const reply = await runCommand('/upgrade now', failing.ctx(true));
    expect(reply).toContain('❌ 安装 0.3.0 失败');
    expect(reply).toContain('EACCES');
    expect(failing.restartRequests()).toBe(0);
  });

  it('now: refuses a copy not installed with npm -g', async () => {
    const { ctx, installs } = chat({ installLocation: async () => CHECKOUT });
    expect(await runCommand('/upgrade now', ctx(true))).toContain('不是 npm 全局安装的');
    expect(installs).toEqual([]);
  });

  it('shows a known newer version in /status', async () => {
    const { ctx } = chat();
    const reply = await runCommand('/status', { ...ctx(true), updateNotice: () => '🆕 有新版本 0.3.0 (现在是 0.2.1), 发 /upgrade 查看' });
    expect(reply).toContain('🆕 有新版本 0.3.0');
  });
});

describe('new-version notice', () => {
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'wb-update-')); });
  afterEach(() => { rmSync(dataDir, { recursive: true, force: true }); });

  const silent = { debug: () => {}, info: () => {} };

  function notifier(over: { latest?: () => Promise<string | null>; env?: NodeJS.ProcessEnv; recipients?: string[]; current?: string; send?: (id: string, text: string) => Promise<void> } = {}) {
    const sent: Array<{ openId: string; text: string }> = [];
    const n = new UpdateNotifier({
      dataDir,
      botId: 'default',
      env: over.env ?? {},
      currentVersion: over.current ?? '0.2.1',
      resolveLatest: over.latest ?? (async () => '0.3.0'),
      send: over.send ?? (async (openId, text) => { sent.push({ openId, text }); }),
      recipients: over.recipients ?? ['ou_owner'],
      log: silent,
      now: () => 1_000,
    });
    return { n, sent };
  }

  it('announces a newer version once, across restarts', async () => {
    const first = notifier();
    expect(await first.n.check()).toBe('announced');
    expect(first.sent).toHaveLength(1);
    expect(first.sent[0]!.openId).toBe('ou_owner');
    expect(first.sent[0]!.text).toContain('新版本 0.3.0');
    expect(await first.n.check()).toBe('already-announced');
    const afterRestart = notifier();
    expect(await afterRestart.n.check()).toBe('already-announced');
    expect(afterRestart.sent).toHaveLength(0);
    expect(readUpdateCheckState(dataDir, 'default')).toEqual({ latest: '0.3.0', checkedAt: 1_000, announced: '0.3.0' });
    const nextRelease = notifier({ latest: async () => '0.3.1' });
    expect(await nextRelease.n.check()).toBe('announced');
    expect(nextRelease.sent).toHaveLength(1);
  });

  it('says nothing when up to date, and nothing but a debug line when the lookup fails', async () => {
    const upToDate = notifier({ latest: async () => '0.2.1' });
    expect(await upToDate.n.check()).toBe('up-to-date');
    const offline = notifier({ latest: async () => { throw new Error('getaddrinfo ENOTFOUND'); } });
    expect(await offline.n.check()).toBe('failed');
    expect([...upToDate.sent, ...offline.sent]).toEqual([]);
  });

  it('tries again next time when no message got through', async () => {
    const failing = notifier({ send: async () => { throw new Error('230013'); } });
    expect(await failing.n.check()).toBe('send-failed');
    expect(readUpdateCheckState(dataDir, 'default').announced).toBeUndefined();
    expect(await notifier().n.check()).toBe('announced');
  });

  it('is off with WB_UPDATE_CHECK=0', async () => {
    let looked = false;
    const off = notifier({ env: { WB_UPDATE_CHECK: '0' }, latest: async () => { looked = true; return '0.3.0'; } });
    expect(await off.n.check()).toBe('disabled');
    expect(looked).toBe(false);
    expect(off.sent).toEqual([]);
    expect(updateCheckEnabled({})).toBe(true);
    expect(updateCheckEnabled({ WB_UPDATE_CHECK: 'off' })).toBe(false);
    expect(updateCheckEnabled({ WB_UPDATE_CHECK: '1' })).toBe(true);
  });

  it('tells the owners, or the only allowed person when no owners are set', () => {
    expect(noticeRecipients({ WB_OWNER_OPEN_IDS: 'ou_a,ou_b', WB_ALLOWED_OPEN_IDS: 'ou_c' })).toEqual(['ou_a', 'ou_b']);
    expect(noticeRecipients({ WB_ALLOWED_OPEN_IDS: 'ou_c' })).toEqual(['ou_c']);
    expect(noticeRecipients({ WB_ALLOWED_OPEN_IDS: 'ou_c,ou_d' })).toEqual([]);
    expect(noticeRecipients({})).toEqual([]);
  });

  it('without anyone to tell, marks it announced and leaves it to /status', async () => {
    const nobody = notifier({ recipients: [] });
    expect(await nobody.n.check()).toBe('no-recipients');
    expect(pendingUpdateNotice(dataDir, 'default', '0.2.1', {})).toContain('有新版本 0.3.0');
    expect(pendingUpdateNotice(dataDir, 'default', '0.3.0', {})).toBeNull();
    expect(pendingUpdateNotice(dataDir, 'default', '0.2.1', { WB_UPDATE_CHECK: '0' })).toBeNull();
    expect(JSON.parse(readFileSync(updateCheckPath(dataDir, 'default'), 'utf8'))).toMatchObject({ announced: '0.3.0' });
  });
});

describe('restart request from /upgrade', () => {
  it('requestIdleRestart leaves a request the watcher reads', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-upgrade-restart-'));
    try {
      const { requestIdleRestart } = await import('../../apps/wb-bot/src/service-restart.js');
      const request = requestIdleRestart(dataDir, 'default', 60_000, 5_000);
      expect(readRestartRequest(dataDir, 'default')).toEqual(request);
      expect(request.deadline).toBe(65_000);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('doctor version row', () => {
  it('warns when a newer version is out and stays quiet offline', async () => {
    const root = mkdtempSync(join(tmpdir(), 'wb-doctor-version-'));
    try {
      const base: DoctorDeps = {
        nodeVersion: 'v22.0.0',
        configDir: join(root, 'cfg'),
        dataDir: join(root, 'data'),
        commandExists: () => true,
        fetchBotIdentity: async () => ({ openId: 'ou_bot', appName: 'bot' }),
        fetchGrantedScopes: async () => [],
        openSqlite: () => {},
        currentVersion: '0.2.1',
      };
      const newer = await runDoctorChecks('default', { ...base, latestVersion: async () => '0.3.0' });
      expect(newer.find((r) => r.name === '版本')).toMatchObject({ status: 'warn', detail: expect.stringContaining('0.3.0') });
      const offline = await runDoctorChecks('default', { ...base, latestVersion: async () => { throw new Error('ENOTFOUND'); } });
      expect(offline.find((r) => r.name === '版本')).toMatchObject({ status: 'ok' });
      const { currentVersion: _unused, ...withoutVersion } = base;
      const none = await runDoctorChecks('default', withoutVersion);
      expect(none.find((r) => r.name === '版本')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
