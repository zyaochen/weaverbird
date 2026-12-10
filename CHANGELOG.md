## 0.3.0 (unreleased)
- `claude` keeps running in tmux, one per conversation, instead of one `claude -p` per message. Each message is typed into it and the reply read from its session file, so the context and its background tasks stay in one process. A message sent while a run is going is typed into the running `claude` instead of queued, and its reply goes on the same card; a background task reporting back, or a turn typed in that terminal, is posted to the conversation. `/stop` sends Esc and leaves `claude` running; `/idlecompact` types `/compact`. At most `WB_RESIDENT_MAX` (8) stay open and one idle for `WB_RESIDENT_IDLE_MINUTES` (120) is closed; the next message resumes its session. Each bot has its own tmux server (`tmux -L wb-<bot id>`). `WB_CLAUDE_BACKEND=print` goes back to `claude -p`, as does a machine without tmux (`doctor` says so). Cloud-doc comments and `/btw` still run `claude -p`. Relies on the transcript format of Claude Code (checked against 2.1.162), which is not documented. Tested with tmux 3.4 and 3.8; before 3.7 tmux cannot report bracketed paste, so readiness falls back to claude being idle for 2 seconds. Nothing is typed while `claude` is on a permission prompt or a picker, where Enter would pick the first option: a new message is refused with a note, one sent mid-run waits for the turn to end, and a panel opened by a passed-through command (`//model`) is closed with Esc and shown on the card.
- Permission cards: `/mode ask` and `/mode edits` (offered only when `claude` runs in tmux) keep `claude`'s own permission prompts, and each becomes a card under the run card, with the tool and command, or the plan when `claude` asks to start on one. Approve runs the step, deny or a 15-minute timeout skips it and the run goes on; answering the prompt in the terminal closes the card. In plan mode the prompt is refused without asking. Behaviour change: a bot configured with `WB_CLAUDE_CONSENT_LEVEL=normal` or `relaxed` now asks on these cards; before, those levels did not stop to ask.
- An approved approval-gate card now lets the tool run without `claude` asking again in its own prompt.
- Web terminal: while a resident `claude` runs, the owner's run card has a 看终端 button to a read-only page of its terminal screen. Served on `127.0.0.1:7690` by default (`WB_TERMINAL_HOST`, `WB_TERMINAL_PORT`, `WB_TERMINAL_URL`; `WB_TERMINAL=0` turns it off); each link is an HMAC over the conversation and a 12-hour expiry.
- `/adopt` also lists the `claude`s running in your own tmux and takes one over: messages from the chat are typed into that pane and turns typed on the computer are posted to the conversation. `/detach` lets go; the bot never stops an adopted `claude`. `wb-bot hooks install|uninstall|status` adds to (after a backup) or removes from `~/.claude/settings.json` the hooks that give an adopted `claude` permission and question cards; they do nothing for a `claude` that is not adopted.
- `/keys` (owners only, resident `claude`): replies with the bottom of `claude`'s terminal screen and buttons for the digits 1–5, the arrows, Enter, Esc, Tab and Space. A press is one key in the pane of that conversation's `claude` (an adopted one included), and the card then shows the screen after it. It answers pickers and panels that have no card; it answers a permission prompt as well, so only the owner who sent `/keys` can press. Ctrl+C is not offered. The cards are forgotten when the bot restarts.
- Fix: a `/keys` press while `claude` showed no dialog stayed in its input box and went out in front of the next message (`1`, then `/adop`, reached `claude` as the prompt `1/adop`). The input box is now cleared before the next message goes in, a message that comes mid-run after such a press is queued instead of typed, and the keypad card says when no dialog is up.
- Fix: a slash command sent alone to a resident `claude` is submitted only when `claude` lists it first above its input box, under its name or the alias that was typed. On Enter `claude` runs the first command of that list whatever was typed, so `/clea` ran `/clear` and `/adop` ran `/reload-plugins`. A command that is not first is deleted from the input box again, and the card names the one `claude` would have run. The list is read off the screen (as claude 2.1.162 draws it); when none can be read, the command goes out as typed. An unknown command with arguments, for which `claude` shows no list, fails with the `Unknown command` line from its screen instead of after 20 seconds.
- A command `claude` runs itself (`/reload-plugins`) answers with what it printed; before, the run card came back empty.
- A `/` command one edit away from a bot command (`/adop`) that goes to `claude` puts a line on the run card naming the bot command; on other agents the unknown-command reply names it.
- Run cards say when a resident `claude` waits in its terminal on something no card answers (a picker, a panel, a prompt of a session without hooks): a 「⏸ claude 在终端里等一个答复」 line once the wait has been up for two sweeps (5 to 10 seconds), and one reminder in the thread. Such a run is no longer reported as quiet.
- Run cards of resident turns show how full the context is: the tokens the last request read, cache included, and their share of the window when the window is known (a model named with `/model`, `--model` or `ANTHROPIC_MODEL`, or a context already past 200k). Subscription quota is not shown.
- Error cards name three API failures of `claude` and say what to do: out of quota or credit (「⏳ 额度用完了」), not logged in, and a context that no longer fits.
- A resident `claude` that stops at its login page or a first-run page (theme, security notes, API-key confirmation) fails the run within seconds with the page's name, the screen and what to do, instead of waiting out the 60-second start. The bot does not answer these pages.
- `wb-bot doctor --resident`: starts a `claude` on a tmux server of its own, runs one turn (「Reply with the single word pong.」) and reports the start and turn times and the reply, or where it stopped: a setup page with its screen, a turn that did not end, a reply that could not be read. It warns when `claude` writes no state or no end-of-turn record. The `claude`, the tmux server and the turn's session file are removed afterwards. It uses `WB_CLAUDE_COMMAND` as written and the calling shell's environment, without the bot's hooks, and spends one short turn.
- The bot runs that check by itself when a `claude` it started reports a version it has not checked (the `version` of claude's state file; looked at once a minute). The check runs in the service's environment on a tmux server of its own (`wbcheck-<bot>`). A pass is logged. A failure or a warning goes to the owners (`WB_OWNER_OPEN_IDS`, or the only person on `WB_ALLOWED_OPEN_IDS`) once, in a direct message with the row's detail and notes; a failed version is checked again every 6 hours and a later pass is reported once. The result is kept in `<data dir>/service/<bot>/resident-check.json` and shown by `wb-bot doctor` without `--resident`. `WB_RESIDENT_SELFCHECK=0` turns it off. A `claude` taken over with `/adopt` does not set it off.
- Resident typing: line ends in a pasted message go in as line feeds, so a multi-line message stays one prompt when tmux (before 3.7) cannot tell whether `claude` asked for bracketed paste; and a message ending in a backslash is submitted (Enter right after a backslash is a line break to `claude`, so a space goes after it).
- `wb-bot upgrade`: looks up the latest version on npmjs.org (always the official registry; mirrors lag), and if it is newer runs `npm i -g @zyaochen/weaverbird@<version>` and then restarts the installed wb-bot services once their running tasks are over, as `wb-bot service restart` does. `--check` only reports, `--yes` skips the y/N question (required when not on a terminal), `--version <v>` installs that version, `--bot <id>` restarts only that bot. A copy not installed with `npm i -g` (a git checkout) is not touched; the command says how to update it instead.
- `/upgrade` (owners only): current and latest version; `/upgrade now` installs the latest and asks the bot to restart once its tasks are over (new messages queue meanwhile). A bot not run by launchd, systemd or `wb-bot-multi` is not restarted; the reply says to restart it.
- New-version notice: two minutes after start and then once a day the bot looks up the latest version; when it is newer, the owners (`WB_OWNER_OPEN_IDS`, or the only person on `WB_ALLOWED_OPEN_IDS`) get one direct message per version, kept in the data dir across restarts. `/status` and `wb-bot doctor` also show it. `WB_UPDATE_CHECK=0` turns it off; a failed lookup is only logged at debug level.
- Question cards: when `claude` calls its AskUserQuestion tool, the question is posted under the run card (option buttons, or a form with dropdowns and an "other" box) and the answer goes back to `claude` in the same run. Before, the tool failed in print mode and the run ended without the answer. A plain reply in the thread also answers; only the person who started the run can answer; unanswered questions expire after 30 minutes and are voided when the run ends.
- `/adopt`: lists the recent Claude Code sessions started in a terminal in the conversation's working directory (not `claude -p` or Agent SDK runs), or in every directory with `/adopt all` or when the working directory has none, and continues one in the conversation, switching the conversation to the session's directory; `/adopt <id prefix>` does it in one step. The card shows `claude --resume <id>` to go back to the conversation's session on the computer.
- The queued-message notice has a 「停下当前, 先处理这条」 button: it stops the current run and keeps the queue, so the queued message runs next. 「全部停止」 keeps the old behaviour of dropping the queue too.
- Fix (since 0.2.1): conversations whose session was started before 0.2.1 failed in seconds with `No conversation found with session ID`, because those sessions were kept in the bot's old claude config dir. They are now copied to your `~/.claude` when resumed. A session claude still cannot find is dropped from the conversation, the card says so, and Retry starts a new session.
- `wb-bot service restart`: waits until the running tasks are over, then restarts the service and follows it until the new process is up. Meanwhile new messages are queued and handled after the restart. Waits up to 30 minutes (`--timeout <minutes>`); if tasks are still running then, it does not restart and the queued messages run. Ctrl-C calls it off. `--now` restarts right away, stopping the running tasks. Bots before 0.3.0 do not understand the request; the command says so after 15 seconds and points to `--now`.
- Runs of different conversations no longer change one repo at the same time. A message that would run where another conversation's run is going (the same git repo, or the same directory outside git) is queued, with a notice saying so and a 「不等了, 直接跑」 button to skip the wait, and starts when that run ends. Plan-mode conversations neither wait nor block, and agents running side by side in one conversation do not wait for each other. `WB_CWD_LOCK=off` turns it off.
- `/worktree new [branch]`: gives the conversation a git worktree of its own, so conversations on one repo run side by side instead of taking turns. The worktree is made from the current HEAD on a new branch (default `wb/<short conversation id>`) at `<repo>.wb-worktrees/<branch>` next to the repo, and the conversation's directory moves there, its `claude` session with it. `/worktree list` shows the repo's worktrees and marks the ones the bot made; `/worktree remove` deletes this conversation's worktree (refusing while it has uncommitted changes, unless `--force`) and moves back, keeping the branch. Owners only; not while the conversation has a run going.
- Queued messages survive restarts: the queue is kept in the database (`follow_up` table) and picked up when the bot starts. Before, restarting or reinstalling the service dropped it. Messages queued for more than a day, or for an agent no longer configured, are dropped and their notice says so.
- `WB_OWNER_OPEN_IDS`: the bot's owners. Everyone else the bot answers is a guest: guests' runs only read (plan mode for `claude` and ACP agents, the read-only sandbox for `codex`, with permission-loosening flags from `WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` dropped), and commands that reach other conversations or the computer's settings (`/status`, `/stop-all`, `/logs`, `/cwd`, `/mode`, `/cron`, `/adopt` and a few more) are refused. Unset, everyone the bot answers is an owner, as before; the startup log and `doctor` warn when the allowlist has more than one person and no owners are set.
- `/new --carry [name]`: starts a new session that begins with a handover summary of the old one. The agent writes the summary in one more turn of the old session; when that turn ends normally, the old session is archived and the new one is seeded with the summary. If the turn fails or is stopped, nothing changes.
- The repo lock finds the repo by walking up to the nearest `.git` instead of running `git rev-parse`, so starting a run no longer blocks the bot on a git process.
- Guests' runs start with a note telling the agent that nobody can approve leaving plan mode, so it answers or gives the plan instead of ending with 「批准后我就执行」.
- In a one-on-one chat, `@<bot name>` typed at the start of a message (there is no mention picker there, so it arrives as plain text) is dropped before the message reaches the agent, and before `/` commands are parsed.
- Run cards: a card update that fails on the network (connection reset, DNS, timeout) or with a Feishu 5xx is retried for about 30 seconds; before, one such failure on the last update left the card at 「运行中」. A newer card state that arrives while a failing update is in flight is no longer replaced by the failed one, and a failed timed update no longer surfaces as an unhandled promise rejection.
- Quiet runs: after 5 minutes without output the run card says how long the run has been quiet, and at 15 minutes the thread gets one reminder that @s the person who started it. Nothing is retried or stopped. `WB_QUIET_NOTICE_MS` sets the threshold.
- Voice messages can be transcribed before they reach the agent: set `WB_ASR_BASE_URL` to an OpenAI-compatible endpoint (`POST <base>/audio/transcriptions`), with `WB_ASR_API_KEY`, `WB_ASR_MODEL` (default `whisper-1`) and `WB_ASR_LANGUAGE`. The prompt keeps the audio file's path and adds a `[语音转写] …` line after it. When transcription fails (HTTP error, 60-second timeout, empty result) the run still starts, with `[语音转写失败: …]` in the prompt and a notice on the run card. Off when `WB_ASR_BASE_URL` is unset.
- `/quote [N] [instruction]`: runs the agent on the topic's last N messages (default 20, at most 50; the whole conversation's when the message is not in a topic), followed by the instruction or 「请基于以上内容回答/继续.」. `/summary [instruction]` does the same with the last 50 messages and asks for conclusions, disagreements and to-dos. Guests' runs stay read-only. Reading a group's messages needs the app's 「获取群组中所有消息」 permission; when the messages cannot be read, the bot says why and does not start a run.
- `/model [name|default]` and `/effort [low|medium|high|xhigh|max|default]`: the model (claude-code and codex) and claude's reasoning effort for one conversation, from its next message; the session is kept. Owners only. `/now` shows them.
- `claude`'s own slash commands work in chat: a `/` command the bot does not know (`/compact`, `/context`, skills, `.claude/commands`) goes to `claude` as written, in conversations on claude-code. `//name` sends `/name` to the agent even when the bot has a command of that name (`//help`).
- `wb-bot send "text"` / `wb-bot send --file <path>`: the agent posts to its own conversation while it runs (progress, a screenshot, a file), under the message that started the run. It only works inside a run the bot started, only reaches that run's conversation, and is capped at 30 messages a run; claude learns about it from its system prompt, in owners' runs only.
- `/fork [name]`: the conversation goes on in a copy of its claude session from the next message; the session as it was is saved and `/switch` goes back to it. `/rewind` lists the recent prompts and `/rewind N` continues from before the Nth latest one, saving the session as it was (`claude --fork-session --resume-session-at`); it only rewinds the conversation, not file changes, and not past a compaction.
- `/btw <question>`: asks claude about the conversation without adding to it. The answer comes from a read-only fork of the session, runs next to the conversation's own run instead of queueing behind it, and is not kept. Not recovered after a restart.
- `/idlecompact <minutes>|off`: when a claude run of the conversation ends and the conversation then stays idle that long, the bot compacts its session (`/compact`) once, without a card. Owners only; a pending timer is lost on restart.
- `/cron once <when> <prompt>`: a task that runs once, at `10m` / `2h` / `1d` from now, at `HH:MM` (today, or tomorrow if that has passed) or at `YYYY-MM-DD HH:MM`, in the bot machine's time zone. `/cron list` shows it as 「一次性 · <time>」; after its run it stays listed as finished (replies under its message still continue its session) and is removed with its session a week later. If the bot was down at that time, it runs when the bot is back.
- `/cron add|once --if '<command>' ...`: before each run the command runs with `/bin/sh -c` in the task's directory (60-second timeout, agent-style env without the bot's secrets); the agent runs only if it exits 0, otherwise that time is skipped and `/cron list` says so. `/cron run` does not check it.
- `wb-bot cron add|once|list|remove`: the agent can add scheduled tasks from inside a run, like `wb-bot send`. The task belongs to the run's owner and conversation and starts from the run's agent, directory and `/mode`; the bot confirms in the conversation. Only runs started by an owner can add or remove tasks, at most 10 requests per run; `list` reads the bot's database read-only. Owners' `claude` runs are told about the command in the same system-prompt note as `wb-bot send`. Database migration 013 adds the `run_at` and `condition` columns to `scheduled_task`.
- Experimental, opt-in: `WB_CODEX_TRANSPORT=app-server` runs `codex` through `codex app-server` instead of `codex exec`. A command or file change that codex wants to run outside its sandbox goes to the approval gate (a card only when the gate has a rule for it, and not a second time for a call the gate already let through), and codex's questions (its `request_user_input` tool) are posted as question cards like claude's, with the answer going back to `codex` in the same run; `codex exec` answers them with nothing. `/mode` and `/effort` (`none` to `xhigh`) apply to codex in this mode: plan runs in the read-only sandbox, `normal` / `relaxed` in the workspace-write sandbox asking before leaving it, `auto` without a sandbox, the approval gate in front of every tool call either way. Sessions are codex threads, so a conversation can switch between the two transports and keep its context. codex marks app-server as experimental and `request_user_input` as under development (checked with codex-cli 0.142.5). Unset, nothing changes.

