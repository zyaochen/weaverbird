import { mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { siblingEntry } from '../../apps/wb-bot/src/boot/entry-path.js';
import { isEntryModule } from '../../packages/core/src/util/entry-module.js';
import { lacksLarkCredentials } from '../../apps/wb-bot/src/cli/preflight.js';
import { resolveWbRunnerMainPath } from '../../apps/wb-bot/src/feishu/transport.js';

describe('entry paths for source and compiled runs', () => {
  it('keeps the caller extension so compiled code never points at .ts', () => {
    expect(siblingEntry('file:///pkg/dist/apps/wb-bot/src/feishu/event-handler.js', '../approval-gate/hook-main'))
      .toBe('/pkg/dist/apps/wb-bot/src/approval-gate/hook-main.js');
    expect(siblingEntry('file:///repo/apps/wb-bot/src/feishu/event-handler.ts', '../approval-gate/hook-main'))
      .toBe('/repo/apps/wb-bot/src/approval-gate/hook-main.ts');
  });

  it('resolves the runner inside the installed package when running compiled code', () => {
    const installed = 'file:///usr/lib/node_modules/@scope/pkg/dist/apps/wb-bot/src/feishu/transport.js';
    expect(resolveWbRunnerMainPath(installed, {}))
      .toBe('/usr/lib/node_modules/@scope/pkg/dist/packages/core/src/runner/wb-runner-main.js');
  });

  it('falls back to the source runner when running from source without a build', () => {
    expect(resolveWbRunnerMainPath('file:///no-such-repo/apps/wb-bot/src/feishu/transport.ts', {}))
      .toBe('/no-such-repo/packages/core/src/runner/wb-runner-main.ts');
  });

  it('honours WB_RUNNER_MAIN', () => {
    expect(resolveWbRunnerMainPath('file:///x/transport.js', { WB_RUNNER_MAIN: '/custom/runner.js' })).toBe('/custom/runner.js');
  });

  it('treats an npm bin symlink to the module as the entry point', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wb-entry-'));
    try {
      const target = join(dir, 'main.js');
      writeFileSync(target, '');
      const bin = join(dir, 'wb-cli');
      symlinkSync(target, bin);
      const url = pathToFileURL(realpathSync(target)).href;
      expect(isEntryModule(url, bin)).toBe(true);
      expect(isEntryModule(url, target)).toBe(true);
      expect(isEntryModule(url, join(dir, 'missing'))).toBe(false);
      expect(isEntryModule(url, undefined)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('flags a missing Feishu credential pair only when both are empty', () => {
    expect(lacksLarkCredentials({})).toBe(true);
    expect(lacksLarkCredentials({ LARK_APP_ID: ' ', LARK_APP_SECRET: '' })).toBe(true);
    expect(lacksLarkCredentials({ LARK_APP_ID: 'cli_x' })).toBe(false);
  });
});
