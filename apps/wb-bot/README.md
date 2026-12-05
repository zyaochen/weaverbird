# wb-bot

wb-bot 是 Weaverbird 的飞书机器人进程，用来收飞书消息、在本机启动 claude-code、codex 或 ACP agent，把过程和结果更新成卡片。本文是给自己部署和改代码时查的参考，面向使用的说明见仓库根目录的 [README](../../README.md)。

## Quickstart

首次需配置飞书自建应用 (约 10-15 分钟), 已有 LARK_APP_ID/SECRET 凭证者约 30 秒。

```bash
npm install
cp apps/wb-bot/.env.example apps/wb-bot/.env
npm run wb-bot:dev
```

在 `.env` 里至少填：`LARK_APP_ID`、`LARK_APP_SECRET`，并按你的运行环境选择 agent 凭证来源；如果日常使用的是包装命令，可额外设置 `WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND`（例如 `claude-w` / `codex-w`）。

### 用 init / doctor 生成和检查配置

不想手改 `.env` 时，可以让 wb-bot 问答式生成配置：

```bash
npm run wb-bot:dev -- init --bot mybot     # 生成 ~/.weaverbird/configs/.env.mybot
npm run wb-bot:dev -- doctor --bot mybot   # 自检
npm run wb-bot:dev -- --bot mybot          # 用这份配置启动
```

- `init` 依次问 bot id、App ID、App Secret（不回显）、agent 默认工作目录、claude / codex 命令、claude 权限模式（`auto` / `plan-only`）、允许使用的人的 open_id（可留空）；会在 PATH 上探测两个命令，只把找得到的写进 `AGENT_ALLOWED`。文件权限 600；目标文件已存在时要加 `--force` 才覆盖。只能在交互式终端里运行。
- `doctor` 逐项输出 ✅ / ⚠️ / ❌：Node ≥ 22、配置文件能通过校验、用 App ID / Secret 实际取一次 bot 信息、应用已开通的权限（读 `application/v6/scopes`，缺必需权限是 ❌，读不到是 ⚠️）、agent 命令在 PATH 上、默认工作目录合法、`WB_ALLOWED_OPEN_IDS`（没设是 ⚠️）、数据目录（默认 `~/.weaverbird`，`WB_DATA_DIR` 可改）可写且 better-sqlite3 可用（换过 Node 主版本时给出重装命令）。最后一行是通过 / 提醒 / 失败的计数，有 ❌ 时退出码为 1。
- 事件订阅没有接口可查，`init` 结束时打印下面「飞书平台配置」的清单，需要你在开放平台上自己核对；`doctor` 只在权限没有确认齐全时打印这份清单。
- 配置目录默认 `~/.weaverbird/configs/`，可用 `WB_CONFIG_DIR` 改；不带 `--bot` 时仍读 `apps/wb-bot/.env` 和环境变量。配置文件里其他 `WB_*` 变量（如 `WB_ALLOWED_OPEN_IDS`、`WB_GROUP_REPLY_IN_THREAD`、`WB_DATA_DIR`）启动时原样生效。

### 限制谁能用

`WB_ALLOWED_OPEN_IDS` 填逗号分隔的 open_id。设了以后，名单外的人发消息、点卡片按钮、在云文档评论里 @bot 都不处理；发消息的人每 10 分钟最多收到一次提示，提示里带他自己的 open_id。不设时任何能给 bot 发消息的人都能让 agent 在这台电脑上执行命令，启动日志和 `doctor` 都会提醒。自己的 open_id 用 `/whoami` 查。

`WB_OWNER_OPEN_IDS` 填主人的 open_id（逗号分隔，格式同上，填错启动即报错）。设了以后，bot 响应的人里不是主人的是访客：

