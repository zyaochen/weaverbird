import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import {
  appendAhead,
  retractAhead,
  updateResidentRecord,
  listResidentRecords,
  readResidentRecord,
  removeResidentRecord,
  residentDir,
  residentKey,
  residentPaneTarget,
  residentRecordPath,
  residentSessionName,
  residentSocket,
  writeResidentRecord,
  type ResidentOwner,
  type ResidentRecord,
} from '../../../../packages/core/src/resident/registry.js';
import { Tmux, tmuxBinary, tmuxRunner, writeTmuxConfig } from '../../../../packages/core/src/resident/tmux.js';
import { findClaudeUnder, readClaudeProcessState, readProcessTable, transcriptPath, type ClaudeProcessState } from '../../../../packages/core/src/resident/claude-files.js';
import { TranscriptReader } from '../../../../packages/core/src/resident/transcript.js';
import { SideTurnCollector, type SideTurn } from '../../../../packages/core/src/resident/side-turns.js';
import { dialogOnScreen, typeIntoClaude } from '../../../../packages/core/src/resident/typing.js';

/**
 * WB_CLAUDE_BACKEND: `resident` (default) keeps each conversation's claude running in tmux and
 * types the messages into it; `print` runs `claude -p` per message as before. Without tmux the
 * bot falls back to `print`.
 */
export function claudeBackendSetting(env: NodeJS.ProcessEnv = process.env): 'resident' | 'print' {
  return (env['WB_CLAUDE_BACKEND'] ?? '').trim().toLowerCase() === 'print' ? 'print' : 'resident';
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/** Most claudes kept running at once (WB_RESIDENT_MAX, default 8). */
export function residentMax(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env['WB_RESIDENT_MAX'], 8);
}

/** Minutes a claude may sit idle before it is stopped (WB_RESIDENT_IDLE_MINUTES, default 120). */
export function residentIdleMinutes(env: NodeJS.ProcessEnv = process.env): number {
  return positiveInt(env['WB_RESIDENT_IDLE_MINUTES'], 120);
}

/** The tmux binary as an absolute path when it can be found on PATH, so runs started by a service find it too. */
export function resolveTmux(env: NodeJS.ProcessEnv = process.env): string | null {
  const bin = tmuxBinary(env);
  const candidates = isAbsolute(bin) ? [bin] : (env['PATH'] ?? '').split(delimiter).filter(Boolean).map((dir) => join(dir, bin));
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['-V'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // not runnable
    }
  }
  return null;
}

export type ResidentPaths = { dir: string; socket: string; tmuxConfig: string; tmuxBin: string };

/** A claude running in one of the user's own tmux panes, that /adopt can take over. */
export type LivePane = { pane: string; where: string; state: ClaudeProcessState };

/** Snapshot of one live resident claude session for /status and /resident. */
export type ResidentSessionSnapshot = {
  key: string;
  name: string;
  cwd: string;
  status: 'running' | 'waiting' | 'idle';
  waitingFor?: string;
  idleMs: number;
  adopted: boolean;
  version?: string;
  sessionId: string | null;
};

export type ResidentCloseResult = {
  closed: string[];
  detached: string[];
  skippedBusy: string[];
  notFound?: boolean;
};

/** The bot side of resident claudes: where they are kept, and what the bot does to them between turns. */
export class ResidentClaudes {
  readonly paths: ResidentPaths;
  private readonly tmux: Tmux;
  /** The user's own tmux server (default socket), where adopted claudes run. */
  private readonly userTmux: Tmux;
  private readonly tmuxBin: string;
  private readonly watches = new Map<string, { path: string; reader: TranscriptReader; collector: SideTurnCollector; afterRun: string | null }>();

  constructor(dataDir: string, botId: string, tmuxBin: string) {
    const dir = residentDir(dataDir, botId);
    const tmuxConfig = writeTmuxConfig(join(dir, 'tmux.conf'));
    const socket = residentSocket(botId);
    this.paths = { dir, socket, tmuxConfig, tmuxBin };
    this.tmux = new Tmux(tmuxRunner({ socket, config: tmuxConfig, bin: tmuxBin }));
    this.userTmux = new Tmux(tmuxRunner({ bin: tmuxBin }));
    this.tmuxBin = tmuxBin;
  }

