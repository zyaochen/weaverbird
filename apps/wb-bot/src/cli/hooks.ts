import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDataDir } from '../../../../packages/core/src/paths.js';
import { listResidentRecords, residentRecordPath, type ResidentRecord } from '../../../../packages/core/src/resident/registry.js';
import { buildNodeInvocation } from '../approval-gate/hook-files.js';
import { readPayload, runApprovalHook } from '../approval-gate/hook-main.js';

/**
 * `wb-bot hooks install|uninstall|status`: the hooks a claude the bot did not start needs so that
 * its permission prompts, questions and approval-gate checks reach the chat once /adopt has taken
 * it over. They go into the user's `~/.claude/settings.json` (a backup is written first) and run
 * claude-hook-main, which does nothing for any claude the bot has not adopted.
 */

const HOOK_EVENTS = ['PreToolUse', 'PermissionRequest'] as const;
/** What marks our entries: the command runs this entry. */
const HOOK_ENTRY = 'claude-hook-main';
const TIMEOUT_S = { PreToolUse: 3605, PermissionRequest: 960 } as const;

type HookEntry = { type?: string; command?: string; timeout?: number };
type HookGroup = { matcher?: string; hooks?: HookEntry[] };
type Settings = { hooks?: Record<string, HookGroup[] | undefined> } & Record<string, unknown>;

export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env['CLAUDE_CONFIG_DIR']?.trim() || join(homedir(), '.claude'), 'settings.json');
}

function isOurs(entry: HookEntry): boolean {
  return typeof entry.command === 'string' && entry.command.includes(HOOK_ENTRY);
}

function readSettings(path: string): Settings {
  if (!existsSync(path)) return {};
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${path} is not a JSON object`);
  return parsed as Settings;
}

function writeSettings(path: string, settings: Settings): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, path);
}

function backup(path: string, now: Date): string | null {
  if (!existsSync(path)) return null;
  const target = `${path}.wb-backup-${now.toISOString().replace(/[:.]/g, '-')}`;
  copyFileSync(path, target);
  return target;
}

/** Events whose hooks already include ours. */
export function installedHookEvents(settings: Settings): string[] {
  return HOOK_EVENTS.filter((event) => (settings.hooks?.[event] ?? []).some((group) => (group.hooks ?? []).some(isOurs)));
}

export function claudeHooksInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return installedHookEvents(readSettings(claudeSettingsPath(env))).length === HOOK_EVENTS.length;
  } catch {
    return false;
  }
}

/** The settings with our hooks added (once); everything else stays as it was. */
export function withHooks(settings: Settings, command: string): Settings {
  const hooks = { ...(settings.hooks ?? {}) };
  for (const event of HOOK_EVENTS) {
    const groups = (hooks[event] ?? []).map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((entry) => !isOurs(entry)) }))
      .filter((group) => group.hooks.length > 0);
    groups.push({ matcher: '*', hooks: [{ type: 'command', command, timeout: TIMEOUT_S[event] }] });
    hooks[event] = groups;
  }
  return { ...settings, hooks };
}

/** The settings with our hooks taken out, and nothing else changed. */
export function withoutHooks(settings: Settings): Settings {
  if (!settings.hooks) return settings;
  const hooks = { ...settings.hooks };
  for (const event of HOOK_EVENTS) {
    const before = hooks[event];
    if (!before) continue;
    const groups = before.map((group) => ({ ...group, hooks: (group.hooks ?? []).filter((entry) => !isOurs(entry)) }))
      .filter((group, index) => group.hooks.length > 0 || (before[index]!.hooks ?? []).length === 0);
    if (groups.length > 0) hooks[event] = groups;
    else delete hooks[event];
  }
  const { hooks: _hooks, ...rest } = settings;
  return Object.keys(hooks).length > 0 ? { ...rest, hooks } : rest;
}

export function hookCommand(entryPath: string, dataDir: string): string {
  return `${buildNodeInvocation(entryPath)} --data-dir ${JSON.stringify(dataDir)}`;
}

/** The hook entry next to this module: .ts when running from source, .js when built. */
export function claudeHookEntryPath(moduleUrl: string = import.meta.url): string {
  return fileURLToPath(new URL(`./${HOOK_ENTRY}${moduleUrl.endsWith('.ts') ? '.ts' : '.js'}`, moduleUrl));
}

export type HooksCommandDeps = { env?: NodeJS.ProcessEnv; entryPath?: string; dataDir?: string; now?: Date; out?: (line: string) => void };

export function runHooksCommand(action: string | undefined, deps: HooksCommandDeps = {}): number {
  const env = deps.env ?? process.env;
  const out = deps.out ?? ((line: string) => console.log(line));
  const path = claudeSettingsPath(env);
  let settings: Settings;
  try {
    settings = readSettings(path);
  } catch (error) {
    out(`读不了 ${path}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  const installed = installedHookEvents(settings);
  if (action === 'status' || !action) {
    out(installed.length === HOOK_EVENTS.length
      ? `已装: ${path} 里有 wb-bot 的 ${HOOK_EVENTS.join(' / ')} hook`
      : installed.length > 0 ? `只装了一部分 (${installed.join(', ')}), 重新运行 wb-bot hooks install` : `没装: ${path} 里没有 wb-bot 的 hook`);
    return 0;
  }
  const now = deps.now ?? new Date();
  if (action === 'install') {
    const command = hookCommand(deps.entryPath ?? claudeHookEntryPath(), deps.dataDir ?? resolveDataDir());
    const next = withHooks(settings, command);
    if (JSON.stringify(next) === JSON.stringify(settings)) {
      out(`已经装好了, ${path} 没有改动`);
      return 0;
    }
    const saved = backup(path, now);
    writeSettings(path, next);
    out(`已写入 ${path}${saved ? `, 原文件备份在 ${saved}` : ''}`);
    out('只对 /adopt 接管的 claude 起作用; 其他 claude 每次用工具时会多跑一次这个 hook, 它什么都不做就退出');
    return 0;
  }
  if (action === 'uninstall') {
    if (installed.length === 0) {
      out(`${path} 里没有 wb-bot 的 hook`);
      return 0;
    }
    const saved = backup(path, now);
    writeSettings(path, withoutHooks(settings));
    out(`已从 ${path} 删掉 wb-bot 的 hook${saved ? `, 原文件备份在 ${saved}` : ''}`);
    return 0;
  }
  out('用法: wb-bot hooks install|uninstall|status');
  return 2;
}

