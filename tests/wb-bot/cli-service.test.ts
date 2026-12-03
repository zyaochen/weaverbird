import { describe, expect, it } from 'vitest';
import { buildServiceSpec, renderLaunchdPlist, renderSystemdUnit, runService, type CommandResult, type ServiceDeps, type ServiceSpec } from '../../apps/wb-bot/src/cli/service.js';
import { parseArgs } from '../../apps/wb-bot/src/cli/parse-args.js';

const spec: ServiceSpec = {
  botId: 'mybot',
  nodePath: '/opt/node 22/bin/node',
  entryPath: '/usr/lib/node_modules/@x/weaverbird/dist/apps/wb-bot/src/main.js',
  workingDirectory: '/Users/me',
  env: { PATH: '/opt/node/bin:/usr/bin', WB_CONFIG_DIR: '/Users/me/cfg & co' },
  stdoutPath: '/dev/null',
  stderrPath: '/Users/me/.weaverbird/logs/mybot/service.err.log',
};

function fakeDeps(
  platform: NodeJS.Platform,
  responses: (command: string, args: string[]) => Partial<CommandResult> = () => ({}),
  onSleep: () => void = () => {},
) {
  const calls: string[] = [];
  const files = new Map<string, string>();
  const lines: string[] = [];
  const clock = { at: 1_000_000 };
  const deps: ServiceDeps = {
    platform,
    uid: 501,
    home: '/Users/me',
    run: (command, args) => {
      calls.push(`${command} ${args.join(' ')}`);
      return { status: 0, stdout: '', stderr: '', ...responses(command, args) };
    },
    writeFile: (path, content) => { files.set(path, content); },
    removeFile: (path) => { files.delete(path); },
    fileExists: (path) => files.has(path),
    sleep: async (ms) => { clock.at += ms; onSleep(); },
    print: (line) => lines.push(line),
    readFile: (path) => files.get(path) ?? null,
    now: () => clock.at,
    newId: () => 'req-1',
  };
  return { deps, calls, files, lines, clock };
}

describe('wb-bot service', () => {
  it('renders a launchd plist with escaped values and only the passed-through env', () => {
    const plist = renderLaunchdPlist(spec);
    expect(plist).toContain('<string>com.weaverbird.wb-bot.mybot</string>');
    expect(plist).toContain('<string>--bot</string>\n      <string>mybot</string>');
    expect(plist).toContain('<string>/Users/me/cfg &amp; co</string>');
    expect(plist).not.toContain('ANTHROPIC');
  });

  it('renders a systemd unit with quoted paths', () => {
    const unit = renderSystemdUnit(spec);
    expect(unit).toContain('ExecStart="/opt/node 22/bin/node" /usr/lib/node_modules/@x/weaverbird/dist/apps/wb-bot/src/main.js --bot mybot');
    expect(unit).toContain('Environment="WB_CONFIG_DIR=/Users/me/cfg & co"');
    expect(unit).toContain('StandardOutput=null');
    expect(unit).toContain('StandardError=append:/Users/me/.weaverbird/logs/mybot/service.err.log');
  });

  it('keeps model and credential env out of the service', () => {
    const built = buildServiceSpec('b', { PATH: '/bin', ANTHROPIC_MODEL: 'x', HTTPS_PROXY: 'y', WB_DATA_DIR: '/d' }, '/e/main.js', '/h');
    expect(built.env).toEqual({ PATH: '/bin', WB_DATA_DIR: '/d' });
    expect(built.stderrPath).toBe('/d/logs/b/service.err.log');
  });

  it('on macOS waits for an old job to unload before bootstrapping the new one', async () => {
    let loaded = 2;
    const { deps, calls, files } = fakeDeps('darwin', (command, args) => {
      if (command === 'launchctl' && args[0] === 'print') return loaded-- > 0 ? { status: 0, stdout: 'state = running\npid = 42\n' } : { status: 113 };
      return {};
    });
    expect(await runService('install', spec, deps)).toBe(0);
    expect(files.has('/Users/me/Library/LaunchAgents/com.weaverbird.wb-bot.mybot.plist')).toBe(true);
    expect(calls).toEqual([
      'launchctl print gui/501/com.weaverbird.wb-bot.mybot',
      'launchctl bootout gui/501/com.weaverbird.wb-bot.mybot',
      'launchctl print gui/501/com.weaverbird.wb-bot.mybot',
      'launchctl print gui/501/com.weaverbird.wb-bot.mybot',
      'launchctl bootstrap gui/501 /Users/me/Library/LaunchAgents/com.weaverbird.wb-bot.mybot.plist',
      'launchctl print gui/501/com.weaverbird.wb-bot.mybot',
    ]);
  });

  it('on Linux enables a user unit and reports a failed systemctl call', async () => {
    const ok = fakeDeps('linux');
    expect(await runService('install', spec, ok.deps)).toBe(0);
    expect(ok.calls).toContain('systemctl --user enable --now wb-bot-mybot.service');
    expect(ok.files.has('/Users/me/.config/systemd/user/wb-bot-mybot.service')).toBe(true);

    const bad = fakeDeps('linux', (_, args) => (args.includes('enable') ? { status: 1, stderr: 'Failed to connect to bus' } : {}));
    expect(await runService('install', spec, bad.deps)).toBe(1);
    expect(bad.lines.at(-1)).toContain('Failed to connect to bus');
  });

  it('dry-run writes nothing and uninstall removes the file', async () => {
    const { deps, calls, files, lines } = fakeDeps('darwin');
    expect(await runService('install', spec, deps, { dryRun: true })).toBe(0);
    expect(calls).toEqual([]);
    expect(files.size).toBe(0);
    expect(lines[0]).toContain('<key>Label</key>');

    files.set('/Users/me/Library/LaunchAgents/com.weaverbird.wb-bot.mybot.plist', 'x');
    expect(await runService('uninstall', spec, deps)).toBe(0);
    expect(files.size).toBe(0);
    expect(calls).toEqual(['launchctl bootout gui/501/com.weaverbird.wb-bot.mybot']);
  });

  it('refuses unsupported platforms', async () => {
    expect(await runService('install', spec, fakeDeps('win32').deps)).toBe(1);
  });

  it('parses service subcommands', () => {
    expect(parseArgs(['service', 'install', '--bot', 'b', '--dry-run'])).toEqual({ command: 'service', serviceAction: 'install', botId: 'b', dryRun: true });
    expect(() => parseArgs(['service'])).toThrow(/install, uninstall, status/);
    expect(parseArgs(['service', 'restart', '--now'])).toEqual({ command: 'service', serviceAction: 'restart', now: true });
    expect(parseArgs(['service', 'restart', '--timeout', '5'])).toEqual({ command: 'service', serviceAction: 'restart', timeoutMinutes: 5 });
    expect(() => parseArgs(['service', 'restart', '--timeout', 'x'])).toThrow(/minutes/);
  });
});

