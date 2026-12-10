import { mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { AgentEvent } from '../agent/types.js';
import { transcriptPath } from './claude-files.js';
import { ensureResidentSession, paneTarget, realClock, ResidentStartError, type ResidentClock } from './session.js';
import { Tmux, tmuxRunner, writeTmuxConfig } from './tmux.js';
import { promptOf, sameText, TranscriptReader } from './transcript.js';
import { runResidentTurn } from './turn.js';

/**
 * One turn on a claude of its own, to see whether what the resident backend relies on holds for
 * the claude installed here: it gets to its input box, writes a state file, takes a pasted
 * prompt, and writes the transcript records a turn is followed by. Nothing of it is kept: the
 * tmux server, the claude and the turn's transcript are gone when it returns.
 */

export const PROBE_PROMPT = 'Reply with the single word pong.';

const KEY = 'doctor';
const NAME = 'wb-doctor';

export type ProbeOptions = {
  /** A tmux server name of the probe's own. */
  socket: string;
  tmuxBin?: string;
  /** Where the probe keeps its files; removed by the caller. */
  dir: string;
  /** The directory claude runs in; created when missing. */
  cwd: string;
  /** claude and its flags, as the bot starts it. */
  command: readonly string[];
  /** Env claude starts with. */
  env: Record<string, string>;
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  clock?: ResidentClock;
  log?: (line: string) => void;
};

export type ProbeStart =
  | {
    ok: true;
    ms: number;
    /** `status` of claude's state file; absent on versions that do not write it. */
    status?: string;
    /** What tmux says of bracketed paste; null when it cannot tell (before tmux 3.7). */
    bracketedPaste: boolean | null;
    /** The version claude's state file names; absent on versions that do not write it. */
    version?: string;
  }
  | { ok: false; message: string; screen: string };

export type ProbeTurn = {
  result: 'done' | 'error' | 'interrupted' | 'timeout';
  ms: number;
  reply: string;
  error?: string;
  /** What the transcript held for the turn. */
  records: { prompt: boolean; assistant: boolean; turnDuration: boolean };
  /** The turn reported how much context it read. */
  contextTokens?: number;
};

export type ResidentProbe = { start: ProbeStart; turn?: ProbeTurn };

/** How long claude gets to exit once its pane is gone; it writes to its transcript on the way out. */
const EXIT_WAIT_MS = 3000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function probeResidentClaude(options: ProbeOptions): Promise<ResidentProbe> {
  const clock = options.clock ?? realClock;
  const runner = tmuxRunner({
    socket: options.socket,
    config: writeTmuxConfig(join(options.dir, 'tmux.conf')),
    ...(options.tmuxBin ? { bin: options.tmuxBin } : {}),
  });
  const tmux = new Tmux(runner);
  mkdirSync(options.cwd, { recursive: true });
  let transcript: string | null = null;
  let claudePid: number | null = null;
  try {
    const startedAt = clock.now();
    let session: Awaited<ReturnType<typeof ensureResidentSession>>;
    try {
      session = await ensureResidentSession({
        tmux,
        dir: options.dir,
        key: KEY,
        name: NAME,
        cwd: options.cwd,
        command: options.command,
        env: options.env,
        clock,
        ...(options.startupTimeoutMs ? { startupTimeoutMs: options.startupTimeoutMs } : {}),
        ...(options.log ? { log: options.log } : {}),
      });
    } catch (error) {
      return {
        start: {
          ok: false,
          message: error instanceof Error ? error.message : String(error),
          screen: error instanceof ResidentStartError ? error.screen : '',
        },
      };
    }
    const { record, state } = session;
    const start: ProbeStart = {
      ok: true,
      ms: clock.now() - startedAt,
      ...(state.status ? { status: state.status } : {}),
      ...(state.version ? { version: state.version } : {}),
      bracketedPaste: await tmux.bracketedPaste(paneTarget(NAME)),
    };
    transcript = transcriptPath(state.cwd, state.sessionId);
    claudePid = state.pid;
    const reader = new TranscriptReader(transcript, TranscriptReader.sizeOf(transcript));

    const events: AgentEvent[] = [];
    let timedOut = false;
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => { stop = resolve; });
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, options.turnTimeoutMs ?? 90_000);
    const turnStartedAt = clock.now();
    let result: Awaited<ReturnType<typeof runResidentTurn>>;
    try {
      result = await runResidentTurn({
        tmux,
        dir: options.dir,
        record,
        state,
        prompt: PROBE_PROMPT,
        turn: { runId: KEY, replyMessageId: KEY, sourceMessageId: KEY },
        emit: (event) => events.push(event),
        stopped,
        clock,
        ...(options.log ? { log: options.log } : {}),
      });
    } finally {
      clearTimeout(timer);
    }

    const records = { prompt: false, assistant: false, turnDuration: false };
    for (const entry of reader.read()) {
      const prompt = promptOf(entry);
      if (prompt !== null && sameText(prompt, PROBE_PROMPT)) records.prompt = true;
      if (entry['type'] === 'assistant' && entry['isApiErrorMessage'] !== true) records.assistant = true;
      if (entry['type'] === 'system' && entry['subtype'] === 'turn_duration') records.turnDuration = true;
    }
    let reply = '';
    let error: string | undefined;
    let contextTokens: number | undefined;
    for (const event of events) {
      if (event.type === 'text') reply += event.delta;
      else if (event.type === 'error') error = event.message;
      else if (event.type === 'usage' && event.contextTokens) contextTokens = event.contextTokens;
    }
    return {
      start,
      turn: {
        result: timedOut || result === 'stopped' ? 'timeout' : result,
        ms: clock.now() - turnStartedAt,
        reply: reply.trim(),
        ...(error ? { error } : {}),
        records,
        ...(contextTokens ? { contextTokens } : {}),
      },
    };
  } finally {
    // tmux leaves the socket file behind.
    const socketFile = await tmux.socketPath() ?? join(process.env['TMUX_TMPDIR'] || '/tmp', `tmux-${process.getuid?.() ?? 0}`, options.socket);
    await runner(['kill-server']);
    if (socketFile) rmSync(socketFile, { force: true });
    if (transcript && claudePid !== null) {
      const deadline = clock.now() + EXIT_WAIT_MS;
      while (alive(claudePid) && clock.now() < deadline) await clock.sleep(100);
      // The probe's own turn; it would otherwise show up among the sessions to resume.
      rmSync(transcript, { force: true });
      try {
        rmdirSync(dirname(transcript));
      } catch {
        // claude keeps other files of the project there
      }
    }
  }
}
