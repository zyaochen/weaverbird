import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import Database from 'better-sqlite3';
import { resolveDataDir } from '../../../../packages/core/src/paths.js';
import { parseAcpAgents } from '../../../../packages/core/src/agent/acp-agent.js';
import { probeResidentClaude, type ResidentProbe } from '../../../../packages/core/src/resident/probe.js';
import { paneEnv } from '../../../../packages/core/src/resident/resident-turn-main.js';
import { commandExists, splitCommand } from '../agent-registry.js';
import { loadBotEnvFromFile, type BotConfig } from '../config/bot-env.js';
import { botEnvPath } from '../config/config-paths.js';
import { claudeBackendSetting, resolveTmux } from '../resident/manager.js';
import { readResidentCheckState } from '../resident/self-check.js';
import { createLarkBotIdentityFetcher, type BotIdentity } from '../feishu/bot-identity.js';
import { SETUP_PAGES } from '../feishu/error-text.js';
import { CWD_DENYLIST, validateCwd } from '../security/cwd-guard.js';
import { ownersFromEnv, parseAllowedOpenIds } from '../security/sender-allowlist.js';
import { FEISHU_SETUP_CHECKLIST } from './setup-checklist.js';
import { nativeModuleHint } from './preflight.js';
import { npmResolveVersion } from '../upgrade/upgrade.js';
import { updateCheckEnabled } from '../upgrade/update-notice.js';
import { compareVersions, isValidVersion, runningVersion } from '../upgrade/version.js';

export type CheckStatus = 'ok' | 'warn' | 'error';
/** `notes` are printed on their own indented lines under the detail. */
export interface CheckResult { name: string; status: CheckStatus; detail: string; notes?: string[] }

export interface DoctorDeps {
  nodeVersion: string;
  configDir: string;
  dataDir: string;
  commandExists: (command: string) => boolean;
  fetchBotIdentity: (appId: string, appSecret: string) => Promise<BotIdentity>;
  /** Tenant scopes the app has been granted (application/v6/scopes). */
  fetchGrantedScopes: (appId: string, appSecret: string) => Promise<string[]>;
  openSqlite: () => void;
  /** The running weaverbird version and a lookup of the latest published one; no version row without them. */
  currentVersion?: string;
  latestVersion?: () => Promise<string | null>;
  /**
   * Starts a claude in tmux the way the bot does and runs one turn on it (`wb-bot doctor
   * --resident`); no such row without it.
   */
  probeResident?: (input: ResidentProbeInput) => Promise<ResidentProbe>;
}

export type ResidentProbeInput = {
  /** claude and its flags, from WB_CLAUDE_COMMAND. */
  command: string[];
  tmux: string;
  /** The directory the probe's claude runs in. */
  cwd: string;
  /** WB_* settings of the bot's config file that are not in this process's env. */
  extraEnv: Record<string, string>;
};

const MIN_NODE_MAJOR = 22;
const IDENTITY_TIMEOUT_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${ms / 1000}s 内没有响应 (网络或飞书开放平台不可达)`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const AGENT_COMMANDS: Record<string, (config: BotConfig) => string> = {
  'claude-code': (config) => config.claudeCommand,
  codex: (config) => config.codexCommand,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function checkDataDir(dataDir: string, openSqlite: () => void): CheckResult {
  try {
    mkdirSync(dataDir, { recursive: true });
    const probe = join(dataDir, `.doctor-${process.pid}`);
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    openSqlite();
    return { name: '数据目录', status: 'ok', detail: `${dataDir} 可写, better-sqlite3 可用` };
  } catch (error) {
    return { name: '数据目录', status: 'error', detail: nativeModuleHint(error) ?? `${dataDir}: ${errorMessage(error)}` };
  }
}

function checkAgents(config: BotConfig, exists: (command: string) => boolean): CheckResult[] {
  const results = config.agentAllowed.filter((agent) => AGENT_COMMANDS[agent]).map((agent): CheckResult => {
    const command = AGENT_COMMANDS[agent]!(config);
    const ok = exists(splitCommand(command).head);
    return { name: `agent ${agent}`, status: ok ? 'ok' : 'warn', detail: ok ? `\`${command}\` 可用` : `\`${command}\` 不在 PATH 上` };
  });
  try {
    for (const acp of parseAcpAgents(config.extraEnv['WB_ACP_AGENTS'])) {
      const command = [acp.command, ...acp.args].join(' ');
      const ok = exists(acp.command);
      results.push({ name: `agent ${acp.id} (ACP)`, status: ok ? 'ok' : 'warn', detail: ok ? `\`${command}\` 可用` : `\`${acp.command}\` 不在 PATH 上` });
    }
  } catch (error) {
    results.push({ name: 'ACP agent', status: 'error', detail: errorMessage(error) });
  }
  if (results.length > 0 && results.every((result) => result.status !== 'ok')) {
    results.push({ name: 'agent', status: 'error', detail: '没有一个可用的 agent 命令, bot 收到消息只会回错误卡' });
  }
  return results;
}