  /** The server of an adopted pane, as recorded when it was adopted. */
  private adoptedTmux(record: ResidentRecord): Tmux {
    return new Tmux(tmuxRunner({ socketPath: record.adopted!.socket, bin: this.tmuxBin }));
  }

  keyFor(userOpenId: string, threadId: string, botId: string): string {
    return residentKey(botId, userOpenId, threadId);
  }

  record(key: string): ResidentRecord | null {
    return readResidentRecord(residentRecordPath(this.paths.dir, key));
  }

  /** A turn of this conversation's claude is running now. */
  turnRunning(key: string): boolean {
    const turn = this.record(key)?.turn;
    return Boolean(turn && !turn.endedAt);
  }

  /**
   * The dialog the claude of this run sits on in its terminal (`permission prompt`, `dialog open`,
   * `input needed`, …); null when it is on none.
   */
  waitingFor(key: string, runId: string): string | null {
    const record = this.record(key);
    if (!record?.claudePid || !record.turn || record.turn.endedAt || record.turn.runId !== runId) return null;
    const state = readClaudeProcessState(record.claudePid);
    return state?.status === 'waiting' ? state.waitingFor ?? 'dialog open' : null;
  }

  /** The tmux server and pane a record's claude runs in. */
  private paneOf(record: ResidentRecord): { tmux: Tmux; target: string } {
    return { tmux: record.adopted ? this.adoptedTmux(record) : this.tmux, target: residentPaneTarget(record) };
  }

  /** The record's pane is there and its process has not exited. */
  private async alive(record: ResidentRecord): Promise<boolean> {
    if (!record.adopted) return this.tmux.hasSession(record.name);
    const pane = await this.adoptedTmux(record).paneInfo(record.adopted.pane);
    return Boolean(pane && !pane.dead);
  }

  /**
   * Types a message into the running turn's claude, which takes it after its current step. The
   * bridge of that turn is told first, so the card stays open until claude has answered it.
   * Throws without typing when claude is on a dialog (a permission prompt): Enter would answer it.
   */
  async typeAhead(key: string, text: string): Promise<void> {
    const record = this.record(key);
    if (!record || !(await this.alive(record))) throw new Error('claude is not running');
    // A key from a /keys card may sit in the input box, and it cannot be cleared while claude works.
    if (record.dirty) throw new Error("claude's input box may hold a leftover");
    const { tmux, target } = this.paneOf(record);
    const pid = record.claudePid;
    let announced = false;
    // Announced but not submitted: the turn does not wait for it, and the next one clears the input box.
    const takeBack = () => {
      if (!announced) return;
      retractAhead(this.paths.dir, key, text);
      updateResidentRecord(this.paths.dir, key, { dirty: true });
    };
    const outcome = await typeIntoClaude({
      tmux,
      target,
      text,
      readState: () => (pid ? readClaudeProcessState(pid) : null),
      beforePaste: () => {
        appendAhead(this.paths.dir, key, text);
        announced = true;
      },
    }).catch((error: unknown) => {
      takeBack();
      throw error;
    });
    if (outcome.typed) return;
    takeBack();
    if (outcome.reason === 'no-command') throw new Error('claude has no such slash command');
    throw new Error(outcome.reason === 'dialog' ? 'claude is waiting on a dialog' : 'claude is not reading input');
  }

  /**
   * Types a slash command into the conversation's claude when it is running and idle, with no
   * card (/idlecompact). False when there is no such claude, and for an adopted one: the user's
   * own claude is theirs to compact.
   */
  async typeWhenIdle(key: string, text: string): Promise<boolean> {
    const record = this.record(key);
    if (!record || record.adopted || (record.turn && !record.turn.endedAt) || !record.claudePid) return false;
    if (!(await this.alive(record))) return false;
    const { tmux, target } = this.paneOf(record);
    const pid = record.claudePid;
    const state = readClaudeProcessState(pid);
    if (!state || state.status === 'busy') return false;
    return (await typeIntoClaude({ tmux, target, text, readState: () => readClaudeProcessState(pid) })).typed;
  }