- 访客的 run 一律 `plan-only`：claude-code 和 ACP agent 走 plan 模式；codex 加 `-c sandbox_mode="read-only"`（新会话插在 `exec` 后，续接插在 `exec resume` 后）。`WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` 里的 `--dangerously-skip-permissions`、`--dangerously-bypass-approvals-and-sandbox`、`--full-auto`、`--yolo`、`--permission-mode`、`--sandbox` / `-s` 对访客的 run 去掉。运行卡顶部提示「你不是这个机器人的主人, agent 只读不改」。
- 访客发 `/status`、`/stop-all`、`/logs`、`/health`、`/tasks`、`/queue-metrics`、`/wb`、`/list-bots`、`/cwd`、`/cwd-add`、`/cwd-list`、`/cwd-rm`、`/mode`、`/cron`、`/adopt`（含卡片上的「接上」「接管」）、`/detach` 只回「这个命令只有机器人的主人能用」。`/new`、`/switch`、`/use`、`/stop` 这类只动自己对话的命令照常。
- 只读拦写不拦读：plan 模式和只读沙箱下 agent 仍能读它读得到的文件。
- 不设时 bot 响应的人都是主人，行为和以前一样；`WB_ALLOWED_OPEN_IDS` 里不止一个人又没设它时，启动日志和 `doctor` 提醒。`doctor` 也会指出主人都不在使用名单里的情况。

### 装成后台服务

```bash
wb-bot service install --bot mybot     # macOS: ~/Library/LaunchAgents/com.weaverbird.wb-bot.mybot.plist
wb-bot service status --bot mybot      # Linux: ~/.config/systemd/user/wb-bot-mybot.service
wb-bot service restart --bot mybot     # 等在跑的任务结束再重启; --now 立即重启
wb-bot service uninstall --bot mybot
```

- 只支持编译后的版本（npm 安装，或 `npm run build` 之后从 `dist/` 运行）；源码运行用 `deploy/launchd` 模板。
- 服务登录后自动启动、退出后自动拉起。只从当前 shell 带过去 `PATH`、`LANG`、`WB_CONFIG_DIR`、`WB_DATA_DIR`，`ANTHROPIC_*` 之类的模型设置不会带进去。
- stdout 丢弃，stderr（启动失败的原因）写到 `<数据目录>/logs/<bot id>/service.err.log`；运行日志照旧在 `logs/<bot id>/` 下（按天轮转）。
- `service restart` 在数据目录的 `service/<bot id>/` 下放一个重启请求。bot 看到后，新消息一律排队不开跑，等正在跑的任务（含等审批、等回答的）都结束就退出，由 launchd / systemd 拉起新进程；命令行一直跟到新进程起来，打印新 pid。默认最多等 30 分钟（`--timeout <分钟>`），到时没等到就不重启，排着的消息照常开跑；等的过程中 Ctrl-C 取消，效果相同。0.3.0 之前的 bot 不认这个请求，命令等 15 秒没回应就提示改用 `--now`。
- `service restart --now`、重新 `install` 和停掉服务会先停掉正在跑的任务（卡片显示 `stopped because wb-bot shut down …`）。排队的消息不受影响：它们存在 `wb-bot.db` 的 `follow_up` 表里，bot 起来后接着处理；排了超过一天，或者对应的 agent 已经不在配置里的，不再处理，排队提示卡上会写明。
- 改了 PATH 后重新 `install`；`--dry-run` 只打印将要写的文件。Linux 上想在没登录时也运行，执行 `loginctl enable-linger $USER`。

## 飞书平台配置 (6 步)

1. 创建企业自建应用。
2. 启用机器人能力并设置名称/头像。
3. 在事件与回调里选择"长连接接收事件"。
4. 订阅 `im.message.receive_v1` 和 `card.action.trigger`。
5. 在权限管理里添加 `im:message.p2p_msg:readonly`（收单聊消息）、`im:message.group_at_msg:readonly`（收群里 @ bot 的消息）、`im:message:send_as_bot`（以机器人身份发消息）、`im:resource`（下载图片和文件），然后发布版本。老应用里的 `im:message` 也算数。
6. 运行 `npm run wb-bot:dev` 后，在飞书 DM 发 `/list-agents` 确认卡片能显示 agent 能力摘要。

以下是可选项，缺了只影响对应功能，bot 照常工作：

