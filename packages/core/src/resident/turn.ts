import { existsSync, readFileSync, watch, type FSWatcher } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { AgentEvent } from '../agent/types.js';
import { readClaudeProcessState, transcriptPath, type ClaudeProcessState } from './claude-files.js';
import { residentAheadPath, residentPaneTarget, updateResidentRecord, type ResidentRecord, type ResidentTurn } from './registry.js';
import { realClock, type ResidentClock } from './session.js';
import { apiErrorCode, TranscriptReader, TurnTracker } from './transcript.js';
import type { Tmux } from './tmux.js';
import { bareSlashCommand, inputBlocked, typeIntoClaude, waitingOnDialog, type InputBlock } from './typing.js';

/** How often the transcript and claude's state are read. */
const POLL_MS = 250;
/** Enter again when claude has not taken the prompt after this long; a few times at most. */
const ENTER_RETRY_MS = 3000;
const ENTER_RETRIES = 3;
/** Give up when claude has not taken the prompt after this long. */
const SUBMIT_TIMEOUT_MS = 20_000;
/** Back to waiting for input this long with nothing pending: the turn is over (no turn_duration for local commands). */
const IDLE_SETTLE_MS = 3000;
/** How long to wait for claude to read prompts (its input box up, no dialog on it). */
const PASTE_READY_MS = 5000;
/** A prompt typed ahead that an idle claude has not taken: Enter again after this long, a few times, then stop waiting for it. */
const AHEAD_ENTER_MS = 3000;
const AHEAD_ENTERS = 2;
const AHEAD_GIVE_UP_MS = 12_000;
/** A panel our slash command opened is closed again after it has been up this long. */
const OWN_DIALOG_MS = 1500;
/** After turn_duration, read on this long for the turn's last records (claude may write them after it). */
const END_GRACE_MS = 1000;
/** How far back on the screen an "Unknown command" answer of claude is counted. */
const UNKNOWN_HISTORY = 200;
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

/** What claude prints, in its terminal only, for a slash command it does not have. */
function unknownCommandLines(screen: string): string[] {
  return screen.split('\n').map((line) => line.replace(/^[^A-Za-z]*/, '').trimEnd()).filter((line) => line.startsWith('Unknown command: /'));
}

function screenTail(screen: string, lines = 15): string {
  return screen.split('\n').map((line) => line.trimEnd()).filter(Boolean).slice(-lines).join('\n');
}

/**
 * Wakes the resident turn loop as soon as Claude appends to its transcript JSONL instead of waiting
 * for the full POLL_MS interval. Falls back silently to plain timer polling whenever fs.watch is
 * unavailable (missing directory, platform error, or virtual test clock).
 */
export class TranscriptWakeup {
  private watcher: FSWatcher | null = null;
  private watchMode: 'none' | 'dir' | 'file' = 'none';
  private targetPath = '';
  private targetFile = '';
  private pending = false;
  private notify: (() => void) | null = null;
  private closed = false;

  constructor(path: string, private readonly enabled = true) {
    if (enabled) this.retarget(path);
  }

  retarget(path: string): void {
    if (!this.enabled || this.closed) return;
    const fileExists = existsSync(path);
    const desiredMode: 'dir' | 'file' = fileExists ? 'file' : 'dir';
    if (this.watcher && this.targetPath === path && this.watchMode === desiredMode) return;
    this.detach();
    this.targetPath = path;
    this.targetFile = basename(path);
    const watchTarget = fileExists ? path : dirname(path);
    if (!existsSync(watchTarget)) return;
    try {
      const watcher = watch(watchTarget, (_eventType, filename) => {
        if (desiredMode === 'dir' && filename && String(filename) !== this.targetFile) return;
        this.signal();
        // Once the file appears under the watched directory, switch to watching the file directly
        // so macOS kqueue delivers append/write events on it.
        if (desiredMode === 'dir' && existsSync(this.targetPath)) this.retarget(this.targetPath);
      });
      watcher.on('error', () => {
        this.detach();
      });
      watcher.unref?.();
      this.watcher = watcher;
      this.watchMode = desiredMode;
    } catch {
      this.detach();
    }
  }

  private signal(): void {
    if (this.notify) {
      const wake = this.notify;
      this.notify = null;
      this.pending = false;
      wake();
      return;
    }
    this.pending = true;
  }

  private detach(): void {
    if (!this.watcher) return;
    try {
      this.watcher.close();
    } catch {
      // already closed
    }
    this.watcher = null;
    this.watchMode = 'none';
  }