## 0.2.1 (2026-12-03)
- Fix: `wb-bot --bot default` crashed on a fresh install with `captain-store config is missing`. The default bot now turns Captain on only when a captain-store config exists, and otherwise runs without it.
- `claude` in the bot now runs with your own `~/.claude` (CLAUDE.md, rules, skills, hooks, permission rules); before, it ran with an empty config dir of its own and none of them applied. The approval hook still comes in through `--settings`. Set `CLAUDE_CONFIG_DIR` in the config file to keep the old isolation.
- Run card: what the agent writes after a round of tool calls starts a new paragraph instead of running on from the previous sentence.
- Fix: a `WB_CLAUDE_COMMAND` with a subcommand, such as `llm-relay run <preset>`, failed because the approval `--settings` flag was put in front of the subcommand. It now goes after the words from `WB_CLAUDE_COMMAND`.

## 0.2.0 (2026-12-03)
- `/cron add <expr> <prompt>`: scheduled prompts registered in chat. 5-field cron or `@hourly` / `@daily` / `@weekly` / `@monthly`, local time zone. Each task posts a 「⏰ 定时任务」 message in the conversation it was added in, with the run card under it, and keeps its own session (`cron:<id>`) seeded from that conversation's agent, directory and `/mode`; replying under the message continues it. `/cron list` / `run` / `pause` / `resume` / `rm`. At most 20 per person; missed times are not made up; a run is skipped while the previous one is still going.
- ACP agents: `WB_ACP_AGENTS="id=command args; ..."` adds any agent that speaks the Agent Client Protocol (tested with `claude-agent-acp`). Runs go through an ACP bridge: sessions are resumed with the session id, `/mode plan` switches the agent to its plan mode and shows its plan as the answer, and approval cards gate its permission requests (the agent is switched to its ask mode). The agent env is an allowlist plus `WB_ACP_ENV`. `doctor` checks the commands; unknown agents get a built-in avatar picked by id.
- `/mode` now applies to ACP agents as well as `claude`.
- Approvals: denying a request ends the run, as the card says, and the run card shows 「审批被拒绝, 任务已停止」 without a failure alert; an approval still pending when its run ends (stopped, finished or failed) turns into 「⏹ 已作废」.
- Installs on Node 26: `better-sqlite3` 13 is built on Node-API, so its prebuilt binary works across Node versions. `npm i -g` no longer fails to compile on new Node releases, and switching Node versions no longer needs a reinstall. CI runs on Node 22 and 26.
- Fixes: the card footer said 「接着上次的对话」 on every first run; it now says whether the run started from an earlier session. The stale-run watchdog no longer flags a run that just finished while its card was still catching up.

