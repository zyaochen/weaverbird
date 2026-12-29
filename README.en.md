# Weaverbird

[中文](README.md)

Weaverbird lets you @ a bot in Feishu (Lark) and have Claude Code, Codex or another ACP agent do the work on your own computer. Its reasoning, tool calls and results stream back to Feishu as a card.

I wrote it as a personal tool: one computer, one Feishu app, and the `claude` / `codex` commands you already have. It does not host models, it is not a shared multi-user service, and it is not an SDK.

![A Feishu message reaches wb-bot on your computer over a persistent connection; wb-bot spawns claude or codex in the working directory and sends card updates back to Feishu](docs/images/how-it-works.en.svg)

*Everything runs on your own computer; Feishu only carries messages. All figures here are illustrations; card text is copied from the real UI, which is in Chinese.*

## Quick start

You need three things first:

- Node 22 or later;
- `claude` or `codex` installed and logged in, runnable from your terminal;
- the App ID and App Secret of a Feishu custom app (see the next section);
- tmux is recommended (`brew install tmux` or `apt install tmux`). With tmux, each conversation's `claude` keeps running in tmux; without it, every message runs `claude -p` once. See "`claude` keeps running in tmux" below.

```bash
npm i -g @zyaochen/weaverbird
wb-bot init                    # interactively writes ~/.weaverbird/configs/.env.default
wb-bot doctor --bot default    # self-check
wb-bot --bot default           # start; keep this terminal open
```

`init` asks for the bot id, App ID, App Secret (not echoed), default working directory, the `claude` / `codex` commands, the `claude` permission mode and who may use the bot, then writes a config file with mode 600. You can leave the last one empty the first time; the step below fills it in. `doctor` prints:

```text
wb-bot doctor · bot default

✅ Node               v22.23.5
✅ 配置文件           /Users/me/.weaverbird/configs/.env.default
✅ 飞书凭证           应用「my-bot」, bot open_id ou_…
✅ 应用权限           必需权限都已开通
                      可选未开 1 项:
                      · 群里不 @ 也响应 (im:message.group_msg)
✅ agent claude-code  `claude` 可用
✅ agent codex        `codex` 可用
✅ claude 常驻        每个对话的 claude 常驻在 tmux 里 (`tmux`)
⚠️ 使用名单           没有设置 WB_ALLOWED_OPEN_IDS, 任何能给机器人发消息的人都能在这台电脑上执行命令
                      私聊机器人发 /whoami 拿到 open_id 后填进配置文件
✅ 默认工作目录       /Users/me/code
✅ 版本               0.3.0, 是最新版本
✅ 数据目录           /Users/me/.weaverbird 可写, better-sqlite3 可用

共 11 项: 10 通过 · 1 提醒 · 0 失败
```

(The CLI output is in Chinese.) The last line counts passed / warning / failed checks. When something fails, it tells you to fix the ❌ items first, and if the app permissions are incomplete it also prints a checklist for the Feishu console.

With tmux installed, also run `wb-bot doctor --bot default --resident`. It adds one check, 常驻自检 (resident self-check): it starts a `claude` in a temporary tmux server, sends one sentence and waits for the turn to end, then removes that `claude` and the turn's session file. It takes ten seconds or so and spends one short turn of your quota. When it passes, the row reads (started claude in 0.9s, one turn in 3.6s, replied "pong"):

```text
✅ 常驻自检           起 claude 0.9s, 跑一轮 3.6s, 答复「pong」
```

When `claude` is not logged in or stops at a first-run page, the row names the page and shows the terminal screen at that moment. It is worth running again after upgrading tmux.

After upgrading `claude` you do not have to run it by hand. When a `claude` the bot started reports a version the bot has not checked, the bot runs the same turn by itself within a minute, which also spends one short turn. A pass is only logged; a failure or a warning is sent to each owner once in a direct message that says which step did not hold. A version that failed is checked again every 6 hours, and a later pass is reported once. The latest result shows in `wb-bot doctor` without `--resident`. `WB_RESIDENT_SELFCHECK=0` turns this off.

Once the bot is running, open a direct chat with it in Feishu and send:

```text
Create hello.txt in the current directory containing hello, then cat it
```

Within a few seconds you get a run card. It shows the `Bash` tool while it runs, then `hello`, the usage, and the Continue / Retry / New session buttons.

![Left: a running card with reasoning, the Bash tool and the queue count. Right: the finished card with output, usage, the changed file and three buttons](docs/images/run-card.en.svg)

*The same card goes from running to finished: the process folds away, the result and next actions stay. The header shows the status, the run id `#6110a170`, the elapsed time `00:12` and the working directory, and its colour follows the status: blue while running, green when done, red on error, grey when stopped. The footer line shows the model, whether this run continued the previous conversation, the tokens (1.4k in / 136 out) and the cost ($0.010). These values are examples.*

The pixel weaverbird in the header is a built-in avatar, orange for claude-code and green for codex. The bot uploads it to Feishu at startup, so you don't need to supply any image. When a run fails, the card first says what happened in one line (for example 「agent 进程异常退出 (退出码 1)」, "the agent process exited with code 1") and keeps the raw output under 「📄 详细输出」 (details).

Next, restrict the bot to yourself: send `/whoami` in the direct chat, put the open_id it replies with into the config file, and restart the bot.

```bash
echo 'WB_ALLOWED_OPEN_IDS=ou_your_open_id' >> ~/.weaverbird/configs/.env.default
```

Once it works, install it as a background service that starts at login, so you no longer need the terminal:

```bash
wb-bot service install --bot default    # launchd on macOS, systemd --user on Linux
wb-bot service status --bot default
```

After changing the config file, restart with `wb-bot service restart --bot default`. It waits until the running tasks have finished, for up to 30 minutes (`--timeout <minutes>` changes that); messages sent meanwhile are queued and handled after the restart. `--now` restarts right away and stops the running tasks. Reinstalling and uninstalling also stop running tasks, so do those when the bot is idle.

## Create the Feishu app