| 功能 | 需要的权限 / 事件 | 缺了会怎样 |
|---|---|---|
| 运行卡流式输出（打字机效果） | 权限 `cardkit:card:write` | 自动退回整卡更新（每 800ms 刷一次），日志里有 `cardkit create failed` |
| `WB_GROUP_REPLY_IN_THREAD=0` 时识别话题群 | 权限 `im:chat:readonly` | 话题群判定失败按普通群回复；已在话题里的消息不受影响。默认所有群消息都回进话题，不需要这个权限 |
| `/require-mention off` 后不 @ 也响应 | 权限 `im:message.group_msg`（敏感权限，需管理员审批） | 飞书只推送 @bot 的消息，开关形同未关 |
| 撤回排队中的消息 | 事件 `im.message.recalled_v1` | 撤回的消息仍会在上一轮结束后被处理 |
| 云文档评论里 @bot | 事件 `drive.notice.comment_add_v1` + 权限 `drive:drive`，bot 需对文档有评论权限 | 收不到评论事件 |
| 合并转发里显示发送人名字 | 权限 `contact:user.base:readonly` | 发送人显示为 open_id |

## 与飞书的交互

- **输入**：文本、富文本（post）、图片、文件、音视频、合并转发都会解析；图片和文件下载到 `<dataDir>/media/`；codex 通过 `--image` 接收图片，claude 与其余附件以本地路径写进输入，由 agent 自己打开。引用回复会把被引用的消息作为 `> 引用消息` 放在输入前面。消息里 @ 了别人时，输入末尾附一段「提到的人」列出名字和 open_id，agent 可以拿去用飞书工具查人（bot 自己和 `/` 命令不附）。
- **回执**：开始处理的消息会被打上「敲键盘」表情，结束后撤掉；缺表情权限时只记日志。
- **连发合并**：同一会话 600ms 内的连发合并成一次（`/` 开头的命令不等）。运行中再发的消息排队，卡片上显示排队数，本轮结束后合并成下一轮；队列存在数据库里，重启不丢。排队提示卡上有两个按钮：「停下当前, 先处理这条」停掉正在跑的这轮、保留队列，排队消息随即开始；「全部停止」连排队消息一起丢掉（运行卡上的「停止」和 `/stop` 也是这样）。只有发这条消息的人能点。
- **同仓库排队**：不同对话的任务要在同一个地方写文件时串行。「同一个地方」是 cwd 所在的 git 仓库根目录（从 cwd 的 realpath 往上找最近一个有 `.git` 的目录，worktree 和 submodule 的 `.git` 文件也算；不在 git 里就是 cwd 本身。不起 git 子进程），所以同一仓库的不同子目录也算。后来的消息进排队（同样存库、重启不丢），提示卡写「另一个对话正在 … 里跑任务」，带「不等了, 直接跑」按钮（只认发消息的人）；前一个任务结束时，先接它自己对话的排队消息，再放行等它的其他对话。plan 模式（`/mode plan` 或 `WB_CLAUDE_CONSENT_LEVEL=plan-only`）的 run 不拿锁也不等锁；同一对话里不同 agent 的 run 不互相等；重启后恢复的 run 仍占着它的仓库。云文档评论触发的 run 不参与。`WB_CWD_LOCK=off` 关闭。
- **运行卡**：进行中显示最近的思考、最近 3 个工具调用和阶段/耗时；结束后思考与工具收进折叠面板，页脚显示 tokens 与费用（agent 上报了才有）。正文超过约 12000 字时，后面的部分以「续 k/N」卡接着发，不切断代码块。
- **结束卡按钮**：「继续」「重试」「新会话」只有发起人能点。「继续」等于发一句 `继续`，「重试」重发原消息，「新会话」清掉这张卡所属 agent 的上下文。按钮需要的上下文存在数据库里，bot 重启后旧卡照样能点，7 天后清理。
- **产物回传**：本轮在 cwd 里新写或改过的文件（≤20MB，最多 3 个）会列在结束卡上，一行一个文件，点右边的「发送」才上传，不会自动外发。
- **无进展提醒**：一轮里 5 分钟没有正文、思考或工具事件时，运行卡状态行写出已经多少分钟没有新输出；到 15 分钟在话题里 @ 发起人提醒一次。只提醒，不重试、不停止；等审批或等回答的 run 不算。阈值由 `WB_QUIET_NOTICE_MS` 调。
- **提问卡**：claude-code 调 AskUserQuestion 时，审批钩子同一个 PreToolUse hook 把问题写到 `<dataDir>/agent-ask/`，bot 在运行卡下回复提问卡（单个单选题、选项不超过 4 个时用按钮，否则用表单：每题一个下拉框加「其他」输入框），回答（点选项、提交表单，或在这一轮的对话里直接回复文字）作为工具的 `answers` 交回 claude，这一轮接着跑。只认发起人；30 分钟没回答、或这一轮先结束，hook 拒绝这次调用并让 claude 把问题写进回复。
- **审批**：agent 准备往 main 推代码、读写环境变量、升级外部依赖、删除工作目录外的文件（`rm` 的目标在 cwd 外，含 `~`、`..`、cwd 本身和认不出的变量）时弹审批卡，超时分别是 10 / 30 / 60 / 10 分钟，超时按拒绝处理。
- **话题回复**：群里 @bot 的消息，回复默认都挂在以这条消息为根的话题里，在话题里接着说仍是同一个会话；单聊不用话题。设 `WB_GROUP_REPLY_IN_THREAD=0` 后，只有话题里的消息和话题群里的消息才回进话题，普通群消息改为引用回复。
- **云文档评论**：在 doc / docx / sheet / file 的评论里 @bot，评论线程（选中原文、之前的回复、问题）作为输入，答案以纯文本回在同一线程，整篇评论则另起一条评论。bot 不读写文档正文，agent 需要正文时自己用 lark-cli 等工具。没有停止按钮，单次最长 15 分钟。
- **连接保活**：每 15s 检查一次长连接；从睡眠醒来先等一轮；连续 3 次未连上且能访问飞书时重建连接。`/health` 显示连接状态与最近重连时间。