/** claude conversations stay running in tmux unless WB_CLAUDE_BACKEND=print. */
function checkClaudeBackend(config: BotConfig, exists: (command: string) => boolean): CheckResult {
  const name = 'claude 常驻';
  if (!config.agentAllowed.includes('claude-code')) return { name, status: 'ok', detail: '没有启用 claude-code' };
  const setting = config.extraEnv['WB_CLAUDE_BACKEND'] ?? process.env['WB_CLAUDE_BACKEND'];
  if (claudeBackendSetting({ WB_CLAUDE_BACKEND: setting }) === 'print') return { name, status: 'ok', detail: 'WB_CLAUDE_BACKEND=print, 每条消息跑一次 claude -p' };
  const tmux = config.extraEnv['WB_TMUX_BIN']?.trim() || 'tmux';
  if (exists(tmux)) return { name, status: 'ok', detail: `每个对话的 claude 常驻在 tmux 里 (\`${tmux}\`)` };
  return {
    name,
    status: 'warn',
    detail: '没装 tmux, claude 退回每条消息跑一次 claude -p',
    notes: ['装上 tmux (macOS: brew install tmux) 后重启 bot; 不想常驻就设 WB_CLAUDE_BACKEND=print'],
  };
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`;

function screenNotes(screen: string, lines = 8): string[] {
  const tail = screen.split('\n').map((line) => line.trimEnd()).filter((line) => line.trim()).slice(-lines);
  return tail.length > 0 ? ['当时的画面:', ...tail.map((line) => `| ${line}`)] : [];
}

/** What one turn on a claude started for the check says about the resident backend here. */
export function residentProbeResult(probe: ResidentProbe): CheckResult {
  const name = '常驻自检';
  const { start, turn } = probe;
  if (!start.ok) {
    const setup = /^claude stopped at a setup page \(([\w-]+)\)$/.exec(start.message);
    if (setup) {
      return {
        name,
        status: 'error',
        detail: `claude 没启动起来: 停在${SETUP_PAGES[setup[1]!] ?? '首次设置页'}`,
        notes: ['在这个终端里用 WB_CLAUDE_COMMAND 的命令跑一次 claude, 走完登录和首次设置, 再跑一次自检', ...screenNotes(start.screen)],
      };
    }
    return { name, status: 'error', detail: `claude 没启动起来: ${start.message}`, notes: screenNotes(start.screen) };
  }
  if (!turn) return { name, status: 'error', detail: `claude 起来了 (${seconds(start.ms)}), 但没有跑这一轮` };
  const has = (present: boolean) => (present ? '有' : '没有');
  const seen = `transcript 里: 发出的话${has(turn.records.prompt)}, claude 的答复${has(turn.records.assistant)}, 回合结束记录${has(turn.records.turnDuration)}`;
  if (turn.result === 'timeout') {
    return { name, status: 'error', detail: `claude 起来了 (${seconds(start.ms)}), 但这一轮等了 ${seconds(turn.ms)} 还没有结束`, notes: [seen] };
  }
  if (turn.result !== 'done') {
    const [first = '', ...rest] = (turn.error ?? '这一轮被中断了').split('\n');
    return { name, status: 'error', detail: `claude 起来了 (${seconds(start.ms)}), 但这一轮没跑通: ${first}`, notes: [...screenNotes(rest.join('\n')), seen] };
  }
  if (!turn.reply || !turn.records.assistant) {
    return {
      name,
      status: 'error',
      detail: '这一轮结束了, 但没读到 claude 的答复: 装的 claude 写 transcript 的格式可能和 bot 认得的不一样',
      notes: [seen],
    };
  }
  const notes: string[] = [];
  let status: CheckStatus = 'ok';
  if (!start.status) {
    status = 'warn';
    notes.push('claude 的状态文件里没有 status: 它停在确认框上时 bot 只能靠读屏判断, 升级 claude 可以解决');
  }
  if (!turn.records.turnDuration) {
    status = 'warn';
    notes.push('transcript 里没有回合结束记录 (turn_duration): 改为等 claude 回到空闲再收尾, 每轮多等约 3 秒');
  }
  if (!turn.contextTokens) notes.push('这一轮没有报上下文用量, 卡片上不会有上下文占用那一行');
  if (start.bracketedPaste === null) notes.push('这个 tmux 报不出输入框是否就绪 (3.7 之前的版本), 启动时改为多等一会儿');
  const reply = turn.reply.length > 40 ? `${turn.reply.slice(0, 40)}…` : turn.reply;
  return { name, status, detail: `起 claude ${seconds(start.ms)}, 跑一轮 ${seconds(turn.ms)}, 答复「${reply.replace(/\s+/g, ' ')}」`, notes };
}

async function checkResidentProbe(config: BotConfig, dataDir: string, deps: DoctorDeps): Promise<CheckResult> {
  const name = '常驻自检';
  const skipped = (why: string): CheckResult => ({ name, status: 'warn', detail: `没有跑: ${why}` });
  if (!config.agentAllowed.includes('claude-code')) return skipped('没有启用 claude-code');
  if (claudeBackendSetting({ WB_CLAUDE_BACKEND: config.extraEnv['WB_CLAUDE_BACKEND'] ?? process.env['WB_CLAUDE_BACKEND'] }) === 'print') {
    return skipped('WB_CLAUDE_BACKEND=print, claude 不常驻');
  }
  const tmux = config.extraEnv['WB_TMUX_BIN']?.trim() || 'tmux';
  if (!deps.commandExists(tmux)) return skipped('没装 tmux');
  const { head, prepend } = splitCommand(config.claudeCommand);
  if (!deps.commandExists(head)) return skipped(`\`${head}\` 不在 PATH 上`);
  try {
    return residentProbeResult(await deps.probeResident!({ command: [head, ...prepend], tmux, cwd: join(dataDir, 'doctor-probe'), extraEnv: config.extraEnv }));
  } catch (error) {
    return { name, status: 'error', detail: errorMessage(error) };
  }
}