  async wait(ms: number, sleep: (duration: number) => Promise<void>): Promise<void> {
    if (!this.enabled || this.closed) {
      await sleep(ms);
      return;
    }
    // Upgrade from directory watch (or no watch) to direct file watch once the file appears.
    if (this.targetPath && (this.watchMode !== 'file' && existsSync(this.targetPath))) {
      this.retarget(this.targetPath);
    } else if (!this.watcher && this.targetPath && existsSync(dirname(this.targetPath))) {
      this.retarget(this.targetPath);
    }
    if (this.pending) {
      this.pending = false;
      // Yield once so rapid back-to-back fs events cannot spin the event loop.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return;
    }
    if (!this.watcher) {
      await sleep(ms);
      return;
    }
    await new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        if (this.notify === done) this.notify = null;
        clearTimeout(timer);
        resolve();
      };
      this.notify = done;
      const timer = setTimeout(done, ms);
      timer.unref?.();
    });
  }

  close(): void {
    this.closed = true;
    this.detach();
    if (this.notify) {
      const wake = this.notify;
      this.notify = null;
      wake();
    }
  }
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
  let nextTurnAt: number | null = null;

  const startedAt = clock.now();
  updateResidentRecord(dir, record.key, { turn: { ...options.turn, startedAt }, lastUsedAt: startedAt });
  emit({ type: 'system', continuationToken: sessionId, cwd, ...(options.model ? { model: options.model } : {}) });
  // Only enable fs.watch on the real clock so fake-clock unit tests stay deterministic.
  const wakeup = new TranscriptWakeup(reader.path, !options.clock);

  const finish = (result: TurnResult): TurnResult => {
    wakeup.close();
    const now = clock.now();
    const latest = updateResidentRecord(dir, record.key, { lastUsedAt: now, sessionId });
    const offset = nextTurnAt ?? reader.consumed;
    if (latest?.turn) updateResidentRecord(dir, record.key, { turn: { ...latest.turn, endedAt: now, transcriptEnd: { path: reader.path, offset } } });
    return result;
  };
  const refuse = async (reason: InputBlock): Promise<TurnResult> => {
    const screen = await tmux.capture(target).catch(() => '');
    const what = reason === 'dialog'
      ? 'claude 正在等一个确认 (权限或选择框), 没有发出这条消息; 先在卡片或终端里答复它, 再重发'
      : 'claude 现在不在等输入, 没有发出这条消息';
    emit({ type: 'error', message: `${what}${screen ? `\n${screenTail(screen)}` : ''}`, code: 'crashed', recoverable: true });
    return finish('error');
  };

  // Enter on a dialog answers it, and without bracketed paste the newlines of the prompt would
  // go in as Enter presses: wait until claude reads prompts.
  const readyStart = clock.now();
  for (let blocked = await inputBlocked(tmux, target, readState(pid)); blocked; blocked = await inputBlocked(tmux, target, readState(pid))) {
    if (stopRequested) return finish('stopped');
    if (clock.now() - readyStart > PASTE_READY_MS) return refuse(blocked);
    await clock.sleep(POLL_MS);
  }
  if (stopRequested) return finish('stopped');

  // Our Esc of an earlier turn may have left that prompt in the input box.
  if (record.dirty && readState(pid)?.status !== 'busy') {
    await tmux.sendKeys(target, 'C-c');
    await clock.sleep(CLEAR_WAIT_MS);
    updateResidentRecord(dir, record.key, { dirty: false });
  }

  // claude busy with something of its own (a /compact, a background task's report): the prompt
  // queues behind it, and that turn's end is not ours.
  if (readState(pid)?.status === 'busy') tracker.expectBehind(options.prompt);
  const slash = options.prompt.trimStart().startsWith('/');
  const unknownBefore = slash ? unknownCommandLines(await tmux.capture(target, { history: UNKNOWN_HISTORY }).catch(() => '')).length : 0;
  const typed = await typeIntoClaude({ tmux, target, text: options.prompt, readState: () => readState(pid), sleep: (ms) => clock.sleep(ms) });
  if (!typed.typed) {
    if (typed.pasted) updateResidentRecord(dir, record.key, { dirty: true });
    if (typed.reason !== 'no-command') return refuse(typed.reason);
    const command = bareSlashCommand(options.prompt) ?? options.prompt.trim();
    const instead = typed.offered[0]
      ? `: 在终端里回车的话, claude 会改成执行它列在最前面的 ${typed.offered[0]}。它列出的相近命令: ${typed.offered.slice(0, 5).join(' ')}`
      : '';
    emit({ type: 'error', message: `claude 没有 ${command} 这条命令, 没有发出${instead}`, code: 'crashed', recoverable: false });
    return finish('error');
  }
  let lastEnter = clock.now();
  let enters = 0;
  let aheadEnters = 0;
  let idleSince: number | null = null;
  let endedAt: number | null = null;
  let dialogSince: number | null = null;
  let escSent = false;

  try {
  while (true) {
    // Before the transcript: a prompt typed ahead is announced before it is typed, so its record
    // never comes first.
    if (existsSync(aheadPath)) {
      const raw = readFileSync(aheadPath);
      if (raw.length > aheadOffset) {
        for (const line of raw.subarray(aheadOffset).toString('utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line) as { text?: unknown; drop?: unknown };
            if (typeof entry.text === 'string') tracker.expect(entry.text);
            else if (typeof entry.drop === 'string') tracker.unexpect(entry.drop);
          } catch {
            // a line being written
          }
        }
        aheadOffset = raw.length;
      }
    }
    for (const { record: entry, offset } of reader.readEntries()) {
      for (const event of tracker.push(entry)) emit(event);
      // The prompt of the next turn: whoever follows the transcript after us starts at it.
      if (tracker.handedOver) nextTurnAt ??= offset;
    }

    if (!tracker.ended) endedAt = null;
    if (tracker.ended && !tracker.outcome) {
      endedAt ??= clock.now();
      if (clock.now() - endedAt >= END_GRACE_MS) tracker.finish();
    }
    if (tracker.outcome) {
      const usage = tracker.usageEvent(options.model);
      if (usage) emit(usage);
      if (tracker.outcome.kind === 'done') {
        emit({ type: 'done', continuationToken: sessionId });
        return finish('done');
      }
      if (tracker.outcome.kind === 'error') {
        const code = apiErrorCode(tracker.outcome.message);
        // Quota comes back and a login can be redone; the same prompt then goes through.
        emit({ type: 'error', message: tracker.outcome.message, code, recoverable: code === 'rate_limit' || code === 'auth' });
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
      wakeup.retarget(reader.path);
      emit({ type: 'system', continuationToken: sessionId, cwd: state.cwd });
    }

    const now = clock.now();
    if (!tracker.submitted) {
      const dialog = waitingOnDialog(state);
      dialogSince = dialog ? dialogSince ?? now : null;
      if (dialogSince !== null && now - dialogSince >= OWN_DIALOG_MS && slash && state?.waitingFor === 'dialog open') {
        // A slash command that opens a panel or a picker: it cannot be used from here.
        const screen = await tmux.capture(target).catch(() => '');
        await tmux.sendKeys(target, 'Escape');
        emit({ type: 'text', delta: `这条命令在终端里打开了一个面板或选择框, 这里操作不了, 已经关掉。当时的画面:\n\`\`\`\n${screenTail(screen, 30)}\n\`\`\`` });
        emit({ type: 'done', continuationToken: sessionId });
        return finish('done');
      }
      if (slash) {
        // With arguments claude completes nothing and answers on its screen, with no record of it.
        const unknown = unknownCommandLines(await tmux.capture(target, { history: UNKNOWN_HISTORY }).catch(() => ''));
        if (unknown.length > unknownBefore) {
          emit({ type: 'error', message: `claude 没有这条命令, 它在终端里的答复: ${unknown.at(-1)}`, code: 'crashed', recoverable: false });
          return finish('error');
        }
      }
      if (now - startedAt > SUBMIT_TIMEOUT_MS) {
        const screen = await tmux.capture(target).catch(() => '');
        emit({ type: 'error', message: `claude 没有收下这条消息${screen ? `\n${screenTail(screen)}` : ''}`, code: 'crashed', recoverable: true });
        return finish('error');
      }
      // Not on a dialog: Enter would answer it.
      if (now - lastEnter > ENTER_RETRY_MS && enters < ENTER_RETRIES && !dialog) {
        options.log?.('prompt not taken yet, pressing Enter again');
        await tmux.sendKeys(target, 'Enter');
        lastEnter = now;
        enters += 1;
      }
    } else if (state && state.status !== 'busy' && !waitingOnDialog(state) && !tracker.toolRunning) {
      idleSince ??= now;
      const idleFor = now - idleSince;
      if (tracker.pendingCount === 0) {
        if (idleFor >= IDLE_SETTLE_MS) tracker.finish();
      } else if (idleFor >= AHEAD_GIVE_UP_MS) {
        // claude sits idle with a prompt typed ahead it never took: do not wait for it forever.
        const dropped = tracker.dropPending();
        options.log?.(`${dropped} prompt(s) typed ahead were not taken; ending the turn`);
        updateResidentRecord(dir, record.key, { dirty: true });
        emit({ type: 'text', delta: `\n\n(中途发来的 ${dropped} 条消息没有等到 claude 的答复; 上面没有答到的话, 请重发)` });
        tracker.finish();
      } else if (aheadEnters < AHEAD_ENTERS && idleFor >= AHEAD_ENTER_MS * (aheadEnters + 1)) {
        options.log?.('prompt typed ahead not taken yet, pressing Enter again');
        await tmux.sendKeys(target, 'Enter');
        aheadEnters += 1;
      }
    } else {
      idleSince = null;
    }
    await wakeup.wait(POLL_MS, (ms) => clock.sleep(ms));
  }
  } finally {
    wakeup.close();
  }
}