## 环境变量（飞书交互）

| 变量 | 默认 | 作用 |
|---|---|---|
| `WB_MESSAGE_DEBOUNCE_MS` | `600` | 连发合并的静默窗口，`0` 关闭合并 |
| `WB_MEDIA_MAX_MB` | `20` | 单个附件下载上限 |
| `WB_MEDIA_CACHE_MAX_MB` | `1024` | 附件缓存总量上限，超出按最旧淘汰 |
| `WB_CARD_STREAMING` | 开 | `0` 关闭 CardKit 流式卡，只用消息卡片整卡更新 |
| `WB_CARD_SHOW_THINKING` | 开 | `0` 不在卡片上显示思考内容 |
| `WB_DOC_COMMENTS` | 开 | `0` 不处理云文档评论事件 |
| `WB_GROUP_REPLY_IN_THREAD` | 开 | `0` 普通群消息改为引用回复，只有话题里的消息和话题群消息回进话题 |
| `WB_CWD_LOCK` | 开 | `off` 时不同对话的任务可以同时在一个仓库里跑 |
| `WB_OWNER_OPEN_IDS` | 无（都是主人） | 主人的 open_id；其他人是访客，只读，见「限制谁能用」 |
| `WB_QUIET_NOTICE_MS` | `300000` | 多久没有新输出时在运行卡上提示；话题里的提醒在它的 3 倍时 |
| `WB_AGENT_ICON_DIR` | `<配置目录>/icons` | 自定义卡片标题图标的目录，见下 |

**卡片标题图标**：运行卡标题前默认是内置的像素织布鸟头像，claude-code 橙色、codex 绿色，ACP agent 按 id 从几种配色里选一种，bot 启动时上传到飞书（需要权限 `im:resource`，上传失败时退回 emoji）。想换成自己的图，在图标目录放 `<agentId>.png`（也认 `.jpg` / `.jpeg` / `.webp`，不超过 1 MB），例如 `claude-code.png`。上传结果按应用和图片内容缓存在数据目录的 `agent-icons.json`，换图后重启即重新上传。

## 运行

```bash
npm run wb-bot:dev
```

如需显式指定 agent 命令：

```bash
WB_CLAUDE_COMMAND=claude-w WB_CODEX_COMMAND=codex-w npm run wb-bot:dev
```

## 命令