/** Any one scope of a group is enough; Feishu has split the old im:message into finer scopes. */
const REQUIRED_SCOPES: ReadonlyArray<{ label: string; anyOf: readonly string[] }> = [
  { label: '收单聊消息', anyOf: ['im:message.p2p_msg:readonly', 'im:message.p2p_msg', 'im:message'] },
  { label: '收群里 @ 机器人的消息', anyOf: ['im:message.group_at_msg:readonly', 'im:message.group_at_msg', 'im:message.group_at_msg.include_bot:readonly', 'im:message'] },
  { label: '以机器人身份发消息', anyOf: ['im:message:send_as_bot', 'im:message'] },
  { label: '下载图片和文件', anyOf: ['im:resource'] },
];
const OPTIONAL_SCOPES: ReadonlyArray<{ label: string; anyOf: readonly string[] }> = [
  { label: '卡片逐字输出', anyOf: ['cardkit:card:write'] },
  { label: '群里不 @ 也响应', anyOf: ['im:message.group_msg', 'im:message.group_msg:readonly', 'im:message.group_msg.include_bot:read'] },
  { label: '合并转发里显示发送人名字', anyOf: ['contact:user.base:readonly'] },
];

async function checkScopes(config: BotConfig, fetchGrantedScopes: DoctorDeps['fetchGrantedScopes']): Promise<CheckResult> {
  const name = '应用权限';
  let granted: Set<string>;
  try {
    granted = new Set(await fetchGrantedScopes(config.larkAppId, config.larkAppSecret));
  } catch (error) {
    return { name, status: 'warn', detail: `读不到权限列表 (${errorMessage(error)})`, notes: ['请按下面的清单人工核对'] };
  }
  const has = (group: { anyOf: readonly string[] }) => group.anyOf.some((scope) => granted.has(scope));
  const describe = (group: { label: string; anyOf: readonly string[] }) => `${group.label} (${group.anyOf[0]})`;
  const missing = REQUIRED_SCOPES.filter((group) => !has(group));
  const optionalMissing = OPTIONAL_SCOPES.filter((group) => !has(group)).map(describe);
  const optionalNotes = optionalMissing.length > 0 ? [`可选未开 ${optionalMissing.length} 项:`, ...optionalMissing.map((scope) => `· ${scope}`)] : [];
  if (missing.length > 0) {
    return {
      name,
      status: 'error',
      detail: `缺少 ${missing.length} 项必需权限, 开通后要发布新版本才生效`,
      notes: [...missing.map((group) => `· ${describe(group)}`), ...optionalNotes],
    };
  }
  return { name, status: 'ok', detail: '必需权限都已开通', notes: optionalNotes };
}