describe('wb-bot service restart', () => {
  const plist = '/Users/me/Library/LaunchAgents/com.weaverbird.wb-bot.mybot.plist';
  const requestPath = '/data/service/mybot/restart-request.json';
  const statusPath = '/data/service/mybot/restart-status.json';
  const launchd = (pid: () => number | null) => (command: string, args: string[]) => {
    if (command === 'launchctl' && args[0] === 'print') {
      const current = pid();
      return current === null ? { status: 113 } : { status: 0, stdout: `state = running\npid = ${current}\n` };
    }
    return {};
  };

  it('asks the bot to restart when idle and follows it until the new process is up', async () => {
    let pid: number | null = 42;
    let polls = 0;
    const t = fakeDeps('darwin', launchd(() => pid), () => {
      polls++;
      const request = t.files.get(requestPath);
      if (polls === 1 && request) t.files.set(statusPath, JSON.stringify({ id: 'req-1', state: 'waiting', activeRuns: 2, at: 1 }));
      if (polls === 3) { t.files.delete(requestPath); pid = null; }
      if (polls === 4) pid = 43;
    });
    t.files.set(plist, 'x');
    expect(await runService('restart', spec, t.deps, { dataDir: '/data', timeoutMs: 60_000 })).toBe(0);
    expect(t.lines.join('\n')).toContain('还有 2 个任务在跑');
    expect(t.lines.at(-1)).toBe('已重启, pid 43');
    expect(t.calls).toContain('launchctl kickstart gui/501/com.weaverbird.wb-bot.mybot');
    expect(t.calls.some((call) => call.includes('kickstart -k'))).toBe(false);
  });

  it('reports a timeout without restarting', async () => {
    const t = fakeDeps('darwin', launchd(() => 42), () => {
      t.files.set(statusPath, JSON.stringify({ id: 'req-1', state: 'timeout', activeRuns: 1, at: 1 }));
    });
    t.files.set(plist, 'x');
    expect(await runService('restart', spec, t.deps, { dataDir: '/data', timeoutMs: 60_000 })).toBe(1);
    expect(t.lines.at(-1)).toContain('没有重启');
  });

  it('gives up on a bot that never answers and points to --now', async () => {
    const t = fakeDeps('linux', (command, args) => (command === 'systemctl' && args[1] === 'show' ? { stdout: '42\n' } : {}));
    t.files.set('/Users/me/.config/systemd/user/wb-bot-mybot.service', 'x');
    expect(await runService('restart', spec, t.deps, { dataDir: '/data', timeoutMs: 60_000 })).toBe(1);
    expect(t.lines.at(-1)).toContain('--now');
    expect(t.files.has(requestPath)).toBe(false);
  });

  it('--now restarts right away; a bot that is not running is just started', async () => {
    const now = fakeDeps('linux');
    now.files.set('/Users/me/.config/systemd/user/wb-bot-mybot.service', 'x');
    expect(await runService('restart', spec, now.deps, { now: true })).toBe(0);
    expect(now.calls).toContain('systemctl --user restart wb-bot-mybot.service');

    let pid: number | null = null;
    const down = fakeDeps('darwin', launchd(() => pid), () => { pid = 50; });
    down.files.set(plist, 'x');
    expect(await runService('restart', spec, down.deps, { dataDir: '/data' })).toBe(0);
    expect(down.lines).toEqual(['服务没在运行, 直接启动.', '已启动, pid 50']);
    expect(down.files.has(requestPath)).toBe(false);
  });

  it('refuses when the service is not installed', async () => {
    const t = fakeDeps('darwin');
    expect(await runService('restart', spec, t.deps, { dataDir: '/data' })).toBe(1);
    expect(t.lines[0]).toContain('wb-bot service install');
  });
});