- `/use <agent>`
- `/list-agents`
- `/now`
- `/whoami` — 显示你的 open_id，填 `WB_ALLOWED_OPEN_IDS` 用
- `/reset-context`
- `/mode [plan|ask|edits|auto|default]` — 对 claude-code 和 ACP agent 生效（codex 不受影响）：`plan` 只出方案不动手，`ask`（`normal`）每次改文件、执行命令前弹权限卡，`edits`（`relaxed`）直接改文件、其他操作弹权限卡，`auto` 直接读写文件和执行命令，`default` 回到 `WB_CLAUDE_CONSENT_LEVEL`。`ask` / `edits` 只在 claude 常驻 tmux 时提供。只影响当前对话，从下一条消息开始；只能比配置更严，不能放宽（配置是 `plan-only` 时 `/mode auto` 会被拒绝）。plan 模式下运行卡顶部会提示
- `/new [名字]` — 把当前会话存档（有名字用名字，没有就用时间），开一个新会话；结束卡上的「新会话」按钮也是存档而不是丢弃
- `/new --carry [名字]` — 带摘要换会话：先在当前会话里多跑一轮，让 agent 写交接摘要（需求和约定、做过的改动、没做完的事，限 1500 字），这一轮的运行卡就是摘要；这一轮正常结束后当前会话按 `/new` 存档，再以摘要（截到 8000 字）开一个新会话，第一轮只让 agent 回「已记住」，卡片上写明旧会话的存档名。摘要那一轮失败、被停止或 bot 要重启时不开新会话。对话里有任务在跑或在排队、当前会话还没有上下文时直接回绝
- `/sessions` — 列出当前对话存档的会话（每个对话最多留 20 个，超出删最早的）；`/sessions rm <名字>` 删除
- `/switch <名字或序号>` — 切回存档的会话，连同它的 agent 和工作目录；当前会话先存档。对话里有任务在跑时不能切。和 `/reset-context` 的区别：后者直接丢弃上下文
- `/adopt [list|all|会话 id 前缀]` — 接续电脑上的 Claude Code 会话。不带参数（或 `list`）时列出当前工作目录下最近 8 个在终端里开的会话，当前目录没有时改列所有目录的；`/adopt all` 直接列所有目录的，每条标出所在目录。接上时对话的工作目录切到会话所在目录（受保护目录除外）。（会话文件里 `entrypoint` 以 `sdk-` 开头的是 `claude -p` 或 Agent SDK 跑的，比如 bot 自己和 ACP agent，不列；用 id 前缀仍可以接；从 `$CLAUDE_CONFIG_DIR` 或 `~/.claude` 的 `projects/<目录>/<会话 id>.jsonl` 读标题或第一句话），点「接上」后这个对话的 claude-code 续接 token 换成那个会话 id，当前会话按 `/new` 的方式存档，对话的工作目录切到会话所在目录；卡片上给出当前会话的 `claude --resume <id>`。2 分钟内写过的会话标出「电脑上可能还开着」。对话里有任务在跑时不能接
- `/cron add <时间> <内容>` — 定时任务。时间是 5 段 cron（分 时 日 月 星期，支持列表、区间、步长、英文月份和星期名）或 `@hourly` / `@daily` / `@weekly` / `@monthly`，按本机时区。每个任务一条独立会话（作用域 `cron:<编号>`），登记时继承当前对话的 agent、工作目录和 `/mode`；到点先在原对话发「⏰ 定时任务」消息，运行卡挂在它下面，回复这条消息就是接着任务的会话。`/cron list`、`/cron run <编号>`（立刻跑一次）、`/cron pause|resume <编号>`、`/cron rm <编号>`（连同会话一起删）。调度器每 20 秒检查一次，同一分钟至多触发一次；上一轮没跑完就跳过；bot 停着时错过的不补
- `/stop`
- `/follow` — 当前 thread 有 active run 时，完成后额外推一条通知
- `/status` — 本 bot active run 摘要；Captain 启用时显示跨 bot 汇总
- `/stop-all` — 本 bot 所有 active run；Captain 启用时跨 bot 派发 stop
- `/logs [tail=N]` — 本 bot 最近日志
- `/health` — 本 bot 控制面健康；Captain 启用时附带其它 bot 心跳状态
- `/tasks [N] [<agentId>]` — 本 bot 任务历史
- `/queue-metrics` — 当前 session 队列指标
- `/list-bots` — single-bot 下返回退化视图；Captain 启用时列出全部 bot
- `/cwd <abs-or-alias>` — 默认允许 `~/projects`, `~/code`, `~/work`, `/tmp` 前缀; 其他目录 (含 `~/dev`, `~/Desktop` 等) 需先 `/cwd-add <prefix>` 添加
- `/cwd-add <name> <abs-path>`
- `/cwd-list`
- `/cwd-rm <name>`
- `/require-mention [on|off]` — 查看 / 修改本群是否必须 @bot 才响应；修改仅限群主、群管理员和 `WB_REVERSE_AT_ADMIN_OPEN_IDS` 白名单
- `/help`