function checkAllowlist(config: BotConfig): CheckResult {
  const name = '使用名单';
  try {
    const ids = parseAllowedOpenIds(config.extraEnv['WB_ALLOWED_OPEN_IDS']);
    const owners = ownersFromEnv({ WB_OWNER_OPEN_IDS: config.extraEnv['WB_OWNER_OPEN_IDS'] });
    if (owners.restricted) {
      const ownerIds = ids.filter((id) => owners.isOwner(id));
      const detail = ids.length > 0
        ? `只响应 ${ids.length} 个人, 其中 ${ownerIds.length} 个是主人, 其余只读 (WB_OWNER_OPEN_IDS)`
        : '任何人都能发消息, 主人以外只读 (WB_OWNER_OPEN_IDS)';
      if (ids.length > 0 && ownerIds.length === 0) {
        return { name, status: 'warn', detail, notes: ['WB_OWNER_OPEN_IDS 里的人都不在 WB_ALLOWED_OPEN_IDS 里, 机器人不会响应他们'] };
      }
      return { name, status: 'ok', detail };
    }
    if (ids.length > 1) {
      return {
        name,
        status: 'warn',
        detail: `只响应 ${ids.length} 个人, 但没设 WB_OWNER_OPEN_IDS: 每个人都能让 agent 以你的身份在这台电脑上执行命令`,
        notes: ['把你自己的 open_id 填进 WB_OWNER_OPEN_IDS, 其他人就只能只读'],
      };
    }
    if (ids.length > 0) return { name, status: 'ok', detail: `只响应 ${ids.length} 个人 (WB_ALLOWED_OPEN_IDS)` };
    return {
      name,
      status: 'warn',
      detail: '没有设置 WB_ALLOWED_OPEN_IDS, 任何能给机器人发消息的人都能在这台电脑上执行命令',
      notes: ['私聊机器人发 /whoami 拿到 open_id 后填进配置文件'],
    };
  } catch (error) {
    return { name, status: 'error', detail: errorMessage(error) };
  }
}

async function checkVersion(current: string, latestVersion: (() => Promise<string | null>) | undefined): Promise<CheckResult> {
  const name = '版本';
  if (!latestVersion) return { name, status: 'ok', detail: `${current} (WB_UPDATE_CHECK=0, 没查新版本)` };
  let latest: string | null;
  try {
    latest = await latestVersion();
  } catch (error) {
    return { name, status: 'ok', detail: `${current} (查不到 npm 上的最新版本: ${errorMessage(error)})` };
  }
  if (!latest) return { name, status: 'ok', detail: `${current} (查不到 npm 上的最新版本)` };
  if (!isValidVersion(current) || compareVersions(latest, current) <= 0) return { name, status: 'ok', detail: `${current}, 是最新版本` };
  return { name, status: 'warn', detail: `${current}, npm 上有新版本 ${latest}`, notes: ['wb-bot upgrade 升级 (npm 全局安装的); 源码运行的 git pull 后重新 build'] };
}