  /**
   * Stops claudes idle longer than `idleMs`, and forgets records whose pane is gone. A turn the
   * bot is not running (its bridge died) is marked over. Adopted claudes are never stopped.
   */
  async reap(idleMs: number, activeRunIds: ReadonlySet<string>, now = Date.now()): Promise<string[]> {
    const live = new Set(await this.tmux.listSessions());
    const stopped: string[] = [];
    for (const record of listResidentRecords(this.paths.dir)) {
      if (record.adopted ? !(await this.alive(record)) : !live.has(record.name)) {
        removeResidentRecord(this.paths.dir, record.key);
        continue;
      }
      if (record.turn && !record.turn.endedAt && !activeRunIds.has(record.turn.runId)) {
        record.turn = { ...record.turn, endedAt: now };
        writeResidentRecord(this.paths.dir, record);
      }
      const running = record.turn && !record.turn.endedAt;
      if (record.adopted || running || now - record.lastUsedAt < idleMs) continue;
      await this.tmux.killSession(record.name);
      removeResidentRecord(this.paths.dir, record.key);
      stopped.push(record.name);
    }
    return stopped;
  }

  /** The versions of the claudes the bot started that are running now. An adopted claude may be another install. */
  claudeVersions(): string[] {
    const versions = new Set<string>();
    for (const record of listResidentRecords(this.paths.dir)) {
      if (record.adopted || record.claudePid === null) continue;
      const version = readClaudeProcessState(record.claudePid)?.version;
      if (version) versions.add(version);
    }
    return [...versions];
  }

  /** At startup: stops claudes on the bot's tmux server that no record knows about. */
  async reconcile(): Promise<string[]> {
    const known = new Set(listResidentRecords(this.paths.dir).map((record) => record.name));
    const orphans = (await this.tmux.listSessions()).filter((name) => name.startsWith('wb-') && !known.has(name));
    for (const name of orphans) await this.tmux.killSession(name);
    return orphans;
  }

  /** The conversation's screen as tmux shows it, with colours; null when its claude is not running. */
  async screen(key: string): Promise<{ text: string; width: number; height: number } | null> {
    const record = this.record(key);
    if (!record || !(await this.alive(record))) return null;
    const { tmux, target } = this.paneOf(record);
    try {
      const [text, size] = await Promise.all([tmux.capture(target, { escapes: true, asShown: true }), tmux.paneSize(target)]);
      return { text, width: size?.width ?? 0, height: size?.height ?? 0 };
    } catch {
      return null;
    }
  }

  /** The conversation's screen as plain text; null when its claude is not running. */
  async screenText(key: string): Promise<string | null> {
    const record = this.record(key);
    if (!record || !(await this.alive(record))) return null;
    const { tmux, target } = this.paneOf(record);
    return tmux.capture(target).catch(() => null);
  }

  /**
   * Whether the conversation's claude shows a dialog a key would answer; false when it reads
   * prompts or works, null when it is not running or its version does not say.
   */
  onDialog(key: string): boolean | null {
    const pid = this.record(key)?.claudePid;
    const status = pid ? readClaudeProcessState(pid)?.status : undefined;
    return status === undefined ? null : status === 'waiting';
  }

  /**
   * Sends Claude Code's Send Now chord (Ctrl+X Ctrl+S) to a running resident turn so Claude moves
   * a long-running command to the background and absorbs queued input immediately. Refuses when no
   * turn is running or when a dialog/permission prompt is up.
   */
  async sendNow(key: string): Promise<'sent' | 'not-running' | 'dialog'> {
    const record = this.record(key);
    if (!record || !record.turn || record.turn.endedAt || !(await this.alive(record))) return 'not-running';
    const dialog = this.onDialog(key);
    if (dialog === true) return 'dialog';
    const { tmux, target } = this.paneOf(record);
    if (dialog === null && dialogOnScreen(await tmux.capture(target).catch(() => ''))) return 'dialog';
    await tmux.sendKeys(target, 'C-x', 'C-s');
    return 'sent';
  }