## 0.1.2 (2026-12-02)
- Run card: header shows a built-in pixel weaverbird avatar (orange for claude-code, green for codex), the status, run id, elapsed time and working directory, coloured by status; the footer is one line (model · new or continued conversation · tokens · cost); buttons keep their natural width.
- Errors are explained in plain language, with the raw output folded under 「📄 详细输出」.
- Approval and alert cards rewritten: no raw ids, countdown in minutes, who approved.
- `wb-bot init` / `doctor`: grouped questions, aligned report with a summary line; the Feishu checklist only appears when something is missing.
- `/mode plan|auto|default` per conversation, capped by `WB_CLAUDE_CONSENT_LEVEL`.
- `/new`, `/sessions`, `/switch` keep named sessions in a conversation; the New session button archives instead of dropping context.
- Your own header images: put `<agent>.png` in `~/.weaverbird/configs/icons/` (or `WB_AGENT_ICON_DIR`).
- Fixes: a user stop is no longer reported as a failed run; cards say why a run stopped (user, shutdown, approval).
- Dropped the unimplemented `mira-cli` placeholder.

## M11-D · F18 session revision 乐观锁 + attach revision_mismatch 出口 (2026-08-04)
- `SessionRecord.revision: integer(default 0)` additive 入 `packages/core/src/captain/contracts.ts`;reader 遇到缺字段视为 0，既不动存量行。
- `packages/core/src/captain/session-store.ts` 增 `upsertWithRevision(record, expectedRevision)`:字段检查 → remote `revision === expectedRevision` 才写,写入字段升 +1;mismatch 抛 `CaptainError(E_REVISION_MISMATCH)`;初次建立也走同一路径受 expectedRevision+1。
- `CAPTAIN_ERROR_CODES.E_REVISION_MISMATCH = 'captain.session.revision_mismatch'` 登记规范错误码。
- `CaptainService.CreateSessionInput` 允许显式传初始 `revision`，默认 0，老调用零变化。
- 跨设备 attach 新增 `handleAttachRequestWithRevision` 在 `packages/core/src/reverse-channel/attach-handler.ts`;它复用现有 mutex 规则，但当接到 `CaptainError(E_REVISION_MISMATCH)` 时返回 `AttachResult.outcome='revision_mismatch'`,携带 `expected_revision` / `actual_revision` / `suggestion='run reconcile or use --force'`。
- `specs/w3.3-wb-cli-console/contracts.ts` 同步添加 `revision_mismatch` variant；`tests/reverse-channel/contracts.test.ts` 的"runtime vs SPEC"反差验证保绿。
- 新增 audit helper `attachRevisionMismatchAuditResource(sessionId, expected, actual)`，把当年的"from captain"字段写成 `rev_<expected>_to_<actual>`,保证验证可追。
- 测试:`tests/captain/session-store.test.ts` 新增 3 用例（空 remote CAS 创写 / revision match 写入 / revision mismatch 拒写),`tests/reverse-channel/e2e-bidirectional.test.ts` / `tests/reverse-channel/handoff.test.ts` 校准以匹配新增的 store / schema 签名。
- D3 (home-group FSM 五态) 决策：不动 `AgentEvent` 协议。awaiting-approval 推卡已由 M11-A F22 + home-group sendCard 完成，由 `/wb` 前缀 slash 补充。
- Final close verification：`npm run typecheck`、`npm run build`、`npm test` → `Test Files 207/207`, `Tests 1172/1172`, `failed = 0`。

