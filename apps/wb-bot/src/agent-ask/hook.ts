import { AskRequestStore, parseAskQuestions, readAskResolution, type AskRequestCreateInput } from './store.js';

export const ASK_TOOL_NAME = 'AskUserQuestion';

/** The hook gives up this long after the deadline even if the bot never resolved the request. */
const HOOK_GRACE_MS = 15_000;

export const ASK_EXPIRED_REASON = 'The user did not answer in Feishu. Do not call AskUserQuestion again in this turn: write the questions in your reply and end the turn, the user can answer later.';
export const ASK_CANCELLED_REASON = 'The question was withdrawn because the run is stopping.';

type HookOutput = { hookSpecificOutput: Record<string, unknown> };

function deny(reason: string): HookOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } };
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Answers an AskUserQuestion call from Feishu: files the question for the bot to post, waits for
 * the user's answer and hands it to Claude Code as the tool's `answers` input. Returns null when
 * the input is not a question list this can show (the tool then runs as it would without the bot).
 */
export function answerAskUserQuestion(
  dataDir: string,
  context: Omit<AskRequestCreateInput, 'questions'>,
  toolInput: unknown,
  options: { sleep?: (ms: number) => void; now?: () => number; skipWait?: boolean } = {},
): HookOutput | null {
  const questions = parseAskQuestions(toolInput);
  if (!questions) return null;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? sleepSync;
  const store = new AskRequestStore(dataDir, now);
  const request = store.create({ ...context, questions });
  if (options.skipWait) return null;
  const giveUpAt = Date.parse(request.deadlineAt) + HOOK_GRACE_MS;
  while (true) {
    const resolution = readAskResolution(dataDir, request.requestId);
    if (resolution?.status === 'answered' && resolution.answers) {
      return {
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: 'allow',
          // Claude Code takes the answers from the tool input; the questions go back unchanged.
          updatedInput: { ...(toolInput as Record<string, unknown>), answers: resolution.answers },
        },
      };
    }
    if (resolution?.status === 'cancelled') return deny(ASK_CANCELLED_REASON);
    if (resolution || now() > giveUpAt) return deny(ASK_EXPIRED_REASON);
    sleep(1000);
  }
}
