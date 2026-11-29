import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as Lark from '@larksuiteoapi/node-sdk';
import Database from 'better-sqlite3';
import { resolveDataDir } from '../../../../packages/core/src/paths.js';
import { commandExists, splitCommand } from '../agent-registry.js';
import { loadBotEnvFromFile, type BotConfig } from '../config/bot-env.js';
import { botEnvPath } from '../config/config-paths.js';
import { createLarkBotIdentityFetcher, type BotIdentity } from '../feishu/bot-identity.js';
import { CWD_DENYLIST, validateCwd } from '../security/cwd-guard.js';
import { FEISHU_SETUP_CHECKLIST } from './setup-checklist.js';

export type CheckStatus = 'ok' | 'warn' | 'error';
export interface CheckResult { name: string; status: CheckStatus; detail: string }

export interface DoctorDeps {
  nodeVersion: string;
  configDir: string;
  dataDir: string;
  commandExists: (command: string) => boolean;
  fetchBotIdentity: (appId: string, appSecret: string) => Promise<BotIdentity>;
  openSqlite: () => void;
}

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
    return { name: '数据目录', status: 'error', detail: `${dataDir}: ${errorMessage(error)}` };
  }
}

function checkAgents(config: BotConfig, exists: (command: string) => boolean): CheckResult[] {
  const results = config.agentAllowed.filter((agent) => AGENT_COMMANDS[agent]).map((agent): CheckResult => {
    const command = AGENT_COMMANDS[agent]!(config);
    const ok = exists(splitCommand(command).head);
    return { name: `agent ${agent}`, status: ok ? 'ok' : 'warn', detail: ok ? `\`${command}\` 可用` : `\`${command}\` 不在 PATH 上` };
  });
  if (results.length > 0 && results.every((result) => result.status !== 'ok')) {
    results.push({ name: 'agent', status: 'error', detail: '没有一个可用的 agent 命令, bot 收到消息只会回错误卡' });
  }
  return results;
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
    results.push({ name: '配置文件', status: 'error', detail: `${errorMessage(error)} (可以用 wb-bot init --bot ${botId} 生成)` });
  }

  if (config) {
    try {
      const identity = await deps.fetchBotIdentity(config.larkAppId, config.larkAppSecret);
      results.push({ name: '飞书凭证', status: 'ok', detail: `应用「${identity.appName ?? '?'}」, bot open_id ${identity.openId}` });
    } catch (error) {
      results.push({ name: '飞书凭证', status: 'error', detail: `取 bot 信息失败: ${errorMessage(error)} (检查 App ID / Secret, 以及是否开启了机器人能力)` });
    }
    results.push(...checkAgents(config, deps.commandExists));
    if (config.defaultCwd) {
      const cwd = validateCwd(config.defaultCwd, [config.defaultCwd], CWD_DENYLIST);
      results.push(cwd.ok
        ? { name: '默认工作目录', status: 'ok', detail: cwd.path }
        : { name: '默认工作目录', status: 'error', detail: `${config.defaultCwd}: ${cwd.reason}` });
    } else {
      results.push({ name: '默认工作目录', status: 'warn', detail: '未设置 WB_DEFAULT_CWD, 会退回 bot 启动目录' });
    }
  }

  results.push(checkDataDir(deps.dataDir, deps.openSqlite));
  return results;
}

const ICON: Record<CheckStatus, string> = { ok: '✅', warn: '⚠️', error: '❌' };

export function renderDoctorReport(results: readonly CheckResult[]): string {
  return results.map((result) => `${ICON[result.status]} ${result.name}: ${result.detail}`).join('\n');
}

export async function runDoctorCommand(botId: string, configDir: string): Promise<number> {
  const results = await runDoctorChecks(botId, {
    nodeVersion: process.version,
    configDir,
    dataDir: resolveDataDir(),
    commandExists,
    fetchBotIdentity: (appId, appSecret) => withTimeout(createLarkBotIdentityFetcher(new Lark.Client({ appId, appSecret, loggerLevel: Lark.LoggerLevel.error })).fetch(), IDENTITY_TIMEOUT_MS),
    openSqlite: () => new Database(':memory:').close(),
  });
  console.log(renderDoctorReport(results));
  console.log(`\n${FEISHU_SETUP_CHECKLIST}`);
  return results.some((result) => result.status === 'error') ? 1 : 0;
}