## M11-C · W3.5 Doc Sink / Calendar Hook / group-sync 接线 (2026-08-04)
- **Doc Sink 接 run finalizer**:`packages/core/src/run-observability/finalizer.ts` 在卡片 finalize 完成后调 `ensureRunDoc`，把 `produced_doc_urls` / `doc_sink_attempted_at` / `doc_sink_last_reason` 写回 `ObservabilityStoreEntry`；新增 `skipDocSink` 选项避免测试 / 热路径重复拉 OpenAPI。
- **Contracts 解冻**：`ObservabilityStoreEntry` 增三个 additive 字段（`produced_doc_urls`, `doc_sink_attempted_at`, `doc_sink_last_reason`），frozen 旧字段原值不变。同步 PRD §6.1 Doc Sink 接线测试要求。
- **Calendar Hook 超期回流 IM**:`packages/core/src/calendar-hook/scheduler.ts` 加 `onOverdueEscalated` 回调；`apps/wb-bot/src/feishu/transport.ts` 在 startCalendarScheduler 时把它绑到 `EventHandler.notifyCalendarOverdue`，通过 home group 发"未按时结束" 卡。
- **EventHandler.notifyCalendarOverdue**：从 session_id 拆 threadId → home group；失败仅记日志，不阻塞 sweep。
- **group-sync IM slash**: `COMMAND_CATALOG` 新增 `sync` 条目；`apps/wb-bot/src/commands/router.ts` 接 `/wb sync run`;新增 `apps/wb-bot/src/commands/wb-sync.ts` 走 `syncGroupCommand`(default mock transport) + `loadGroupSyncConfig` 守卫。
- 测试：新增 `tests/run-observability/T12-finalize-doc-sink.test.ts`(3 用例：skipDocSink bypass / not_terminal 记录 / config missing → last_reason=error)、`tests/calendar-hook/overdue-notify-im.test.ts`(4 用例：overdue → onOverdueEscalated 仅一次 / 未挂钩静默 / home-group 路由 / sendCard 失败重抛)、`tests/wb-bot/wb-sync.test.ts`(4 用例：禁用 / 未启用 / run 成功 / 未识别 sub-cmd)。
- Final close verification：`npm run typecheck`、`npm test` → `Test Files 207/207`, `Tests 1169/1169`, `failed = 0`。