On the [Feishu Open Platform](https://open.feishu.cn/app):

1. Create a custom app and enable the Bot capability.
2. Under Permissions, add `im:message.p2p_msg:readonly` (receive direct messages), `im:message.group_at_msg:readonly` (receive group messages that @ the bot), `im:message:send_as_bot` (send messages as the bot) and `im:resource` (download images and files). `wb-bot doctor` checks that these are granted.
3. Under Events & Callbacks, choose "receive events through a persistent connection" and subscribe to `im.message.receive_v1` and `card.action.trigger`.
4. Under Availability, add only yourself or people you trust (see [Limitations](#limitations) for why).
5. Publish a version. Every later change to permissions or events needs a new version to take effect.

The following are optional; without them only the listed feature is affected:

| Feature | Needs | Without it |
|---|---|---|
| Character-by-character card output | scope `cardkit:card:write` | whole-card refresh, about every 800 ms |
| Respond in groups without an @ (`/require-mention off`) | scope `im:message.group_msg`, needs admin approval | Feishu only delivers messages that @ the bot |
| Recall a message that is still queued | event `im.message.recalled_v1` | the recalled message is still processed after the current run |
| @ the bot in a cloud-doc comment | event `drive.notice.comment_add_v1` and scope `drive:drive` | comments never arrive |
| Sender names in forwarded chat bundles | scope `contact:user.base:readonly` | senders show as open_ids |

## What it does

**Run a task.** Message the bot directly, or @ it in a group. The run card shows the latest reasoning, the last 3 tool calls, the phase and elapsed time; when the run ends it shows tokens and cost (if the agent reports them). In groups the reply goes into a thread rooted at your message; @ the bot again inside that thread to continue the same session. After 5 minutes without new output the card says how long the run has been quiet, and at 15 minutes the thread gets one reminder that @s you. The bot only tells you; it does not retry or stop the run, and time spent waiting for an approval or for your answer does not count.

![A teammate @s the bot in a group; the reply appears in that message's thread, and a second @ in the thread continues the same session](docs/images/group-thread.en.svg)

*One question in a group gets one thread, and the thread is the session boundary.*

**`claude` keeps running in tmux.** With tmux installed, each conversation has a `claude` that stays open, in the bot's own tmux server `wb-<bot id>`. Your message is typed into its input box and the reply is read from the session file it writes, so the context, the files it has loaded and its background tasks stay in one process instead of a restart per message. A message sent while a run is going is typed into the running `claude`, with the receipt 「✉️ 已送进正在跑的会话」 (sent into the running session): `claude` sees it once it finishes its current step, and the reply goes on the same card. While `claude` is on a permission prompt the bot types nothing into the terminal, and a message sent then waits until the turn is over. When one of `claude`'s background tasks reports back, the conversation gets a 「📬 后台任务有结果了」 (background task result) card. `/stop` only sends Esc to interrupt the turn; `claude` itself stays. A `claude` idle for 120 minutes is closed, and at most 8 are open at once (the least recently used is closed first); the next message resumes the same session with `--resume`. If something goes wrong, set `WB_CLAUDE_BACKEND=print` in the config to go back to one `claude -p` per message.

**Watch the terminal in a browser.** While a resident `claude` runs, the owner's run card has a 看终端 (view terminal) button. It opens `claude`'s terminal screen as it is now, in colour, updated when it changes (checked every 0.4 seconds). The page is read-only; you cannot type. The link works for 12 hours and for this one conversation. By default the page is served only on this computer, at `127.0.0.1:7690`; to look from your phone, set `WB_TERMINAL_HOST=0.0.0.0` to open it to the local network. `WB_TERMINAL=0` turns it off.

![The view-terminal button on the run card opens a read-only page showing claude's terminal: the user's message, a Bash call and its output, and the thinking status line](docs/images/web-terminal.en.svg)

*Illustration: the page shows the same screen as the tmux pane, what `tmux attach` would show on the computer.*

**When `claude` waits for an answer in its terminal, press keys with `/keys`.** A resident `claude` sometimes opens a picker or a panel in its terminal that has no card, for example a skill asking you to choose an option. After it has been on one for 5 to 10 seconds, the run card gains the line 「⏸ claude 在终端里等一个答复: 选择框或面板」 (claude is waiting for an answer in its terminal: a picker or a panel) and the thread @-mentions you once. An owner then sends `/keys`, and the bot replies with a card: the bottom 24 lines of the terminal screen, and rows of key buttons under it.

```text
/keys
```

The keys are the digits 1–5, the four arrows, Enter, Esc, Tab and Space, plus 刷新画面 (refresh), which only reads the screen again. Each press is one key in the terminal of this conversation's `claude`, and the card then shows the screen after it. Only the owner who sent `/keys` can press. When `claude` shows no prompt, a key lands in its input box, and a line under the buttons says so; the bot clears the input box before the next message goes in. The web terminal is view-only, so `/keys` is how you answer such a prompt from Feishu; at the computer, `tmux -L wb-<bot id> attach` and answering there does the same.

**See how full the context is.** After a resident `claude` finishes a turn, the usage line of the final card has one more item, for example 「上下文 45.2k (23%)」 (context): the tokens the last request read, cache included, and their share of the context window. When the share gets high, send `/compact`, or move to a new session with `/new --carry`.

**Continue or start over.** A session keeps its context by default. On the final card, Continue sends "继续" (continue), Retry resends the original message, and New session archives the current session and starts a fresh one. Only the person who started the run can press these buttons, and they keep working after the bot restarts.

**Keep several sessions in one conversation.** `/new refactor` archives the current session and starts a new one named "refactor"; `/sessions` lists the archive; `/switch 1` or `/switch <name>` brings one back, together with the working directory it used. Each conversation keeps up to 20; saving more drops the oldest. You can't start or switch sessions while a task is running.

```text
/new refactor
/sessions
/switch 1
```

**Start a new session without retelling the story.** When a session has grown long and you want a clean one without explaining the background again, send `/new --carry [name]`: the agent first writes a handover summary in the old session (the requests and conventions you gave, the changes it made, what is left to do), and that turn's card is the summary; then the old session is archived and the new one starts from the summary. If the summary turn fails or is stopped, no new session is opened and you stay in the old one.

**Fork, rewind, and ask on the side.** These three work with `claude` only. None of them changes the current session's file, and `/switch` takes you back to the original session at any time.

```text
/fork another approach
/rewind
/rewind 2
/btw which file was the lock added in?
```

- `/fork [name]`: from the next message the conversation goes on in a copy of the current session (`claude --fork-session`); the original is archived as "<its name or the time> (分叉前)".
- `/rewind` lists the last 10 messages you sent; `/rewind 2` drops everything from the 2nd latest on, and the next message continues from before it (`--resume-session-at`). The session as it was is archived too. Only the conversation goes back: files the agent changed stay changed, and nothing before a compaction (`/compact`) can be reached.
- `/btw <question>`: asks one question with the current context without adding it to the session. It is answered on a read-only copy of the session, next to the running task instead of queueing behind it, and then dropped; the conversation afterwards does not know it was asked.

**Compact the context when idle.** After `/idlecompact 30`, when a `claude` run in this conversation ends and the conversation then stays idle for 30 minutes, the bot sends `/compact` for you, without a card; `/idlecompact off` turns it off. Owners only.

**Take over a `claude` running in your own tmux.** If you have `claude` open in your own tmux, send `/adopt`: the top of the list shows those running `claude`s (title, tmux position, directory). Press 接管 (take over) and the messages you send in Feishu are typed into that pane, with run cards as usual; a turn you type directly on the computer is posted to the conversation as 「💻 电脑上的一轮」 (a turn on the computer) once it is over. You can alternate between the two. `/detach` lets go; the `claude` on the computer runs on. The adopted `claude` was not started by the bot, so for its permission prompts and questions to become cards, run `wb-bot hooks install` once on the computer: it backs up `~/.claude/settings.json` and then adds two hooks, which do nothing for any `claude` that is not adopted. `wb-bot hooks uninstall` removes them and `wb-bot hooks status` tells whether they are there.

**Pick up a session from your computer.** Halfway through a Claude Code session on your computer and heading out? Send `/adopt`: the bot lists the 8 most recent Claude Code sessions you started in a terminal in the current working directory (runs of the bot, ACP agents and scripts are left out; if the directory has none, it lists every directory's); press 接上 (continue) and the conversation moves to that session's directory and your next message continues it, while the current one is archived as `/new` does. The card also shows `claude --resume <id>` for this conversation's current session; run it in that directory when you are back at the computer to continue in the terminal. `/adopt all` lists every directory's sessions, and `/adopt <first characters of the session id>` adopts one in one step.

**Plan first, or ask before each step.** Send `/mode plan` in a conversation and the agent only reads code and proposes a plan there, without changing files; `/mode default` goes back. When `claude` keeps running in tmux there are two more levels: `/mode ask` makes `claude` ask before every file change and command, and `/mode edits` lets it change files but ask before anything else. It asks with a permission card under the run card, showing the tool and the command: 批准 (approve) lets the step run, 拒绝 (deny) skips it and `claude` looks for another way, and no answer in 15 minutes counts as deny. When `claude` has written a plan and asks to start on it, the card shows the plan. The terminal on the computer shows the same prompt; if you answer it there first, the card in Feishu closes itself. `/mode` can only be more careful than `WB_CLAUDE_CONSENT_LEVEL` in the config, never looser. It applies to `claude` and ACP agents, not to `codex`.

**Change the model and the reasoning effort.** `/model sonnet` changes the model of this conversation only, from its next message, keeping the context; `/model default` goes back to the configured one. `claude` takes `opus`, `sonnet`, `haiku` or a full model name; for `codex`, use a model name it knows. `/effort high` sets `claude`'s reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`). Only owners can change them; `/now` shows the current values.

**Use `claude`'s own commands.** In a `claude` conversation, a `/` command the bot does not know goes to `claude` as written, so `/compact`, `/context`, skills and your `.claude/commands` work as messages. When a name clashes with a bot command, use two slashes: `//help` sends `/help` to `claude`. Some commands open a panel or a picker in the terminal (`/model`, for example), which cannot be operated from Feishu: the bot closes it with Esc and puts the screen as it was on the card.

A mistyped command name is not sent. On Enter, `claude`'s terminal runs the first command of the list it shows for a `/command` typed alone, whatever was typed: `/clea` runs `/clear`. So with a resident `claude` the bot reads that list first; when its first entry is not the command you sent, the bot deletes the command from the input box and the card names the one `claude` would have run. When the typo looks like one of the bot's own commands (`/adop`), the card has one more line saying you may have meant `/adopt`. A command `claude` runs itself, like `/reload-plugins`, has no reply; the card shows the lines it printed.

**Switch agent and directory.**

```text
/use codex
/cwd ~/code/my-repo
```

By default `/cwd` only accepts directories under `~/projects`, `~/code`, `~/work` and `/tmp`; add others first with `/cwd-add <name> <absolute path>`.

**One worktree per conversation.** Conversations on one repo take turns by default (see "Two conversations do not change one repo at the same time" below). To let them run side by side, send `/worktree new` in a conversation: the bot makes a new branch from the current HEAD (default `wb/<last 8 characters of the conversation id>`) in `<repo name>.wb-worktrees/<branch>` next to the repo, and moves the conversation's working directory and its `claude` session there. `/worktree list` shows the repo's worktrees and marks the ones the bot made; `/worktree remove` deletes this conversation's worktree and moves back, keeping the branch. `remove` refuses while there are uncommitted changes; add `--force` when you are sure. Owners only, and not while a run is going.

**Run something on a schedule.** Register a time and a prompt in a conversation; when the time comes the bot posts a 「⏰ 定时任务」 (scheduled task) message there and the agent's run card goes under it. Times are 5-field cron expressions (minute hour day month weekday) or `@hourly`, `@daily`, `@weekly`, `@monthly`, in the time zone of the computer the bot runs on.

```text
/cron add 0 9 * * 1-5 look at yesterday's commits on main and tell me what needs a follow-up
/cron list
```

```text
✅ 已添加定时任务 #1: 0 9 * * 1-5 · 下次 12-03 09:00
claude-code · /Users/me/code/my-repo · 每次接着这个任务自己的会话, 不影响这里的对话
/cron run 1 立刻试跑 · /cron rm 1 删除
```

(The reply says: task #1 added, next run 12-03 09:00; it uses claude-code in that directory and always continues the task's own session.)

Each scheduled task has its own session. It takes the agent, working directory and `/mode` of the conversation it was added in, and every run continues the task's previous run, without mixing in what you discuss in that conversation. Reply under the 「⏰ 定时任务」 message to talk to the task's session. `/cron run 1` runs it now, `/cron pause 1` / `/cron resume 1` pause and resume it, and `/cron rm 1` deletes the task and its session.

For a task that runs once, use `/cron once` with `10m`, `2h`, `1d`, `HH:MM` (today, or tomorrow if it has passed) or `YYYY-MM-DD HH:MM`. Put `--if '<command>'` before the time and the command runs in the task's directory first each time (60 seconds at most); the agent runs only if it exits 0, otherwise the run is skipped and `/cron list` notes it:

```text
/cron once 2h check whether the release logged errors
/cron add --if 'test -s /tmp/new-alerts' */30 * * * * look at the new alerts
```

The agent can add tasks too: `claude` runs started by an owner are told about `wb-bot cron add|once|list|remove`, so when you say something like "remind me to check the results at 9 tomorrow", the task it adds belongs to this conversation, and the bot posts 「agent 建了定时任务 #…」 (the agent added scheduled task #…) there.

**Use other agents.** Any agent that speaks [ACP (Agent Client Protocol)](https://agentclientprotocol.com) can be added, for example `claude-agent-acp` (Claude Code over ACP), Gemini CLI or OpenCode. Install the agent, then list it in the config file as `id=command args`, separated by semicolons:

```bash
npm i -g @agentclientprotocol/claude-agent-acp
echo 'WB_ACP_AGENTS="claude-acp=claude-agent-acp; gemini=gemini --acp"' >> ~/.weaverbird/configs/.env.default
```

After a restart, `/list-agents` shows both and `/use gemini` switches to it. Cards, continuing the context, `/mode plan` and approval cards work as they do for `claude`; `doctor` checks that the commands are on the PATH.

**Send images, files and chat history.** Images, files, audio and video, rich text and forwarded chat bundles are parsed; attachments are downloaded locally and handed to the agent. Quote a message when you ask, and the quoted text goes in front of your question. If you @ other people, the agent gets their names and open_ids.

**Voice messages as text.** With `WB_ASR_BASE_URL` set (any OpenAI-compatible `/audio/transcriptions` endpoint), voice messages are transcribed first; the agent gets the audio file's path and a `[语音转写] …` (transcript) line. If transcription fails, the run starts anyway, with `[语音转写失败: …]` (transcription failed) in the prompt and a note on the run card. Unset, voice messages reach the agent as audio files only.

**Hand a topic's discussion to the agent.** `/quote [N] [instruction]` puts the topic's last N messages (default 20, at most 50; the whole chat's when you are not in a topic) in front of your instruction; `/summary [instruction]` takes the last 50 and asks for conclusions, disagreements and to-dos.

```text
/quote 30 rework the plan based on this discussion
/summary
```

**Stop, or interrupt.** Press Stop on the card or send `/stop`. Messages sent while a run is going are queued (except for a resident `claude`, see above) and merged into the next run; the queue is kept in the local database, so a restart does not lose it and the messages are handled after it (ones queued for more than a day are dropped). To have it drop the current run and handle the new message now, press 停下当前, 先处理这条 (stop the current run, handle this one first) on the queued-message notice; 全部停止 (stop all) also drops the queued messages.

**Two conversations do not change one repo at the same time.** While a run of one conversation is going in a git repo (a directory, outside git), a message from another conversation that would run in the same repo is queued; its notice says what it waits for, and it starts when that run ends. Press 不等了, 直接跑 (don't wait, run now) to skip the wait. Conversations in `/mode plan` only read, so they neither wait nor block; claude and codex running side by side in one conversation do not wait for each other either. `WB_CWD_LOCK=off` turns this off.

**Get the outputs back.** Files created or changed in the working directory during the run (up to 20 MB each, at most 3) are listed on the final card, one per row. A file is only uploaded when you press the Send button next to it.

**Post while a run is going.** `claude` runs started by an owner are told about `wb-bot send`: halfway through, the agent can run `wb-bot send "tests pass, moving on to the docs"` or `wb-bot send --file /abs/path/chart.png`, and the text or file is posted under the message that started the run. The command only works inside a run the bot started, only reaches that run's conversation, and is capped at 30 messages a run.

**Approve risky actions.** When the agent is about to push to the main branch, change or read environment variables, upgrade an external dependency, or delete files outside the working directory, an approval card pops up in Feishu. Approve to continue; deny to end the run. If nobody answers, the four kinds are denied after 10, 30, 60 and 10 minutes respectively.

![Approval card titled 'about to push to main', with the run, directory, command, time left, and Approve / Deny / Reassign buttons](docs/images/approval.en.svg)

*The approval card only covers these four kinds of action; other commands run without asking, see [Limitations](#limitations).*

**Answer the agent's questions.** When `claude` wants to ask before going on (its AskUserQuestion tool), a question card appears under the run card: one button per option when there is a single single-choice question, otherwise dropdowns with an "other" text box. Pressing an option, submitting the form, or simply replying in the thread answers it, and `claude` carries on with the same run. If nobody answers in 30 minutes, it writes the questions into its reply and ends the run.

**Let `codex` ask too (experimental).** Add `WB_CODEX_TRANSPORT=app-server` to the config and `codex` runs through `codex app-server`: its questions (the `request_user_input` tool) pop up as question cards too, and commands and changes it wants to run outside its sandbox go through the approval card's rules; `/mode` and `/effort` (`none` to `xhigh`) apply to it as well. Note that the default `auto` runs it without a sandbox in this mode, more open than `codex exec`; the approval card still stops the four kinds of actions. Unset, nothing changes.

**Ask in cloud-doc comments.** @ the bot in a comment on a doc, docx or sheet, and the answer goes into the same comment thread.

**Upgrade.** If the bot was installed with `npm i -g`, `wb-bot upgrade` looks up the latest version on npm, installs it once you confirm, and restarts the service after the running tasks end; `--check` only looks, `--yes` skips the question. In Feishu, owners send `/upgrade` to see the current and latest versions, and `/upgrade now` to install and restart when idle. The bot checks for a new version once a day and, when there is one, tells each owner once in a private message; `/status` and `wb-bot doctor` show it too. `WB_UPDATE_CHECK=0` turns the check off.

Common commands:

| Command | What it does |
|---|---|
| `/help` | list commands |
| `/whoami` | your open_id, for `WB_ALLOWED_OPEN_IDS` |
| `/list-agents` | available agents and their capabilities |
| `/use <agent>` | switch the agent for this session |
| `/cwd <path or alias>` | switch the working directory |
| `/stop` | stop the task running in this session |
| `/reset-context` | clear this session's context (without archiving it) |
| `/mode [plan\|ask\|edits\|auto\|default]` | in this conversation, should the agent only plan, ask before each step, or just make changes (`ask` / `edits` need `claude` running in tmux) |
| `/new [name]` | archive the current session and start a new one |
| `/new --carry [name]` | the same, and the new session starts from a summary of the old one |
| `/sessions` | list archived sessions; `/sessions rm <name>` deletes one |
| `/switch <name or number>` | go back to an archived session |
| `/fork [name]` | continue on a copy of the session, archiving the original (`claude`) |
| `/rewind [N]` | drop the last N messages and continue from before them; without N, list the recent ones (`claude`) |
| `/btw <question>` | ask with the context, read-only, without interrupting the run or adding to the session (`claude`) |
| `/idlecompact [minutes\|off]` | `/compact` after the conversation has been idle that long (`claude`) |
| `/model [name\|default]` | the model of this conversation (`claude` and `codex`) |
| `/effort [level\|default]` | `claude`'s reasoning effort in this conversation |
| `/worktree [new\|list\|remove]` | give this conversation its own git worktree and branch |
| `/quote [N] [instruction]` / `/summary` | hand the topic's recent messages to the agent / have it summarize them |
| `/upgrade [now]` | see or install a new version |
| `/adopt [all\|session id]` | take over a `claude` running in your tmux, or continue a Claude Code session from your computer (`all`: from any directory), and get the command to go back to it there |
| `/detach` | let go of the `claude` taken over with `/adopt`; it runs on on the computer |
| `/keys` | press keys in the terminal of this conversation's `claude` (compact layout for confirmation/menu prompts, with a button to expand all keys), to answer a picker or dialog it opened there (resident `claude`, owners only) |
| `/send-now [text]` | send `Ctrl+X Ctrl+S` to a running resident `claude` so it moves a long command to the background and absorbs queued or inline input right away (resident `claude`, owners only) |
| `/cron add <time> <prompt>` | add a scheduled task; `/cron once` runs once, `--if '<command>'` checks first; manage with `/cron list`, `run`, `pause`, `resume`, `rm <number>` |
| `/status` | tasks that are running and live resident `claude` terminals |
| `/resident [list\|close <id\|idle>]` | list live resident `claude` terminals or close one / all idle ones (owners only) |
| `/tasks [N]` | recent tasks |
| `/health` | connection, database and other status |

## Configuration

The config file is `~/.weaverbird/configs/.env.<bot id>`. `wb-bot init` writes it; you can edit it afterwards. The ones you are most likely to touch:

| Variable | Default | What it does |
|---|---|---|
| `LARK_APP_ID` / `LARK_APP_SECRET` | none | Feishu app credentials, required |
| `WB_ALLOWED_OPEN_IDS` | none (no restriction) | open_ids of the people allowed to use the bot, comma-separated |
| `WB_OWNER_OPEN_IDS` | none (everyone who can use the bot owns it) | open_ids of the bot's owners, comma-separated; everyone else is a guest whose agent only reads, see [Limitations](#limitations) |
| `WB_DEFAULT_CWD` | the directory the bot was started in, if `/cwd` allows it | working directory for sessions that have not set `/cwd` |
| `WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` | `claude` / `codex` | the command actually run; may include arguments, e.g. `claude --model sonnet` |
| `WB_ACP_AGENTS` | none | ACP agents to add, `id=command args`, semicolon-separated; ids use lowercase letters, digits and `-`, and cannot be `claude-code` / `codex` |
| `WB_ACP_ENV` | none | extra environment variable names passed to ACP agents, comma-separated, e.g. `OPENROUTER_API_KEY` |
| `AGENT_ALLOWED` | the agents `init` found | allowed agents, comma-separated |
| `WB_CLAUDE_CONSENT_LEVEL` | `auto` | permission mode for `claude`, see [Limitations](#limitations) |
| `WB_GROUP_REPLY_IN_THREAD` | on | `0` makes plain group messages get a quoted reply instead of a thread |
| `WB_DATA_DIR` | `~/.weaverbird` | where the database, logs and attachment cache live |
| `WB_ASR_BASE_URL` | none (no transcription) | OpenAI-compatible transcription endpoint, e.g. `https://api.openai.com/v1` |
| `WB_ASR_API_KEY` / `WB_ASR_MODEL` / `WB_ASR_LANGUAGE` | none / `whisper-1` / none | its key, model and language |
| `WB_UPDATE_CHECK` | on | `0` turns the new-version check off |
| `WB_CLAUDE_BACKEND` | none (keeps running in tmux) | `print` runs `claude -p` once per message; so does a machine without tmux |
| `WB_RESIDENT_MAX` / `WB_RESIDENT_IDLE_MINUTES` | `8` / `120` | how many `claude`s stay open at once, and after how many idle minutes one is closed |
| `WB_RESIDENT_SELFCHECK` | on | `0` keeps the bot from running the resident self-check by itself when it meets a new `claude` version |
| `WB_TMUX_BIN` | `tmux` | the tmux command; an absolute path when it is not on PATH |
| `WB_TERMINAL` | on | `0` turns the web terminal off, and the run card has no 看终端 button |
| `WB_TERMINAL_HOST` / `WB_TERMINAL_PORT` | `127.0.0.1` / `7690` | where the web terminal listens; `0.0.0.0` opens it to the local network |
| `WB_TERMINAL_URL` | none | the address links use, for example `https://mac.example:8443` behind a reverse proxy |
| `WB_CODEX_TRANSPORT` | none (`codex exec`) | `app-server` runs `codex` through `codex app-server`, so it can ask and `/mode` applies (experimental) |

ACP agents get an allowlisted environment: basics such as `PATH` and `HOME`, the usual model credentials (`ANTHROPIC_*`, `OPENAI_*`, `GEMINI_API_KEY`, `GOOGLE_*` and so on), and the names in `WB_ACP_ENV`. Names starting with `WB_`, `LARK_` or `FEISHU_` are not passed even if listed in `WB_ACP_ENV`.

To replace the weaverbird in the card header with your own image, put `claude-code.png` and `codex.png` (ACP agents use their id as the file name; `.jpg` / `.webp` also work, up to 1 MB) in `~/.weaverbird/configs/icons/` and restart the bot. An ACP agent without an image gets a weaverbird in one of a few colours, picked by its id.

The full list is in [`apps/wb-bot/README.md`](apps/wb-bot/README.md) and [`apps/wb-bot/.env.example`](apps/wb-bot/.env.example).

To run several bots on one computer (say one on `claude` and one on `codex`), use `wb-bot-multi`; see [`docs/guides/multi-bot-setup.md`](docs/guides/multi-bot-setup.md). To debug an agent in the terminal without Feishu, use `wb-cli`; see [`docs/guides/cli-debugging.md`](docs/guides/cli-debugging.md).

## Limitations

- **Without `WB_ALLOWED_OPEN_IDS`, anyone who can message the bot can use your computer.** Once it is set, messages, button presses and doc-comment mentions from anyone else are ignored; until then, anyone who can DM the bot or @ it in a group can make the agent run commands on your machine. Also limit the Feishu app's Availability to yourself or people you trust.
- **Guests only read, but they can read what the agent can.** With `WB_OWNER_OPEN_IDS` set, people on the allowlist who are not owners are guests. Their runs use plan mode for `claude` and ACP agents and the read-only sandbox for `codex`; flags in `WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` that loosen permissions are dropped for them; the card says 「你不是这个机器人的主人, agent 只读不改」 (you are not the owner, the agent only reads). Commands that reach other conversations or this computer's settings, such as `/cwd`, `/mode`, `/cron`, `/adopt`, `/status`, `/stop-all` and `/logs`, only get 「这个命令只有机器人的主人能用」 (only the owner can use this). Read-only stops writes, not reads: a guest can ask about the code in the working directory, and may get the agent to read other files it can reach on this computer. Keep only people you trust on the allowlist. With more than one person on it and no `WB_OWNER_OPEN_IDS`, the startup log and `wb-bot doctor` warn.
- **The agent does not ask before each step.** `WB_CLAUDE_CONSENT_LEVEL` defaults to `auto`, which runs `claude` with `bypassPermissions`: it reads and writes files and runs commands without stopping to ask. Only the four kinds of action above trigger an approval card, and they are matched on the command text: deletion is caught only for a plain `rm`, not `find -delete` or a delete inside a script. To have it ask before each step, send `/mode ask` in a conversation (needs `claude` running in tmux); set it to `plan-only` if you want plans without changes, or send `/mode plan` in a single conversation. `codex` runs through `codex exec` with whatever sandbox and approval settings your `codex` config has.
- **`claude` in the bot uses your own config.** It reads your `~/.claude`: CLAUDE.md, rules, skills, hooks and the rules under `permissions` all apply, and the approval-card hook is layered on top with `--plugin-dir` from Claude Code 2.1 onward (falling back to `--settings` on older versions). To keep the bot away from them, set `CLAUDE_CONFIG_DIR` to another directory in the config file.
- **An ACP agent is only gated when it asks.** The bot can only stop an ACP agent when the agent sends a permission request, so at the start of every run it switches the agent to its ask-first mode (the mode whose id is `default`, `ask` or `manual`) and judges the requests with the same rules as the approval cards. An agent without such a mode, or one that never asks, is not stopped by approval cards. The bot offers ACP agents no file, terminal or MCP services; they use their own tools. Image attachments are passed as local paths in the message. Tested with `claude-agent-acp` (continuing, `/mode plan`, approval deny and allow); Gemini CLI and OpenCode are wired by the protocol but have not been run. `codex-acp` 0.16 could not read my `~/.codex` config and did not start. The cost in the card footer is what the agent reports (shown only in USD); it may be off when a gateway swaps the model.
- **Question cards work with `claude`, and with `codex` only under `WB_CODEX_TRANSPORT=app-server`.** `codex exec` answers its questions with nothing for you, and questions from ACP agents do not get a card. The app-server route is marked experimental by `codex` itself, and its question tool is still under development (checked with codex-cli 0.142.5); it was only tried on this computer against a stand-in model API, never in Feishu. If `codex` changes the protocol the route may break; drop the setting to go back to `codex exec`. Only the person who started the run can answer; a plain text reply is used as the answer to every question.
- **A resident `claude` works by reading its session file.** When a turn ends and what the reply is both come from the session file under `~/.claude/projects`. Claude Code does not document this format; I checked it against 2.1.162. If a later version changes it, resident mode may not read replies or tell when a turn ends; then set `WB_CLAUDE_BACKEND=print` to go back to `claude -p`. Messages are typed with tmux's paste, so line breaks, `@` and `;` arrive as written. While `claude` is on a permission prompt or a picker, Enter picks the first option, so before typing the bot reads the state file `claude` writes and types nothing when it is on one; the state file is a moment behind the screen, so a prompt that comes up between the paste and the Enter can still be answered. An older `claude` does not write that state, and the bot looks at the screen for an option menu before typing instead. From tmux 3.7 the bot can tell when `claude`'s input box is ready; older versions (3.4 on Ubuntu 24.04, for example) cannot, so the bot waits until `claude` has been idle for 2 seconds; both 3.4 and 3.8 were tested. The bot answers the "trust this folder" and bypass-mode prompts `claude` shows at start, the same way `claude -p` behaves. Cloud-doc comments and `/btw` still run `claude -p`. Resident `claude`s survive a bot restart and the next message uses them; after the computer restarts they are gone, and the next message starts one with `--resume`. All of this was run locally against the real `claude` (continuing, adding messages mid-run, permission cards approved / denied / answered in the terminal, nothing typed while a permission prompt or the `/model` panel is up, the web terminal, take-over and `/detach`); it has not been tested in Feishu yet.
- **`claude` takes a `/keys` press at once.** A key answers a picker, and a permission prompt too: Enter on one approves it. That is why only owners can send `/keys` and only the sender can press. The terminal screen on the card is posted into the conversation, where everyone in a group sees it; use a direct chat when the screen has something you would not show others. A keypad card stops working when the bot restarts; send `/keys` again. There is no Ctrl+C on it: pressed twice it quits `claude`, and `/stop` is how to interrupt a turn. For a `claude` taken over with `/adopt`, the keys go to that pane in your own tmux. The compact `/keys` layouts, automatic keypad push on post-allow safety dialogs, `/send-now`, and `/resident` have only been tested locally in unit tests and against a simulated `claude` in tmux, not in Feishu yet.
- **The context share is not always shown, and subscription quota never is.** The percentage after 「上下文 45.2k」 needs the size of the window: 200k when the model was named with `/model`, `--model` in `WB_CLAUDE_COMMAND` or the `ANTHROPIC_MODEL` variable, 1M when the model name ends in `[1m]` or the context is already past 200k. When `claude` or a wrapper script picks the model it may be either, and only the token count is shown. How much of the 5-hour and 7-day subscription quota is left is not on the card; when it runs out, the card says 「⏳ 额度用完了」 (out of quota) above what `claude` printed, which has the reset time when there is one. Turns run with `claude -p` have no context item.
- **Command names are checked against the terminal screen.** The bot knows the list as `claude` 2.1.162 draws it; when it cannot read a list, the command goes out as typed. `claude` shows no list for a command with arguments; for a mistyped one the bot puts the `Unknown command` line `claude` answers in its terminal on the card. A command `claude` does not show in its list cannot be sent alone. I have checked this against a real `claude` in tmux, not in Feishu.

- **The resident self-check covers the installed `claude` and tmux, not the whole path.** `doctor --resident` starts `claude` with the command in `WB_CLAUDE_COMMAND` as written, in the environment of the shell you run `doctor` from, without the hooks and permission mode the bot normally adds, and without Feishu. Passing means `claude` starts in tmux, takes a pasted message and writes session records the bot can read. It does not cover permission cards, run cards, or the environment of an installed service, whose PATH and login state can differ from this shell's. The turn the bot runs by itself uses the service's environment, so it does cover PATH and login state, but still not hooks, permission cards or Feishu; it runs only when the version of `claude` changes, so upgrading tmux alone does not set it off. The self-check's `claude` runs in `<data dir>/doctor-probe`, and the first time the "trust this folder" prompt there is answered for you.
- **Anyone with a web-terminal link can watch.** The link is the credential: for 12 hours whoever has it can see this conversation's terminal, so do not forward it. On the local network it is plain HTTP, and others on the same network can capture the link and the screen; to watch from outside, put it behind your own HTTPS reverse proxy and set `WB_TERMINAL_URL`.
- **A `claude` you took over is still yours.** The bot never closes it, restarts it or changes how it was started, so `/model`, `/effort` and `/mode` do not apply to it, and `wb-bot send` and `wb-bot cron` do not work inside it. Without `wb-bot hooks install`, its permission prompts only show in the terminal on the computer, and Feishu keeps waiting. Once the pane is closed, the next message continues the session in a `claude` of the bot's own; a session with no message in it yet cannot be continued and fails with "no conversation found".
- **`/adopt` moves the conversation to the session's directory.** Claude Code finds a session by its directory, so adopting a session from another directory switches this conversation's `/cwd` there, unless it is a protected one such as `/etc` or `~/.ssh`. After adopting, the computer and Feishu share one session, so don't use both at the same time; the card warns when the session was written in the last 2 minutes and may still be open.
- **Scheduled tasks only fire while the bot is running.** Times missed while the computer sleeps or the bot is stopped are not made up; if the previous run is still going, the run is skipped and `/cron list` shows 「上一轮没跑完, 跳过」 (previous run not finished, skipped). Each person can have up to 20 tasks, prompts are at most 2000 characters and cannot start with `/`. With `WB_ALLOWED_OPEN_IDS` set, tasks whose owner is no longer on the list are paused. One-shot tasks are the exception: one missed while the bot was down runs once after it starts. `--if` commands run with `/bin/sh -c`; on timeout the whole process group is killed, though now and then the shell itself runs a few more lines. A timeout always counts as "not met".
- **Fork, rewind, `/btw` and idle compaction work with `claude` only.** `/rewind` reads the session file under `~/.claude/projects` on this computer and cannot rewind without it. Neither `/btw` answers nor idle-compaction timers survive a bot restart: a `/btw` card still running at the restart is not recovered, and a compaction not yet due does not happen.
- **Voice transcription and `/quote` were only tested against stand-ins.** Transcription sends OpenAI's `/audio/transcriptions` request; a service with another format fails (the run still starts, without text). In groups, `/quote` needs the app's 「获取群组中所有消息」 (read all messages in groups) permission; the bot's own run cards may show up as `[interactive card]` in the quoted history.
- **`wb-bot upgrade` handles global npm installs only.** Run from source, it refuses and tells you how to update. A real `npm i -g` plus service restart has only run with stand-ins in unit tests.
- **The agent works on the computer the bot runs on.** If that computer sleeps or loses the network, the bot stops responding; it reconnects when the network is back.
- **The background service is macOS and Linux only.** `wb-bot service install` creates a launchd agent or a systemd user unit that starts at login; on Linux, run `loginctl enable-linger $USER` if it should run while you are logged out. On Windows you need another supervisor.
- **Buttons on old cards are kept for 7 days.** After that they report that they have expired; send a new message instead.
- **This is a personal tool.** Config keys and commands may change between versions. End-to-end Feishu testing has been manual, on my own computer and Feishu tenant.

## Troubleshooting

| Symptom | Cause | What to do |
|---|---|---|
| The bot never responds | persistent connection not enabled, `im.message.receive_v1` not subscribed, changes not published as a new version, or you are outside the app's Availability | go through "Create the Feishu app" again and publish |
| The card says 「agent 命令没能启动」 (the agent command did not start) or `command not found` | `claude` / `codex` is not on the PATH of the shell that started the bot | run `claude --version` in that terminal; if you use a wrapper, check `WB_CLAUDE_COMMAND` |
| The card says the model is not allowed (403 model not allowed), while `claude` works in your terminal | the bot's environment is passed to the agent; starting it from another Claude Code session or a shell with `ANTHROPIC_MODEL` set carries those model settings over | start the bot from a clean terminal, or put `--model` in `WB_CLAUDE_COMMAND` |
| The card says 「agent 进程异常退出 (退出码 1)」 (exited with code 1), and 「详细输出」 (details) shows something like "could not open a TTY" | `WB_CLAUDE_COMMAND` is a wrapper that wants input (say, a model picker), and the bot has no terminal | pass everything on the command line, e.g. `WB_CLAUDE_COMMAND="my-claude --model <model>"` |
| An ACP agent's card says 「agent 要求先登录」 (the agent wants you to log in) | the agent is not logged in, or the credential variable it needs was not passed | log in to the agent once in a terminal; for an API key, add its name to `WB_ACP_ENV`; if the credentials come from a wrapper (like the ones used in `WB_CLAUDE_COMMAND`), write a script that sets them and `exec`s the agent, and put that script in `WB_ACP_AGENTS` |
| An ACP agent's card says "agent closed its output" followed by an error line | the agent exited right after starting; the line is the last line of its stderr | fix what that line says; running the `WB_ACP_AGENTS` command in a terminal shows it too |
| The bot replies that you are not on its list (你不在这个机器人的使用名单里) | `WB_ALLOWED_OPEN_IDS` is set and the sender is not in it | add the open_id from that reply to the config file and restart the bot; for a service, run `wb-bot service restart` |
| No response after installing the service | the service failed to start | check `wb-bot service status` and `~/.weaverbird/logs/<bot id>/service.err.log` |
| The card says 「claude 现在不在等输入」 (claude is not waiting for input) or 「claude 没有收下这条消息」 (claude did not take the message), followed by a few lines of the screen | the resident `claude` is stuck on a prompt or an error screen | press 看终端 or run `tmux -L wb-<bot id> attach` on the computer to see where; if you cannot clear it, send `/reset-context` or set `WB_CLAUDE_BACKEND=print` |
| The card says 「claude 正在等一个确认 (权限或选择框), 没有发出这条消息」 (claude is waiting for a confirmation, the message was not sent) | the resident `claude` is on a permission prompt or a picker, where typing would pick one of its options | approve or deny on the permission card, or answer in the terminal (看终端, or `tmux -L wb-<bot id> attach` on the computer), then send the message again |
| The run card says 「⏸ claude 在终端里等一个答复」 (claude is waiting for an answer in its terminal) | the resident `claude` opened a picker, a panel or a prompt in its terminal that has no card | an owner sends `/keys` and answers with the key buttons, or answers on the computer with `tmux -L wb-<bot id> attach`; press Stop to give up on the turn |
| The card says 「claude 没有 /xxx 这条命令, 没有发出」 (claude has no command /xxx, it was not sent) | neither the bot nor `claude` has the `/` command you sent; on Enter in the terminal, `claude` would run the first command of its list instead | send one of the near commands the card lists; for a bot command, check the spelling with `/help` |
| The card says 「claude 没启动起来: 停在登录页」 (claude did not start: it stopped at the login page; or the theme, security-notes or API-key page) | `claude` is not logged in, or has never run in this environment; a person has to answer these pages, and the bot does not | on this computer, run `claude` once in a terminal with the command in `WB_CLAUDE_COMMAND`, finish the login and first-run pages, then press Retry; `wb-bot doctor --resident` reproduces it and shows the screen |
| The card says 「⏳ 额度用完了, 这一轮没有跑完」 (out of quota, the turn did not finish) | the subscription quota or credit ran out; the card quotes `claude` | wait for the quota to come back (at the reset time, when the quote gives one) and press Retry, or switch models with `/model` |
| The card says 「claude 没有登录, 或者凭证失效了」 (claude is not logged in, or its credentials expired) | the API refused the resident `claude` | run `claude` in a terminal on this computer, log in again with `/login`, then press Retry |
| The card says 「上下文太长, claude 接不下去了」 (the context is too long for claude to go on) | the session no longer fits the model's context window | send `/compact` and then the message again, or press New session |
| The reply ends with 「中途发来的 N 条消息没有等到 claude 的答复」 (N messages sent mid-run got no answer) | a message added mid-run was typed into the terminal and `claude` had not taken it 12 seconds after it went idle | check whether the reply covers it; if not, send it again |
| No 看终端 button on the run card | tmux is missing, `WB_CLAUDE_BACKEND=print` or `WB_TERMINAL=0` is set, or the port is taken | `wb-bot doctor` reports on tmux; a taken port shows as `web terminal could not listen` in the startup log, so pick another `WB_TERMINAL_PORT` |

`wb-bot doctor --bot <id>` finds most config problems, and with `--resident` it also starts a `claude` and runs one turn; for a running bot, send `/health` in Feishu.

## Run from source

```bash
git clone https://github.com/zyaochen/weaverbird.git
cd weaverbird
npm install
npm run wb-bot:dev -- init       # same as wb-bot init
npm run wb-bot:dev -- --bot default
```

Checks after a code change: `npm run build && npm run typecheck && npm test`. Design choices are in [`docs/product-strategy.md`](docs/product-strategy.md); how agents plug in is in [`docs/topics/agent-adapter.md`](docs/topics/agent-adapter.md).

## License

MIT, see [LICENSE](LICENSE).
