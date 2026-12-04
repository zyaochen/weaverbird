import { parseSendArgs, writeSendRequest } from '../agent-send/outbox.js';

const USAGE = 'Usage: wb-bot send [文字] [--file <路径>]... (只在 weaverbird 起的任务里可用)';

/**
 * `wb-bot send`: run by the agent inside a weaverbird run. Queues the messages for the bot,
 * which sends them to the conversation the run belongs to. Returns the exit code.
 */
export function runSendCommand(argv: readonly string[], env: NodeJS.ProcessEnv, cwd: string, err: (line: string) => void = console.error): number {
  const dataDir = env['WB_DATA_DIR'];
  const runId = env['WB_RUN_ID'] ?? env['WB_APPROVAL_RUN_ID'];
  if (!dataDir || !runId) {
    err('wb-bot send 只能在 weaverbird 起的任务里用 (缺 WB_DATA_DIR / WB_RUN_ID).');
    return 2;
  }
  let requests;
  try {
    requests = parseSendArgs(argv, cwd);
  } catch (error) {
    err(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  if (requests.length === 0) {
    err(USAGE);
    return 2;
  }
  try {
    for (const request of requests) writeSendRequest(dataDir, runId, request);
  } catch (error) {
    err(`没有发出: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  return 0;
}