## M11-A · F22 审批反向 @ 完整链路 (2026-08-04)
- 卡片渲染 `renderApprovalRequestCard` 增 `<at user_id=... />` 提及段落，把所有 `allowedApproverOpenIds` 都拉到卡片首行；卡上三按钮为「批准 / 拒绝 / 转派」。
- 新增 `renderApprovalCountdownText(request, nowMs)` 剩余秒数文案；`sweepApprovalRequests` 每次扫描都 patch `PENDING_APPROVAL` 卡的倒计时，到点改推「已超时，默认拒绝」。
- 新增 `renderApprovalResolvedCard` 把已批准 / 已拒绝 / 已三者写为终态卡，超时和拒绝都 patch 回 `carrierMessageId`，让审批人始终能看到最终态。
- 新增 `apps/wb-bot/src/approval-gate/notifier.ts`：卡片驱动的 ApprovalNotifier，`notifyApprovers` 默认 requestId 幂等去重，供未来追加 DM / 私聊通道复用。
- `sweepApprovalRequests` dispatch 阶段调 notifier 再一次向 home group 发卡片；miss 不阻塞主链路。
- `ApprovalRequestStore.transfer(requestId, newApprovers, nowIso)`：存档新的 `PENDING_DISPATCH` 记录，重置 requestId/createdAt/deadlineAt/允许列表，同时清空 resolution 字段；同一 requestId 不再残留。
- 卡片 action `approval_gate_transfer`：resolve 旧 request 为 DENIED（reason=`transferred by <opener>`）+ transfer 到新 `allowedApproverOpenIds`（发起人自动排除）+ audit + notify。没有可用其余审批人时回 toast 拒绝。
- 测试：新增 `tests/approval-gate/f22-notify-and-transfer.test.ts`（7 用例：render @ 提及 / 三按钮 / 倒计时 / 已决卡 / notifier 幂等 / notifier 错误传播）；`tests/wb-bot/approval-store.test.ts` 新增 transfer 双用例（重置窗口/字段、缺 request 报错）。
- Final close verification：`npm run typecheck`、`npm test` → `Test Files 204/204`, `Tests 1158/1158`, `failed = 0`。

