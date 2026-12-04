/**
 * WB_CODEX_TRANSPORT=app-server runs codex through `codex app-server` (the codex app-server
 * bridge) instead of `codex exec`: approval requests and request_user_input questions reach
 * Feishu as cards, and /mode and /effort apply to codex. Experimental and opt-in; anything else
 * keeps `codex exec`.
 */
export function codexUsesAppServer(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env['WB_CODEX_TRANSPORT'] ?? '').trim().toLowerCase() === 'app-server';
}
