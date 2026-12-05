import { existsSync, readFileSync } from 'node:fs';
import type { AgentEvent } from '../agent/types.js';
import { readClaudeProcessState, transcriptPath, type ClaudeProcessState } from './claude-files.js';
import { residentAheadPath, residentPaneTarget, updateResidentRecord, type ResidentRecord, type ResidentTurn } from './registry.js';
import { realClock, type ResidentClock } from './session.js';
import { TranscriptReader, TurnTracker } from './transcript.js';
import type { Tmux } from './tmux.js';

/** How often the transcript and claude's state are read. */
const POLL_MS = 250;
/** Enter again when claude has not taken the prompt after this long; a few times at most. */
const ENTER_RETRY_MS = 3000;
const ENTER_RETRIES = 3;
/** Give up when claude has not taken the prompt after this long. */
const SUBMIT_TIMEOUT_MS = 20_000;
/** Back to waiting for input this long with nothing pending: the turn is over (no turn_duration for local commands). */
const IDLE_SETTLE_MS = 3000;
/** How long to wait for claude's input box to take a paste. */
const PASTE_READY_MS = 5000;
/** After turn_duration, read on this long for the turn's last records (claude may write them after it). */
const END_GRACE_MS = 1000;
/** Ctrl+C clears the input box once; a second one soon after would quit claude. */
const CLEAR_WAIT_MS = 400;

export type TurnOptions = {
  tmux: Tmux;
  dir: string;
  record: ResidentRecord;
  state: ClaudeProcessState;
  prompt: string;
  turn: Omit<ResidentTurn, 'startedAt' | 'endedAt'>;
  model?: string;
  emit: (event: AgentEvent) => void;
  /** Resolves when the turn should stop (Esc is sent then). */
  stopped?: Promise<void>;
  clock?: ResidentClock;
  log?: (line: string) => void;
  readState?: (pid: number) => ClaudeProcessState | null;
  env?: NodeJS.ProcessEnv;
};

export type TurnResult = 'done' | 'error' | 'interrupted' | 'stopped';

function screenTail(screen: string, lines = 15): string {
  return screen.split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(-lines).join('\n');
}

/** Paste settle time: claude collapses a long paste into a placeholder before it takes Enter. */
function pasteSettleMs(text: string): number {
  return Math.min(1500, 150 + Math.floor(text.length / 200));
}

/**
 * One turn on a running claude: types the prompt, follows the transcript until the turn ends and
 * emits what claude did as AgentEvents. On stop it sends Esc and leaves claude running.
 */
