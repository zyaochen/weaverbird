import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ActiveSessionSnapshot, ControlPlaneConfig } from '../feishu/event-handler.js';
import { shortCwd } from '../feishu/card-renderer.js';
import type { ResidentSessionSnapshot } from '../resident/manager.js';

export type ResidentStatusEntry = ResidentSessionSnapshot & { terminalUrl?: string };

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

function readHeartbeat(runDir: string): number | null {
  const path = join(runDir, 'heartbeat');
  if (!existsSync(path)) return null;
  try {
    const ts = parseInt(readFileSync(path, 'utf8').trim(), 10);
    if (!Number.isFinite(ts)) return null;
    return ts * 1000;
  } catch {
    return null;
  }
}

function readStatusFile(runDir: string): string | null {
  const path = join(runDir, 'status');
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf8').trim();
  } catch {
    return null;
  }
}

function formatResidentLine(entry: ResidentStatusEntry): string {
  const icon = entry.status === 'waiting' ? '⚠️' : entry.status === 'running' ? '▶️' : '💤';
  const stateLabel = entry.status === 'waiting'
    ? `等待确认 (${entry.waitingFor ?? 'dialog'})`
    : entry.status === 'running'
      ? '运行中'
      : `空闲 ${formatElapsed(entry.idleMs)}`;
  const parts = [
    `- ${icon} \`${entry.key.slice(0, 8)}\` · ${shortCwd(entry.cwd)} · ${stateLabel}`,
  ];
  if (entry.adopted) parts.push('接管');
  if (entry.terminalUrl) parts.push(`[看终端](${entry.terminalUrl})`);
  return parts.join(' · ');
}

export function renderResidentList(residents: ResidentStatusEntry[]): string {
  if (residents.length === 0) return '当前没有活着的常驻 claude 终端';
  const lines = [
    `🖥️ 常驻 claude 终端 (${residents.length} 个)`,
    '─────────────────────────────────────',
    ...residents.map(formatResidentLine),
    '─────────────────────────────────────',
    '关闭空闲终端: `/resident close <id>` 或 `/resident close idle` (运行中的不会强杀, 接管的只断开)',
  ];
  return lines.join('\n');
}

export function renderStatus(
  sessions: ActiveSessionSnapshot[],
  cp?: ControlPlaneConfig,
  residents: ResidentStatusEntry[] = [],
): string {
  const now = Date.now();
  const ts = new Date(now).toISOString().replace('T', ' ').slice(0, 19);
  const lines: string[] = [];
  lines.push(`📊 Weaverbird Status (single-bot mode, ${ts})`);
  lines.push('─────────────────────────────────────');

  if (sessions.length === 0) {
    lines.push('active runs: 0');
    lines.push('(无 active run)');
  } else {
    lines.push(`active runs: ${sessions.length}`);
    for (const session of sessions) {
      const runShort = session.runId ? session.runId.slice(0, 12) : '(no run)';
      const elapsed = formatElapsed(now - session.startedAt);
      const sessionIdPart = session.sessionShortId ? `#${session.sessionShortId} · ` : '';
      const parts = [
        `- ${session.agentId} · ${sessionIdPart}${runShort} · ${elapsed}`,
      ];
      if (cp && session.runId) {
        const runDir = join(cp.dataDir, 'runs', cp.botId, session.runId);
        const hbMs = readHeartbeat(runDir);
        if (hbMs !== null) {
          const age = Math.floor((now - hbMs) / 1000);
          parts.push(`heartbeat ${age}s 前`);
        }
        const statusValue = readStatusFile(runDir);
        if (statusValue) {
          parts.push(`status=${statusValue}`);
        }
      }
      parts.push(`state=${session.terminalState}/${session.stopState}`);
      lines.push(parts.join(' · '));
    }
  }
  if (residents.length > 0) {
    lines.push('─────────────────────────────────────');
    lines.push(`常驻 claude 终端: ${residents.length}`);
    for (const entry of residents) lines.push(formatResidentLine(entry));
    lines.push('清理空闲: `/resident close <id>` 或 `/resident close idle`');
  }
  lines.push('─────────────────────────────────────');
  lines.push('(single-bot 模式: 仅显示本进程 active runs)');
  return lines.join('\n');
}