  /**
   * Presses one key in the conversation's claude, as someone at its terminal would: it answers
   * whatever claude shows. With no dialog up the key lands in claude's input box (a digit, a
   * prompt recalled with ↑), which is then cleared before the next prompt goes in. False when
   * that claude is not running.
   */
  async pressKey(key: string, tmuxKey: string): Promise<boolean> {
    const record = this.record(key);
    if (!record || !(await this.alive(record))) return false;
    const { tmux, target } = this.paneOf(record);
    const onDialog = this.onDialog(key) === true;
    await tmux.sendKeys(target, tmuxKey);
    if (!onDialog) updateResidentRecord(this.paths.dir, key, { dirty: true });
    return true;
  }

  /**
   * Stops the conversation's claude now (it restarts with --resume on the next message). An
   * adopted claude is only let go: it runs on in the user's tmux.
   */
  async stop(key: string): Promise<void> {
    if (!this.record(key)?.adopted) await this.tmux.killSession(residentSessionName(key));
    removeResidentRecord(this.paths.dir, key);
  }

  /** Every live resident claude (bot-managed or adopted), most recently used first. */
  async listLive(now = Date.now()): Promise<ResidentSessionSnapshot[]> {
    const live = new Set(await this.tmux.listSessions());
    const records = listResidentRecords(this.paths.dir).sort((a, b) => b.lastUsedAt - a.lastUsedAt);
    const result: ResidentSessionSnapshot[] = [];
    for (const record of records) {
      const ok = record.adopted ? await this.alive(record) : live.has(record.name);
      if (!ok) continue;
      const state = record.claudePid ? readClaudeProcessState(record.claudePid) : null;
      const turnActive = Boolean(record.turn && !record.turn.endedAt);
      let status: ResidentSessionSnapshot['status'] = 'idle';
      let waitingFor: string | undefined;
      if (state?.status === 'waiting') {
        status = 'waiting';
        waitingFor = state.waitingFor ?? 'dialog open';
      } else if (turnActive || state?.status === 'busy') {
        status = 'running';
      }
      result.push({
        key: record.key,
        name: record.name,
        cwd: state?.cwd ?? record.cwd,
        status,
        ...(waitingFor ? { waitingFor } : {}),
        idleMs: Math.max(0, now - record.lastUsedAt),
        adopted: Boolean(record.adopted),
        ...(state?.version ? { version: state.version } : {}),
        sessionId: state?.sessionId ?? record.sessionId,
      });
    }
    return result;
  }

  /**
   * Closes idle bot-managed resident sessions (`target === 'idle'`) or one targeted session by key
   * prefix / session name. Running turns are never killed; adopted sessions are only detached.
   */
  async closeTarget(target: string): Promise<ResidentCloseResult> {
    const live = await this.listLive();
    const closed: string[] = [];
    const detached: string[] = [];
    const skippedBusy: string[] = [];
    const normalized = target.trim();
    if (normalized === 'idle' || normalized === 'all-idle') {
      for (const entry of live) {
        if (entry.adopted) continue;
        if (entry.status !== 'idle') {
          skippedBusy.push(entry.key);
          continue;
        }
        await this.stop(entry.key);
        closed.push(entry.key);
      }
      return { closed, detached, skippedBusy };
    }
    const matches = live.filter((entry) => entry.key === normalized || entry.key.startsWith(normalized) || entry.name === normalized);
    if (matches.length !== 1) return { closed, detached, skippedBusy, notFound: true };
    const chosen = matches[0]!;
    if (chosen.status !== 'idle') {
      skippedBusy.push(chosen.key);
      return { closed, detached, skippedBusy };
    }
    if (chosen.adopted) {
      this.detach(chosen.key);
      detached.push(chosen.key);
    } else {
      await this.stop(chosen.key);
      closed.push(chosen.key);
    }
    return { closed, detached, skippedBusy };
  }