export async function runDoctorChecks(botId: string, deps: DoctorDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  const major = Number.parseInt(deps.nodeVersion.replace(/^v/, ''), 10);
  results.push(major >= MIN_NODE_MAJOR
    ? { name: 'Node', status: 'ok', detail: deps.nodeVersion }
    : { name: 'Node', status: 'error', detail: `${deps.nodeVersion}, 需要 ${MIN_NODE_MAJOR}+` });

  const configPath = botEnvPath(deps.configDir, botId);
  let config: BotConfig | undefined;
  try {
    config = loadBotEnvFromFile(configPath);
    results.push({ name: '配置文件', status: 'ok', detail: configPath });
  } catch (error) {
    results.push({ name: '配置文件', status: 'error', detail: errorMessage(error), notes: [`可以用 wb-bot init --bot ${botId} 生成`] });
  }

  if (config) {
    try {
      const identity = await deps.fetchBotIdentity(config.larkAppId, config.larkAppSecret);
      results.push({ name: '飞书凭证', status: 'ok', detail: `应用「${identity.appName ?? '?'}」, bot open_id ${identity.openId}` });
      results.push(await checkScopes(config, deps.fetchGrantedScopes));
    } catch (error) {
      results.push({ name: '飞书凭证', status: 'error', detail: `取 bot 信息失败: ${errorMessage(error)}`, notes: ['检查 App ID / Secret, 以及是否开启了机器人能力'] });
    }
    results.push(...checkAgents(config, deps.commandExists));
    results.push(checkClaudeBackend(config, deps.commandExists));
    const dataDir = config.extraEnv['WB_DATA_DIR']?.trim() || deps.dataDir;
    if (deps.probeResident) results.push(await checkResidentProbe(config, dataDir, deps));
    else results.push(...lastSelfCheck(config, dataDir, botId));
    results.push(checkAllowlist(config));
    if (config.defaultCwd) {
      const cwd = validateCwd(config.defaultCwd, [config.defaultCwd], CWD_DENYLIST);
      results.push(cwd.ok
        ? { name: '默认工作目录', status: 'ok', detail: cwd.path }
        : { name: '默认工作目录', status: 'error', detail: `${config.defaultCwd}: ${cwd.reason}` });
    } else {
      results.push({ name: '默认工作目录', status: 'warn', detail: '未设置 WB_DEFAULT_CWD, 会退回 bot 启动目录' });
    }
  }

  if (deps.currentVersion) {
    const checkOn = updateCheckEnabled({ WB_UPDATE_CHECK: config?.extraEnv['WB_UPDATE_CHECK'] ?? process.env['WB_UPDATE_CHECK'] });
    results.push(await checkVersion(deps.currentVersion, checkOn ? deps.latestVersion : undefined));
  }

  const dataDir = config?.extraEnv['WB_DATA_DIR']?.trim() || deps.dataDir;
  results.push(checkDataDir(dataDir, deps.openSqlite));
  return results;
}

const ICON: Record<CheckStatus, string> = { ok: '✅', warn: '⚠️', error: '❌' };
const WIDE_CHAR = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/;

/** Terminal columns: CJK characters take two. */
function displayWidth(text: string): number {
  let width = 0;
  for (const char of text) width += WIDE_CHAR.test(char) ? 2 : 1;
  return width;
}