## M11-B · CLI 平价 + captain.toml 修复 (2026-08-04)
- 新增 `wb-cli resume --inherit <run_id>`：从 Run Registry 拉取历史 run 并打印继承上下文（cwd/scope/agent/project/home_group_id/entry_form），不污染 IM / 卡片。
- 新增 `wb-cli list [--all-captains]`：跨 Captain 聚合读 Run Registry 最新 50 行，输出紧凑表，stderr 标 `view=all-captains`。
- `wb-cli history` 新增 `--all-captains` 标志：状态语义同 `wb-cli list`，与 IM `/wb history` 行为对齐。
- 修复 F20 `captain.toml` throw：`packages/core/src/captain/toml-loader.ts` 引入最小手写 TOML subset（仅 `version` + `[[mapping]]` 数组 + 字符串字段），缺 `captain.json` 时回落到 `captain.toml`；保留 rejection path（不识别的 key 即报 `E_TOML_INVALID`）。
- wb-cli `--help` 改由 Command Catalog 驱动（cli_visible 列表 + bespoke usage 段），`/help` 与 `wb-cli --help` 预览均来自同一 source。
- 测试：`tests/captain/toml-loader.test.ts` 增 4 用例；新增 `tests/wb-cli/cli-parity.test.ts` 8 用例覆盖 resume/list/history 入口。
- 文档：更新 `docs/guides/captain-setup.md` 说明 `captain.toml` 被接受、优先级与 `captain.json` 的关系。
- Final close verification: `npm run typecheck`, `npm test` → `Test Files 203/203`, `Tests 1149/1149`, `failed = 0`。