说明：`/help` 会按模式收紧展示面。single-bot 默认不主动暴露 Captain 分组，但命令路由本身仍有 single-bot degrade 行为。

## claude 常驻 tmux（WB_CLAUDE_BACKEND）

默认每个对话一个常驻的 claude，跑在 bot 自己的 tmux 服务器 `tmux -L wb-<botId>`（配置文件 `<数据目录>/resident/<botId>/tmux.conf`）里，会话名 `wb-<对话 key>`，key 是 `sha256(botId, open_id, thread)` 的前 12 位。每一轮仍由 wb-runner 启动，子进程换成 `packages/core/src/resident/resident-turn-main.ts`：

1. 找这个对话的 claude：登记文件 `<数据目录>/resident/<botId>/<key>.json` 里有、进程还在、启动参数（命令行和 `ANTHROPIC_MODEL` / `ANTHROPIC_BASE_URL` / `CLAUDE_CONFIG_DIR` 的哈希）没变、会话 id 等于续接 token 就复用；否则关掉重起（`--session-id <新 uuid>`，或 `--resume <token>`，`/fork` `/rewind` 再加 `--fork-session [--resume-session-at]`）。启动时的信任目录和 bypass 确认框按键回答；`~/.claude/sessions/<pid>.json` 写出来、tmux 的 `bracket_paste_flag` 打开后才算就绪。
2. 记下会话文件 `~/.claude/projects/<目录>/<会话 id>.jsonl` 的长度，用 bracketed paste 打进消息，再按 Enter；会话文件里出现这条 `user` 记录（或 claude 忙时的 `enqueue`）算收下，3 秒没收下补按 Enter，最多 3 次，20 秒仍没收下报错。
3. 从那个长度往后读，assistant 的 text / thinking / tool_use 和 user 的 tool_result 转成卡片事件；非 sidechain 的 `turn_duration` 之后再读 1 秒（claude 偶尔把最后一段文字写在它后面）就结束。`[Request interrupted by user]` 是被打断，`isApiErrorMessage` 是出错；没有 `turn_duration` 的本地命令按「claude 空闲 3 秒」结束。
4. 运行中再来的消息先写进 `<key>.ahead.ndjson` 再打进 claude，这一轮读到 claude 把它们都处理完才结束。claude 在忙别的（终端里打的一轮、`/compact`）时打进去的消息，在 claude 真正开始处理它之前的内容都不算这一轮的。
5. `/stop`（SIGTERM）发 Esc，并标记输入框可能留着没发出的消息，下一轮先按 Ctrl+C 清掉。

hook 和 `wb-bot send` 拿到的是 claude 启动那一轮的环境变量；它们读 `WB_RESIDENT_FILE` 指向的登记文件，换成正在跑的那一轮的 run id 和卡片。没有 run 在跑时（后台任务汇报、终端里打的一轮），bot 每 2 秒从上一轮读到的位置接着读会话文件，一轮结束就发一张卡到这个对话。

**权限卡**：`--settings` 注入的 hook 也挂在 `PermissionRequest` 上。claude 在常驻的 `normal` / `relaxed` 下不带 `--dangerously-skip-permissions`，要确认时 hook 建一条 `toolPermission` 审批（超时 15 分钟），卡片批准就回 `allow`，拒绝或超时回 `deny`，这一轮继续；plan 模式直接回 `deny`。hook 等待时每秒看会话文件，那次工具调用有了结果（在终端里答了）就退出，bot 发现 hook 进程没了就把卡作废。