  /** The claudes running in the user's own tmux panes, other than ones already adopted by this bot. */
  async livePanes(): Promise<LivePane[]> {
    const taken = new Set(listResidentRecords(this.paths.dir).flatMap((record) => (record.adopted ? [record.adopted.pane] : [])));
    const panes = (await this.userTmux.listPanes()).filter((pane) => !taken.has(pane.pane));
    if (panes.length === 0) return [];
    const table = readProcessTable();
    return panes.flatMap((pane) => {
      const state = findClaudeUnder(pane.pid, process.env, table);
      return state ? [{ pane: pane.pane, where: pane.where, state }] : [];
    });
  }

  /**
   * Hands the conversation to the claude in a pane of the user's tmux: its own claude, if any,
   * is stopped, and from now on turns type into that pane. Null when the pane has no claude now.
   */
  async adopt(key: string, pane: string, owner: ResidentOwner, replyTo: string, now = Date.now()): Promise<ClaudeProcessState | null> {
    const info = await this.userTmux.paneInfo(pane);
    const state = info && !info.dead ? findClaudeUnder(info.pid) : null;
    const socket = state ? await this.userTmux.socketPath() : null;
    if (!state || !socket) return null;
    await this.stop(key);
    writeResidentRecord(this.paths.dir, {
      key,
      name: `adopted-${key}`,
      cwd: state.cwd,
      launchHash: 'adopted',
      sessionId: state.sessionId,
      claudePid: state.pid,
      createdAt: now,
      lastUsedAt: now,
      turn: null,
      adopted: { pane, socket },
      replyTo,
      owner,
    });
    return state;
  }

  /** Lets go of an adopted claude; false when the conversation has none. */
  detach(key: string): boolean {
    if (!this.record(key)?.adopted) return false;
    removeResidentRecord(this.paths.dir, key);
    return true;
  }

  /**
   * Turns of resident claudes that no run of the bot started (typed in the terminal, or a
   * background task reporting back), each once it is over. Call it every few seconds.
   */
  sideTurns(now = Date.now()): Array<{ record: ResidentRecord; turn: SideTurn }> {
    const found: Array<{ record: ResidentRecord; turn: SideTurn }> = [];
    const keys = new Set<string>();
    for (const record of listResidentRecords(this.paths.dir)) {
      keys.add(record.key);
      const state = record.claudePid ? readClaudeProcessState(record.claudePid) : null;
      if (!state) continue;
      const path = transcriptPath(state.cwd, state.sessionId);
      const turn = record.turn;
      let watch = this.watches.get(record.key);
      if (!watch || watch.path !== path) {
        // Start from where the bot's last completed turn stopped so a fast turn followed
        // immediately by terminal input before the first sideTurns() tick is never skipped.
        const startOffset = turn?.endedAt && turn.transcriptEnd?.path === path
          ? turn.transcriptEnd.offset
          : TranscriptReader.sizeOf(path);
        watch = { path, reader: new TranscriptReader(path, startOffset), collector: new SideTurnCollector(), afterRun: turn?.runId ?? null };
        this.watches.set(record.key, watch);
      }
      if (turn && !turn.endedAt) {
        watch.collector.reset();
        watch.afterRun = null;
        continue;
      }
      if (turn && watch.afterRun !== turn.runId) {
        // A run of the bot just ended: go on from where it stopped reading.
        const end = turn.transcriptEnd?.path === path ? turn.transcriptEnd.offset : TranscriptReader.sizeOf(path);
        watch.reader = new TranscriptReader(path, end);
        watch.collector.reset();
        watch.afterRun = turn.runId;
      }
      for (const entry of watch.reader.read()) watch.collector.push(entry, now);
      for (const turn of watch.collector.take(now)) found.push({ record, turn });
    }
    for (const key of this.watches.keys()) if (!keys.has(key)) this.watches.delete(key);
    return found;
  }
}