## W13-e2e-harness · readonly preflight + sanitized replay + manual residual checklist (2026-06-25)
- Added `npm run e2e:preflight:env` as a strictly readonly preflight that checks env completeness, bot identity readability, group-role API readability, and shortId parseability without send/delete/kill behavior.
- Added W13 L1 harness coverage with a sanitized replay fixture and guard tests that assert the test path never falls through to unexpected real egress write calls.
- Added a new minimal true-device checklist guide at `docs/guides/w13-e2e-readonly-checklist.md`; it keeps live actions manual-only, references the original runbook instead of rewriting it, and forbids unsanitized identifiers or secrets in evidence.
- Targeted verification: `tests/wb-bot/e2e-preflight.test.ts`, `tests/wb-bot/w13-l1-harness.test.ts`, `tests/wb-bot/w13-e2e-checklist-doc.test.ts`, plus `npm run build` and `npm run typecheck` green.

## W12-docs · README usability refresh (2026-06-24)
- Rewrote the root README around a first-run-first structure: 30-second overview, 5-step quick start, first-run verification, command/permission matrix, Mermaid diagrams, troubleshooting, and FAQ.
- Refreshed `.env.example` into a placeholder-only, safe-default operator template that explains which variables matter for first success and which remain advanced.
- Kept README strictly inside landed behavior: W11 card `叫停` is documented as shipped, `passport role` remains `NO-GO`, `takeover` remains out of scope, and real IM / card-button end-to-end verification remains manual-only.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 1000/1000`, `failed = 0`, `lint:codes 54/108`.

## W11-feature · admin cancel card entry (2026-06-24)
- Added an admin-facing `叫停` button on the running session card while preserving the existing operator `停止` button and the visible short-id target surface.
- Routed the new card callback into the existing W8 `/cancel <shortId>` backend chain instead of creating a second governance path, including W8 authorization, fail-closed behavior, stop execution, operator notify, and `admin_cancel` audit reuse.
- Preserved the frozen operator rule: operator clicks still short-circuit to the operator stop path and do not enter `admin_cancel` audit.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 1000/1000`, `failed = 0`, `lint:codes 54/108`.

## W10-research · passport role authority-source research (2026-06-24)
- Revalidated the post-W9 mainline with full V3 green and explicit `Test Files failed = 0` / `Tests failed = 0`, keeping the research baseline fixed at `997`.
- Researched `passport role` as a possible authority source against the current W8 model (`Feishu owner / group_admin / whitelist`) and recorded a three-source relationship matrix plus evidence grading.
- Concluded `NO-GO` for W10: Passport role is organization/member/resource RBAC rather than the current chat-governance authority domain, would require a new identity bridge, and would reopen the frozen W7/W8 auth/audit contract.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 997/997`, `failed = 0`, `lint:codes 54/108`.

## W9-health · health + carry-forward triage (2026-06-24)
- Revalidated the post-W8 mainline with full V3 green and explicit `Test Files failed = 0` / `Tests failed = 0`, keeping the live execution anchor fixed at `997`.
- Rechecked `cwd-guard:61` with two focused reruns of `tests/wb-bot/cwd-guard.test.ts` plus related cwd entry regressions; no stable reproduction was observed, so the item remains observation-only.
- Reviewed `LL-1` / `LL-2` as carry-forward labels and kept both deferred because the current repo still does not recover a concrete, low-risk implementation target.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 997/997`, `failed = 0`, `lint:codes 54/108`.