export async function runResidentTurn(options: TurnOptions): Promise<TurnResult> {
  const { tmux, dir, record, emit } = options;
  const clock = options.clock ?? realClock;
  const readState = options.readState ?? ((pid: number) => readClaudeProcessState(pid, options.env));
  const target = residentPaneTarget(record);
  const pid = options.state.pid;
  let sessionId = options.state.sessionId;
  const cwd = options.state.cwd;
  let reader = new TranscriptReader(transcriptPath(cwd, sessionId, options.env));
  reader.offset = TranscriptReader.sizeOf(reader.path);
  const tracker = new TurnTracker();
  const aheadPath = residentAheadPath(dir, record.key);
  let aheadOffset = existsSync(aheadPath) ? readFileSync(aheadPath).length : 0;
  let stopRequested = false;
  void options.stopped?.then(() => { stopRequested = true; });

  const startedAt = clock.now();
  updateResidentRecord(dir, record.key, { turn: { ...options.turn, startedAt }, lastUsedAt: startedAt });
  emit({ type: 'system', continuationToken: sessionId, cwd, ...(options.model ? { model: options.model } : {}) });

  const finish = (result: TurnResult): TurnResult => {
    const now = clock.now();
    const latest = updateResidentRecord(dir, record.key, { lastUsedAt: now, sessionId });
    if (latest?.turn) updateResidentRecord(dir, record.key, { turn: { ...latest.turn, endedAt: now, transcriptEnd: { path: reader.path, offset: reader.consumed } } });
    return result;
  };

  // Our Esc of an earlier turn may have left that prompt in the input box.
  if (record.dirty && readState(pid)?.status !== 'busy') {
    await tmux.sendKeys(target, 'C-c');
    await clock.sleep(CLEAR_WAIT_MS);
    updateResidentRecord(dir, record.key, { dirty: false });
  }

  // Without bracketed paste the newlines of the prompt would go in as Enter presses.
  const pasteWaitStart = clock.now();
  // null: tmux too old to tell; claude was ready when the session was.
  while (await tmux.bracketedPaste(target) === false) {
    if (clock.now() - pasteWaitStart > PASTE_READY_MS) {
      const screen = await tmux.capture(target).catch(() => '');
      emit({ type: 'error', message: `claude 现在不在等输入, 没有发出这条消息${screen ? `\n${screenTail(screen)}` : ''}`, code: 'crashed', recoverable: true });
      return finish('error');
    }
    await clock.sleep(POLL_MS);
  }
  // claude busy with something of its own (a /compact, a background task's report): the prompt
  // queues behind it, and that turn's end is not ours.
  if (readState(pid)?.status === 'busy') tracker.expectBehind(options.prompt);
  await tmux.paste(target, options.prompt);
  await clock.sleep(pasteSettleMs(options.prompt));
  await tmux.sendKeys(target, 'Enter');
  let lastEnter = clock.now();
  let enters = 0;
  let idleSince: number | null = null;
  let endedAt: number | null = null;
  let escSent = false;

  while (true) {
    for (const entry of reader.read()) {
      for (const event of tracker.push(entry)) emit(event);
    }
    if (existsSync(aheadPath)) {
      const raw = readFileSync(aheadPath);
      if (raw.length > aheadOffset) {
        for (const line of raw.subarray(aheadOffset).toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const text = (JSON.parse(line) as { text?: unknown }).text;
            if (typeof text === 'string') tracker.expect(text);
          } catch {
            // a line being written
          }
        }
        aheadOffset = raw.length;
      }
    }

    if (tracker.ended && !tracker.outcome) {
      endedAt ??= clock.now();
      if (clock.now() - endedAt >= END_GRACE_MS) tracker.finish();
    }
    if (tracker.outcome) {
      const usage = tracker.usageEvent();
      if (usage) emit(usage);
      if (tracker.outcome.kind === 'done') {
        emit({ type: 'done', continuationToken: sessionId });
        return finish('done');
      }
      if (tracker.outcome.kind === 'error') {
        emit({ type: 'error', message: tracker.outcome.message, code: 'crashed', recoverable: false });
        return finish('error');
      }
      if (stopRequested) return finish('stopped');
      emit({ type: 'error', message: '这一轮在电脑上被中断了 (Esc)', code: 'crashed', recoverable: false });
      return finish('interrupted');
    }

    if (stopRequested && !escSent) {
      escSent = true;
      await tmux.sendKeys(target, 'Escape');
      updateResidentRecord(dir, record.key, { dirty: true });
      return finish('stopped');
    }

    const pane = await tmux.paneInfo(target);
    if (!pane || pane.dead) {
      const screen = await tmux.capture(target, { history: 100 }).catch(() => '');
      emit({ type: 'error', message: `claude exited${screen ? `\n${screenTail(screen)}` : ''}`, code: 'crashed', recoverable: false });
      return finish('error');
    }

    const state = readState(pid);
    if (state && state.sessionId !== sessionId) {
      // /clear or a new session typed in the terminal: follow the new transcript from its start.
      sessionId = state.sessionId;
      reader = new TranscriptReader(transcriptPath(state.cwd, sessionId, options.env));
      emit({ type: 'system', continuationToken: sessionId, cwd: state.cwd });
    }

    const now = clock.now();
    if (!tracker.submitted) {
      if (now - startedAt > SUBMIT_TIMEOUT_MS) {
        const screen = await tmux.capture(target).catch(() => '');
        emit({ type: 'error', message: `claude 没有收下这条消息${screen ? `\n${screenTail(screen)}` : ''}`, code: 'crashed', recoverable: true });
        return finish('error');
      }
      if (now - lastEnter > ENTER_RETRY_MS && enters < ENTER_RETRIES) {
        options.log?.('prompt not taken yet, pressing Enter again');
        await tmux.sendKeys(target, 'Enter');
        lastEnter = now;
        enters += 1;
      }
    } else if (state && state.status !== 'busy' && tracker.pendingCount === 0 && !tracker.toolRunning) {
      idleSince ??= now;
      if (now - idleSince >= IDLE_SETTLE_MS) tracker.finish();
    } else {
      idleSince = null;
    }
    await clock.sleep(POLL_MS);
  }
}