/** One aligned line per check, notes indented under it, and a count at the end. */
export function renderDoctorReport(results: readonly CheckResult[]): string {
  const nameWidth = Math.max(...results.map((result) => displayWidth(result.name)));
  const noteIndent = ' '.repeat(3 + nameWidth + 2);
  const lines = results.flatMap((result) => [
    `${ICON[result.status]} ${result.name}${' '.repeat(nameWidth - displayWidth(result.name))}  ${result.detail}`,
    ...(result.notes ?? []).map((note) => `${noteIndent}${note}`),
  ]);
  const count = (status: CheckStatus) => results.filter((result) => result.status === status).length;
  lines.push('', `共 ${results.length} 项: ${count('ok')} 通过 · ${count('warn')} 提醒 · ${count('error')} 失败`);
  if (count('error') > 0) lines.push('先处理 ❌ 项, 改完再跑一次 wb-bot doctor');
  return lines.join('\n');
}

/** The manual Feishu checklist is only useful until the granted scopes have been read and found complete. */
export function needsSetupChecklist(results: readonly CheckResult[]): boolean {
  return !results.some((result) => result.name === '应用权限' && result.status === 'ok');
}

function larkClient(appId: string, appSecret: string): Lark.Client {
  return new Lark.Client({ appId, appSecret, loggerLevel: Lark.LoggerLevel.error });
}

const pad = (value: number) => String(value).padStart(2, '0');

/** The check the bot ran by itself when it last met a new claude version; no row before the first one. */
function lastSelfCheck(config: BotConfig, dataDir: string, botId: string): CheckResult[] {
  if (!config.agentAllowed.includes('claude-code')) return [];
  if (claudeBackendSetting({ WB_CLAUDE_BACKEND: config.extraEnv['WB_CLAUDE_BACKEND'] ?? process.env['WB_CLAUDE_BACKEND'] }) === 'print') return [];
  const state = readResidentCheckState(dataDir, botId);
  if (!state) return [];
  const at = new Date(state.checkedAt);
  const when = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
  return [{
    name: '常驻自检',
    status: state.status,
    detail: `bot 在 ${when} 对 claude ${state.version} 自己跑的一轮: ${state.detail}`,
    notes: [...state.notes, `现在重跑一轮: wb-bot doctor --bot ${botId} --resident`],
  }];
}

/** The probe on a tmux server and in files of its own, both gone afterwards. */
export async function probeResident(input: ResidentProbeInput, socket = `wb-doctor-${process.pid}`): Promise<ResidentProbe> {
  const dir = mkdtempSync(join(tmpdir(), 'wb-doctor-'));
  try {
    return await probeResidentClaude({
      socket,
      tmuxBin: resolveTmux({ ...process.env, WB_TMUX_BIN: input.tmux }) ?? input.tmux,
      dir,
      cwd: input.cwd,
      command: input.command,
      env: paneEnv({ ...process.env, ...input.extraEnv }),
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function runDoctorCommand(botId: string, configDir: string, options: { resident?: boolean } = {}): Promise<number> {
  if (options.resident) console.log('常驻自检会起一个 claude 跑一轮 (用掉一次很短的对话), 大约十几秒…\n');
  const results = await runDoctorChecks(botId, {
    nodeVersion: process.version,
    configDir,
    dataDir: resolveDataDir(),
    commandExists,
    fetchBotIdentity: (appId, appSecret) => withTimeout(createLarkBotIdentityFetcher(larkClient(appId, appSecret)).fetch(), IDENTITY_TIMEOUT_MS),
    fetchGrantedScopes: async (appId, appSecret) => {
      const result = await withTimeout(larkClient(appId, appSecret).application.v6.scope.list({}), IDENTITY_TIMEOUT_MS);
      if (result.code !== 0) throw new Error(`code ${result.code}: ${result.msg ?? ''}`);
      return (result.data?.scopes ?? []).filter((scope) => scope.scope_type === 'tenant' && scope.grant_status === 1).map((scope) => scope.scope_name);
    },
    openSqlite: () => new Database(':memory:').close(),
    currentVersion: runningVersion(),
    latestVersion: () => npmResolveVersion('latest'),
    ...(options.resident ? { probeResident } : {}),
  });
  console.log(`wb-bot doctor · bot ${botId}\n`);
  console.log(renderDoctorReport(results));
  if (needsSetupChecklist(results)) console.log(`\n${FEISHU_SETUP_CHECKLIST}`);
  return results.some((result) => result.status === 'error') ? 1 : 0;
}