**网页终端**：`apps/wb-bot/src/terminal/server.ts`，Node http，`/t/<key>?e=<过期毫秒>&s=<HMAC>` 出页面，`/t/<key>/stream?…` 是 SSE，每 0.4 秒 `capture-pane -e`，画面变了才推。HMAC 密钥在 `<数据目录>/terminal/secret`（600）。

**接管**：`/adopt` 用 `tmux list-panes -a`（用户默认的 tmux 服务器）找跑着 claude 的窗格，接管时登记窗格 id 和服务器的 socket 路径，之后这个对话的每一轮打进那个窗格，不起也不关 claude。窗格没了，或对话换到别的会话，下一轮回到 bot 自己的 claude。`wb-bot hooks install` 往 `~/.claude/settings.json` 加的 hook 是 `apps/wb-bot/src/cli/claude-hook-main.ts`：按 `session_id` 找登记里被接管的记录，有 run 在跑时走上面同一套逻辑，否则什么都不输出。

`WB_CLAUDE_BACKEND=print` 或没装 tmux 时，每条消息照旧跑一次 `claude -p`。

| 变量 | 默认 | 作用 |
|---|---|---|
| `WB_CLAUDE_BACKEND` | 常驻 | `print` 时每条消息一次 `claude -p` |
| `WB_RESIDENT_MAX` | `8` | 最多同时常驻几个，满了关最久没用、没在跑的 |
| `WB_RESIDENT_IDLE_MINUTES` | `120` | 空闲多久关掉（接管的不关） |
| `WB_TMUX_BIN` | `tmux` | tmux 命令 |
| `WB_TERMINAL` / `WB_TERMINAL_HOST` / `WB_TERMINAL_PORT` / `WB_TERMINAL_URL` | 开 / `127.0.0.1` / `7690` / 无 | 网页终端 |

## ACP agent（WB_ACP_AGENTS）

`WB_ACP_AGENTS="claude-acp=claude-agent-acp; gemini=gemini --acp"` 把每一项注册成一个 agent，`/use <id>` 切换。id 是小写字母、数字和 `-`，不能是 `claude-code`、`codex`、`system`；格式错了 bot 启动时直接报错。

每一轮由 wb-runner 启动 ACP 桥接进程（`packages/core/src/agent/acp-bridge-main.ts`），桥接再启动 agent，按 ACP 走 `initialize` → `session/resume`（agent 支持时）或 `session/load` → 否则 `session/new` → `session/prompt`。会话 id 就是续接 token。

- **/mode plan**：切到 agent 的 plan 模式（模式 id 或名字含 plan / read-only），并拒绝读、搜索、抓取以外的权限请求。agent 请求离开 plan 模式时，它附带的方案作为本轮回答显示。
- **审批**：其他档位下切到 agent 的 `default` / `ask` / `manual` 模式，让它每一步都发权限请求；请求转成 `Bash {command}` 或 `Write {file_path}` 交给 claude-code 同一个审批钩子，拒绝就回 `reject_once`。
- **环境变量**：基础白名单 + 常见模型凭证（`ANTHROPIC_*`、`OPENAI_*`、`GEMINI_API_KEY`、`GOOGLE_*`、`CODEX_HOME`）+ `WB_ACP_ENV` 里的名字（`WB_` / `LARK_` / `FEISHU_` 开头的会被丢掉）。
- **不提供**：文件读写、终端、MCP 服务，agent 用自己的工具。

## WB_CLAUDE_COMMAND / WB_CODEX_COMMAND

`WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` 是**本机私用** wrapper 命令名 (例: SSO 包装脚本 `claude-w`); 这是 operator-startup 阶段的本机 override, **不是 SDK 扩展点 / 不是可被外部组件组装的 wb-bot framework hook**; 留空即用系统 PATH 里的 `claude` / `codex`。

## 部署

编译后的版本用 `wb-bot service install --bot <id>`（见上面「装成后台服务」）。
源码运行用 `deploy/launchd/com.weaverbird.wb-bot.plist` 模板：先把其中的 `__NODE_BIN__` 和 `__WEAVERBIRD_ROOT__` 替换成你机器上的实际路径，然后再用 `launchctl` 加载。

环境文件示例位于 `apps/wb-bot/.env.example`。