## W8 · reverse-@ admin path implementation (2026-06-24)
- Added visible short session identifiers to the primary running card so `/cancel <identifier>` can target a unique live session without guesswork.
- Added additive admin authorization (`operator -> admin -> deny`) with fail-closed group-role lookup and empty-admin-set backward compatibility.
- Added explicit `/cancel` execution over the shared `stop.signal` path, including target-not-found listing and concurrent double-cancel short-circuit behavior.
- Added admin receipt, operator notification, and `admin_cancel` audit emission while keeping `actor_role` and `result` inside the frozen W7-design schema.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 997/997`, `failed = 0`, `lint:codes 54/108`.

## W7-design · reverse-@ admin path (2026-06-23)
- Landed the final design package for a limited reverse-@ admin path as a docs-only milestone (`specs/w7-design/`).
- Verified the two implementation prerequisites instead of entering code: main session cards are not yet identifier-ready, while `stop.signal` is already a reusable general stop path.
- Preserved baseline `989` with zero runtime/test changes and closed the design milestone with full V3 green plus explicit `Test Files failed = 0` / `Tests failed = 0`.

## W6 · health + classification + C3 decision (2026-06-23)
- Revalidated post-W5 baseline `989` with full V3 green and explicit `Test Files failed = 0` / `Tests failed = 0`.
- Classified the W6 carry-forward backlog without conflict: `reverse-@ admin path` stayed governance/P1, `cwd-guard:61` stayed an observation item, and `LL-1` / `LL-2` stayed deferred experience labels.
- Recorded `reverse-@ admin path` as a formal `NO-GO` for this milestone: the current operator-only IM gate remains canonical, and a true admin path requires a separate design milestone because the repo provides no existing admin identity source or group-admin helper.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 989/989`, `failed = 0`, `lint:codes 54/108`.

## W5 · C4-C6 + closeout (2026-06-22)
- Closed W3.3 handoff-only deferred notes as docs-only: reverse-@ remains operator-only and admin path remains deferred.
- Unified runtime-root path construction through `packages/core/src/paths.ts` without changing `WB_DATA_DIR`, runtime layouts, or legacy config fallback semantics.
- Added fail-open stale-run self-heal in wb-bot: stale run -> best-effort stop + `ENDED(reason='cancelled')` + admin alert, with no automatic rerun.
- Final close verification: `npm run build`, `npm run typecheck`, `npm test`, `npm run lint:codes` → `Test Files 163/163`, `Tests 989/989`, `failed = 0`.

## W3.3 · wb-cli console + reverse-@ closeout (2026-06-08)
- Closed out reverse-channel contracts/runtime alignment, including audit resource constants and attach flush error coverage.
- Verified `/health` Reverse Channel check as a live IPC path (`socket + hello ack + ping`) and aligned the setup guide wording.
- Completed W3.3 final validation (`npm run typecheck`, `npm run build`, `npm test`) and prepared `plans/w3.3-handoff-notes.md` for handoff/tag closeout.

## W3.2.5 · Captain authoritative foundation (2026-06-06)
- Added `packages/core/src/captain/` with contracts, CaptainService, session-store, command catalog, and cwd inference.
- Added wb-bot startup catalog validation and Captain session health check hooks.
- Added `wb-cli` captain/status command surface and captain setup documentation.

## W3.2-F15 · Run Registry (2026-06-06)
- Added `packages/core/src/run-registry/` with contracts, tailer, extractor, config, WAL, and Bitable writer.
- Added `/wb history` and `/wb resume --inherit <run_id>` command paths for querying and inheriting prior runs.
- Added `wb-cli history` for CLI-side registry lookup, including `--json` NDJSON output.
- Added `/health` Run Registry check and `docs/guides/run-registry-setup.md` setup guide.

## W3.1-F1 · /health audit-pipe 健康检查 (2026-06-06)
- 新增 `checkAuditPipe` (`apps/wb-bot/src/commands/health.ts`)。
- `/health` 新增第 5 检查项 `Audit Pipe`（单 bot 模式 4 项、Captain 模式 5 项）。
- 状态覆盖: not-installed(warn) / never-run(warn) / ok / stale(warn) / wal-backlog(warn)。
- env override: `WB_AUDIT_MIRROR_STALE_MS` (default 240s) · `WB_AUDIT_WAL_WARN_THRESHOLD` (default 100)。

## W3.1-polish — audit-pipe supervision (2026-06-06)
- Added `scripts/com.weaverbird.audit-pipe.plist.template` for launchctl supervision of audit-pipe.
- Added `scripts/install-audit-pipe.sh` for user-space install (`~/Library/LaunchAgents`, no sudo).
- Added `docs/guides/audit-pipe-setup.md` with install / restart / uninstall / troubleshooting steps.
- Plist supervision path does not pass `--interval`; `/health` audit-pipe check remains deferred as follow-up F-1.

## audit-pipe (W3.1 / F17) — 2026-06-05
- Added `packages/core/src/audit-pipe/` as a sidecar pipeline that reads `events.ndjson` and writes Bitable + local mirror.
- Added standalone `npm run audit-pipe -- --once|--interval <ms>` entrypoint; default behavior remains opt-in via `~/.weaverbird/config.json`.
- Acceptance coverage includes F1/F2/F3/F4 in `tests/audit-pipe/T8/e2e-acceptance.test.ts`.