/** The record of an adopted claude by its session id, across the bots under the data dir. */
export function findAdoptedRecord(dataDir: string, sessionId: string): { record: ResidentRecord; dir: string } | null {
  const root = join(dataDir, 'resident');
  if (!existsSync(root)) return null;
  for (const bot of readdirSync(root)) {
    const dir = join(root, bot);
    const record = listResidentRecords(dir).find((entry) => entry.adopted && entry.sessionId === sessionId);
    if (record) return { record, dir };
  }
  return null;
}

/**
 * `claude-hook-main --data-dir D`: the hook in the user's settings. A claude the bot started
 * has its own hook through --settings, and any claude not adopted has nothing to do with the bot;
 * both get no answer. For an adopted claude with a run of the bot going, it acts as the bot's
 * hook does for that run.
 */
export function runGlobalClaudeHook(args: readonly string[], env: NodeJS.ProcessEnv = process.env, raw?: string): void {
  if (env['WB_RESIDENT_FILE'] || env['WB_APPROVAL_RUN_ID']) process.exit(0);
  const flag = args.indexOf('--data-dir');
  const dataDir = flag >= 0 ? args[flag + 1] : undefined;
  let payload: ReturnType<typeof readPayload> & { session_id?: string };
  try {
    payload = readPayload(raw) as typeof payload;
  } catch {
    process.exit(0);
  }
  const found = dataDir && payload.session_id ? findAdoptedRecord(dataDir, payload.session_id) : null;
  const turn = found?.record.turn;
  const owner = found?.record.owner;
  if (!found || !turn || turn.endedAt || !owner) process.exit(0);
  runApprovalHook({
    ...env,
    WB_DATA_DIR: owner.dataDir,
    WB_RUN_ID: turn.runId,
    WB_APPROVAL_RUN_ID: turn.runId,
    WB_APPROVAL_BOT_ID: owner.botId,
    WB_APPROVAL_SESSION_ID: owner.sessionId,
    WB_APPROVAL_USER_OPEN_ID: owner.userOpenId,
    WB_APPROVAL_THREAD_ID: owner.threadId,
    WB_APPROVAL_SOURCE_MESSAGE_ID: turn.sourceMessageId,
    WB_APPROVAL_REPLY_MESSAGE_ID: turn.replyMessageId,
    WB_APPROVAL_AGENT_ID: owner.agentId,
    WB_RESIDENT_FILE: residentRecordPath(found.dir, found.record.key),
  }, payload);
}
