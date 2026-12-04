# Weaverbird

[English](README.en.md)

Weaverbird 用来在飞书里 @ 一个机器人，让你自己电脑上的 Claude Code、Codex 或其他支持 ACP 的 agent 干活；思考、工具调用和结果以卡片实时回到飞书。

它是我给自己写的个人工具：一台电脑、一个飞书应用、自己装好的 `claude` / `codex` 命令。它不托管模型，不是多人共享的服务，也不提供 SDK。

![飞书消息经长连接到你电脑上的 wb-bot，wb-bot 启动 claude 或 codex 在工作目录里干活，再把卡片更新回飞书](docs/images/how-it-works.svg)

*消息和命令都在你自己的电脑上执行，飞书只负责收发。本文的图都是示意图，卡片文字取自实际界面。*

## 快速开始

需要先准备好三样东西：

- Node 22 或更高版本；
- 已经装好并登录的 `claude` 或 `codex`，在终端里能直接运行；
- 一个飞书自建应用的 App ID 和 App Secret，创建方法见下一节。

```bash
npm i -g @zyaochen/weaverbird
wb-bot init                    # 问答式生成 ~/.weaverbird/configs/.env.default
wb-bot doctor --bot default    # 自检
wb-bot --bot default           # 启动，保持这个终端开着
```

`init` 会依次问 bot id、App ID、App Secret（输入不回显）、默认工作目录、`claude` / `codex` 命令、`claude` 的权限模式、允许使用机器人的人，然后写出权限为 600 的配置文件。允许使用的人第一次可以留空，下面会补上。`doctor` 的输出：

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
⚠️ 使用名单           没有设置 WB_ALLOWED_OPEN_IDS, 任何能给机器人发消息的人都能在这台电脑上执行命令
                      私聊机器人发 /whoami 拿到 open_id 后填进配置文件
✅ 默认工作目录       /Users/me/code
✅ 数据目录           /Users/me/.weaverbird 可写, better-sqlite3 可用

共 9 项: 8 通过 · 1 提醒 · 0 失败
```

有 ❌ 项时，末尾会提示先处理它们；应用权限没开全时，还会接着打印一份飞书后台的配置清单。

启动后，在飞书里私聊机器人，发：

```text
在当前目录建一个 hello.txt 写入 hello，然后 cat 出来
```

几秒内会收到一张运行卡：先显示正在执行的 `Bash` 工具，结束后显示 `hello`、用量和「继续 / 重试 / 新会话」按钮。

![左边是运行中的卡片，显示思考、Bash 工具和排队数；右边是结束后的卡片，显示输出、用量、产物和三个按钮](docs/images/run-card.svg)

*同一张卡从运行中变成结束态：过程收起，结果和后续操作留在卡上。卡头写着状态、run 编号 `#6110a170`、耗时 `00:12` 和工作目录，颜色跟着状态变：运行中蓝、完成绿、出错红、停止灰。页脚一行依次是模型、这一轮是新对话还是接着上次、tokens（1.4k 输入 / 136 输出）和费用（$0.010）。图里的这些值是示例。*

卡头的像素织布鸟是内置头像，claude-code 橙色、codex 绿色，bot 启动时上传到飞书，不用你准备图片。出错时卡片先用一句话说明发生了什么（比如「agent 进程异常退出 (退出码 1)」），原始输出收在「📄 详细输出」里。

接着把使用范围收紧到你自己：在机器人私聊里发 `/whoami`，把回复的 open_id 填进配置文件，重启 bot。

```bash
echo 'WB_ALLOWED_OPEN_IDS=ou_你的open_id' >> ~/.weaverbird/configs/.env.default
```

确认能用之后，可以把它装成开机自启的后台服务，就不用一直开着终端：

```bash
wb-bot service install --bot default    # macOS 用 launchd，Linux 用 systemd --user
wb-bot service status --bot default
```

改了配置文件之后用 `wb-bot service restart --bot default` 重启。它会等正在跑的任务都结束再重启，最多等 30 分钟（`--timeout <分钟>` 可改）；这期间新发的消息先排队，重启后接着处理。加 `--now` 立即重启，正在跑的任务会被停掉。重新 `install` 和卸载也会停掉正在跑的任务，挑没有任务在跑的时候做。

## 创建飞书应用

在 [飞书开放平台](https://open.feishu.cn/app) 上：

1. 创建企业自建应用，开启「机器人」能力。
2. 权限管理里添加 `im:message.p2p_msg:readonly`（收单聊消息）、`im:message.group_at_msg:readonly`（收群里 @ 机器人的消息）、`im:message:send_as_bot`（以机器人身份发消息）、`im:resource`（下载图片和文件）。`wb-bot doctor` 会检查这几项有没有开通。
3. 事件与回调里选择「使用长连接接收事件」，订阅 `im.message.receive_v1` 和 `card.action.trigger`。
4. 在「可用范围」里只加你自己，或者你信任的人（原因见[限制](#限制)）。
5. 发布一个版本。之后每次改权限或事件，都要重新发布才生效。

下面这些可以不开，缺了只影响对应功能：

| 功能 | 需要 | 缺了会怎样 |
|---|---|---|
| 卡片逐字输出 | 权限 `cardkit:card:write` | 退回整卡刷新，约每 800ms 一次 |
| 群里不 @ 也响应（`/require-mention off`） | 权限 `im:message.group_msg`，需管理员审批 | 飞书只推送 @ 机器人的消息 |
| 撤回还在排队的消息 | 事件 `im.message.recalled_v1` | 撤回的消息仍会在上一轮结束后处理 |
| 云文档评论里 @ 机器人 | 事件 `drive.notice.comment_add_v1` 和权限 `drive:drive` | 收不到评论 |
| 合并转发里显示发送人名字 | 权限 `contact:user.base:readonly` | 发送人显示为 open_id |

## 能做什么

**跑一轮任务。** 私聊直接发，群里 @ 机器人。运行卡会显示最近的思考、最近 3 个工具调用、阶段和耗时；结束后显示 tokens 和费用（agent 上报了才有）。群里的回复默认挂在以这条消息为根的话题里，在话题里接着 @ 机器人就是同一个会话。5 分钟没有新输出时，卡片上会写出已经多久没动静；到 15 分钟，话题里再 @ 你提醒一次。bot 只提醒，不重试也不停止，等审批或等你回答时不算。

![群里同事 @ 机器人，回复出现在这条消息的话题里；同事在话题里再 @ 一次，接着同一个会话](docs/images/group-thread.svg)

*群里一个问题对应一个话题，话题就是会话的边界。*

**接着聊或重来。** 同一个会话默认带上下文。结束卡上的「继续」等于发一句「继续」，「重试」重发原消息，「新会话」把当前会话存档后开一个新的。这三个按钮只有发起人能点，bot 重启后旧卡上的按钮照样能用。

**在一个对话里留几个会话。** `/new 重构` 把当前会话存档，开一个叫「重构」的新会话；`/sessions` 列出存档；`/switch 1` 或 `/switch <名字>` 切回去，上下文和当时的工作目录一起回来。每个对话最多存 20 个，再存会删掉最旧的；任务在跑时不能新开或切换。

```text
/new 重构
/sessions
/switch 1
```

**换个会话但不从头讲。** 会话聊得太长，想换个干净的又不想把背景再讲一遍，发 `/new --carry [名字]`：agent 先在旧会话里写一份交接摘要（你提过的需求和约定、它做过的改动、没做完的事），这一轮的卡片就是摘要本身；写完后旧会话存档，新会话拿这份摘要开头。摘要那一轮失败或被停止时，不开新会话，还留在原来的会话里。

**接上电脑上的会话。** 在电脑上用 Claude Code 聊到一半，出门后发 `/adopt`：bot 列出当前工作目录下最近 8 个你在终端里开的 Claude Code 会话（bot 自己、ACP agent 和脚本跑的不列；当前目录没有时改列所有目录的），点「接上」，对话切到那个会话的目录，下一条消息就接着它聊，原来的会话像 `/new` 一样存档。卡片上也给出这个对话当前会话的 `claude --resume <id>`，回到电脑后在那个目录里运行，就能接着在终端里用。`/adopt all` 直接列所有目录的会话；知道会话 id 时，`/adopt <id 的前几位>` 一步接上。

**先出方案再动手。** 在对话里发 `/mode plan`，之后这个对话里 agent 只读代码、出方案，不改文件；`/mode default` 恢复。`/mode` 只能比配置里的 `WB_CLAUDE_CONSENT_LEVEL` 更谨慎，不能放宽；对 `claude` 和 ACP agent 生效，`codex` 不受影响。

**换 agent 和目录。**

```text
/use codex
/cwd ~/code/my-repo
```

`/cwd` 默认只允许 `~/projects`、`~/code`、`~/work`、`/tmp` 下的目录；别的目录先用 `/cwd-add <名字> <绝对路径>` 加进来。

**定时让 agent 做事。** 在对话里登记一个时间和一段话，到点 bot 会在这个对话里发一条「⏰ 定时任务」消息，agent 的运行卡挂在下面。时间用 5 段 cron 表达式（分 时 日 月 星期），也认 `@hourly`、`@daily`、`@weekly`、`@monthly`，按 bot 所在电脑的时区算。

```text
/cron add 0 9 * * 1-5 看一下昨天合进 main 的提交，有没有要跟进的
/cron list
```

```text
✅ 已添加定时任务 #1: 0 9 * * 1-5 · 下次 12-03 09:00
claude-code · /Users/me/code/my-repo · 每次接着这个任务自己的会话, 不影响这里的对话
/cron run 1 立刻试跑 · /cron rm 1 删除
```

每个定时任务有自己的会话：登记时沿用当前对话的 agent、工作目录和 `/mode`，之后每次触发都接着它自己上一次的上下文，不会混进你在这个对话里聊的内容。在「⏰ 定时任务」那条消息下回复，就是接着这个任务的会话聊。`/cron run 1` 立刻跑一次，`/cron pause 1` / `/cron resume 1` 暂停和恢复，`/cron rm 1` 删除任务和它的会话。

**接别的 agent。** 支持 [ACP（Agent Client Protocol）](https://agentclientprotocol.com) 的 agent 都能接进来，比如 Claude Code 的 ACP 版 `claude-agent-acp`、Gemini CLI、OpenCode。装好 agent 后在配置文件里登记，格式是 `id=命令 参数`，多个用分号隔开：

```bash
npm i -g @agentclientprotocol/claude-agent-acp
echo 'WB_ACP_AGENTS="claude-acp=claude-agent-acp; gemini=gemini --acp"' >> ~/.weaverbird/configs/.env.default
```

重启 bot 后 `/list-agents` 里会多出这两个，`/use gemini` 切过去。卡片、续接上下文、`/mode plan` 和审批卡都和 `claude` 一样用；`doctor` 会检查这些命令在不在 PATH 上。

**发图片、文件和聊天记录。** 图片、文件、音视频、富文本和合并转发都会解析，附件下载到本机后交给 agent。引用一条消息再提问，被引用的内容会放在问题前面。消息里 @ 了别人时，agent 会拿到这个人的名字和 open_id。

**停下来，或打断。** 卡片上点「停止」，或发 `/stop`。运行中再发的消息会排队，本轮结束后合并成下一轮；排队的消息存在本地数据库里，bot 中途重启也不会丢，重启后接着处理（排了超过一天的不再处理）。想让它别做完当前这轮、先处理新消息，在排队提示卡上点「停下当前, 先处理这条」；点「全部停止」则连排队的消息一起丢掉。

**两个对话不会同时改一个仓库。** 一个对话的任务正在某个 git 仓库里跑（不在 git 里时按目录算），另一个对话发来的消息也要在这个仓库里跑，就先排队，提示卡写明在等谁，前一个结束后自动开始；不想等就点「不等了, 直接跑」。`/mode plan` 的对话只读不写，不排这个队；同一个对话里同时跑的几个 agent 也不互相等。设 `WB_CWD_LOCK=off` 关掉这条规则。

**拿回产物。** 本轮在工作目录里新建或改过的文件（单个不超过 20MB，最多 3 个）会列在结束卡上，一行一个。点文件右边的「发送」才上传，不会自动外发。

**审批高风险操作。** agent 准备往 main 分支推代码、改或读环境变量、升级外部依赖、删除工作目录外的文件时，飞书里会弹出审批卡，批准才继续，拒绝就终止这一轮。没人处理的话，这四类操作分别在 10、30、60、10 分钟后按拒绝处理。

![审批卡：标题是准备往 main 提交代码，显示触发的 run、目录、命令、剩余时间和批准、拒绝、转派三个按钮](docs/images/approval.svg)

*审批卡只拦这四类操作，其余命令不会停下来问，见[限制](#限制)。*

**回答 agent 的提问。** `claude` 想先问清楚再做时（它的 AskUserQuestion 工具），运行卡下面会弹出提问卡：只有一个单选题时每个选项是一个按钮，否则是下拉框加一个「其他」输入框。点选项、提交表单，或者直接在话题里回复一句话都算回答，答完 `claude` 接着这一轮做。30 分钟没人回答，它会把问题写进回复然后结束这一轮。

**在云文档评论里提问。** 在 doc / docx / sheet 的评论里 @ 机器人，答案回在同一个评论线程。

常用命令：

| 命令 | 作用 |
|---|---|
| `/help` | 列出命令 |
| `/whoami` | 你的 open_id，填 `WB_ALLOWED_OPEN_IDS` 用 |
| `/list-agents` | 可用的 agent 和能力 |
| `/use <agent>` | 切换当前会话的 agent |
| `/cwd <路径或别名>` | 切换工作目录 |
| `/stop` | 停止当前会话正在跑的任务 |
| `/reset-context` | 清掉当前会话的上下文（不存档） |
| `/mode [plan\|auto\|default]` | 这个对话里 agent 只出方案还是直接动手（`claude` 和 ACP agent） |
| `/new [名字]` | 存档当前会话，开一个新的 |
| `/new --carry [名字]` | 同上，新会话带着旧会话的交接摘要 |
| `/sessions` | 列出存档的会话，`/sessions rm <名字>` 删除 |
| `/switch <名字或序号>` | 切回存档的会话 |
| `/adopt [all\|会话 id]` | 接上电脑上的 Claude Code 会话（`all` 列所有目录的），也给出回电脑接着用的命令 |
| `/cron add <时间> <内容>` | 登记定时任务；`/cron list`、`run`、`pause`、`resume`、`rm <编号>` 管理 |
| `/status` | 正在跑的任务 |
| `/tasks [N]` | 最近的任务记录 |
| `/health` | 长连接、数据库等状态 |

## 配置

配置文件在 `~/.weaverbird/configs/.env.<bot id>`，`wb-bot init` 生成后可以直接编辑。常用的几项：

| 变量 | 默认 | 作用 |
|---|---|---|
| `LARK_APP_ID` / `LARK_APP_SECRET` | 无 | 飞书应用凭证，必填 |
| `WB_ALLOWED_OPEN_IDS` | 无（不限制） | 允许使用机器人的人的 open_id，逗号分隔 |
| `WB_OWNER_OPEN_IDS` | 无（能用的人都是主人） | 机器人主人的 open_id，逗号分隔；其他人是访客，agent 只读不改，见[限制](#限制) |
| `WB_DEFAULT_CWD` | 启动 bot 的目录，须在 `/cwd` 允许范围内 | 会话没设 `/cwd` 时用的工作目录 |
| `WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` | `claude` / `codex` | 实际调用的命令，可以带参数，比如 `claude --model sonnet` |
| `WB_ACP_AGENTS` | 无 | 要接入的 ACP agent，`id=命令 参数`，分号分隔；id 用小写字母、数字和 `-`，不能叫 `claude-code` / `codex` |
| `WB_ACP_ENV` | 无 | 额外传给 ACP agent 的环境变量名，逗号分隔，比如 `OPENROUTER_API_KEY` |
| `AGENT_ALLOWED` | `init` 时探测到的 agent | 允许使用的 agent，逗号分隔 |
| `WB_CLAUDE_CONSENT_LEVEL` | `auto` | `claude` 的权限模式，见[限制](#限制) |
| `WB_GROUP_REPLY_IN_THREAD` | 开 | 设为 `0` 时，普通群消息改为引用回复 |
| `WB_DATA_DIR` | `~/.weaverbird` | 数据库、日志、附件缓存的位置 |

ACP agent 拿到的环境变量是一份白名单：`PATH`、`HOME` 这类基础变量，加上 `ANTHROPIC_*`、`OPENAI_*`、`GEMINI_API_KEY`、`GOOGLE_*` 等常见的模型凭证，再加 `WB_ACP_ENV` 里列的名字。`WB_`、`LARK_`、`FEISHU_` 开头的变量写进 `WB_ACP_ENV` 也不会传。

想把卡头的织布鸟换成自己的图，在 `~/.weaverbird/configs/icons/` 放 `claude-code.png`、`codex.png`（ACP agent 用它的 id 做文件名；也认 `.jpg` / `.webp`，不超过 1 MB），重启 bot 即可。ACP agent 没放图时，按 id 从几种配色里选一只织布鸟。

完整列表和说明见 [`apps/wb-bot/README.md`](apps/wb-bot/README.md) 和 [`apps/wb-bot/.env.example`](apps/wb-bot/.env.example)。

一台电脑上跑多个机器人（比如一个用 `claude`、一个用 `codex`），用 `wb-bot-multi`，见 [`docs/guides/multi-bot-setup.md`](docs/guides/multi-bot-setup.md)。不经过飞书、直接在终端里调试 agent，用 `wb-cli`，见 [`docs/guides/cli-debugging.md`](docs/guides/cli-debugging.md)。

## 限制

- **不设 `WB_ALLOWED_OPEN_IDS` 时，谁能发消息，谁就能用你的电脑。** 设了以后，名单外的人发消息、点按钮、在评论里 @ 机器人都不会被处理；没设时，只要能私聊机器人或在群里 @ 它，就能让 agent 在你的电脑上执行命令。另外也请把飞书应用的「可用范围」限制在你自己或可信的人。
- **访客只读，但读得到 agent 读得到的东西。** 设了 `WB_OWNER_OPEN_IDS` 后，使用名单里不是主人的人是访客：他们发起的任务里，`claude` 和 ACP agent 按 plan 模式跑，`codex` 在它的只读沙箱里跑，`WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` 里放宽权限的参数对访客不生效，卡片上会写「你不是这个机器人的主人, agent 只读不改」。`/cwd`、`/mode`、`/cron`、`/adopt`、`/status`、`/stop-all`、`/logs` 这类会碰到别人的对话或这台电脑设置的命令，访客发了只收到「这个命令只有机器人的主人能用」。只读拦的是写，不拦读：访客能问到工作目录里的代码，也可能让 agent 读出这台电脑上它读得到的其他文件。所以名单里只放可信的人。名单里不止一个人又没设 `WB_OWNER_OPEN_IDS` 时，启动日志和 `wb-bot doctor` 会提醒。
- **agent 默认不逐步确认。** `WB_CLAUDE_CONSENT_LEVEL` 默认是 `auto`，`claude` 以 `bypassPermissions` 运行，读写文件、执行命令都不会停下来问。只有上面说的四类操作会弹审批卡，而且是按命令文本判断的：删除只认直接写出来的 `rm`，`find -delete` 或脚本里的删除拦不住。想让它只出方案不动手，设为 `plan-only`，或者只在某个对话里发 `/mode plan`。`codex` 通过 `codex exec` 调用，沙箱和审批按 `codex` 自己的配置。
- **bot 里的 `claude` 用你自己的配置。** 它读你的 `~/.claude`：CLAUDE.md、rules、skills、hooks 和 `permissions` 里的规则都生效，审批卡用的 hook 通过 `--settings` 叠加在上面。不想让 bot 读这些，在配置文件里设 `CLAUDE_CONFIG_DIR` 指向另一个目录。
- **ACP agent 的审批靠它自己来问。** bot 只有在 agent 发来权限请求时才能拦，所以每一轮开始时会把 agent 切到它的「先问再做」模式（模式 id 是 `default`、`ask` 或 `manual` 的那个），请求再交给审批卡同一套规则判断。没有这种模式、或者自己不发权限请求的 agent，审批卡拦不住它。bot 不向 ACP agent 提供文件读写、终端和 MCP 服务，agent 用自己的工具；图片附件只把本地路径写进消息。实测过 `claude-agent-acp`（续接、`/mode plan`、审批拒绝和放行）；Gemini CLI、OpenCode 只按协议对接，没有实机跑过。`codex-acp` 0.16 在我的电脑上读不了 `~/.codex` 的配置，没跑起来。卡片页脚的费用是 agent 自己报的（只显示美元），通过网关换了模型时可能不准。
- **提问卡只对 `claude` 有效。** `codex` 没有这类提问工具；ACP agent 的提问不会弹卡。只有发起这一轮的人能回答；直接回复文字时，同一句话会作为每个问题的答案。
- **`/adopt` 接上后，对话的工作目录跟着换。** Claude Code 按目录找会话，所以接上别的目录的会话时，这个对话的 `/cwd` 会切到那个目录，`/etc`、`~/.ssh` 这类受保护的目录除外。接上之后两边是同一个会话，不要同时在电脑和飞书里用；会话刚写过（2 分钟内）时卡片上会提醒它可能还开着。
- **定时任务只在 bot 运行时触发。** 电脑休眠或 bot 停着时错过的时间点不补跑；上一次还没跑完时，这一次跳过，`/cron list` 里记为「上一轮没跑完, 跳过」。每人最多 20 个任务，内容不超过 2000 字，不能以 `/` 开头。设了 `WB_ALLOWED_OPEN_IDS` 后，登记人不在名单里的任务会被停用。
- **bot 在哪台电脑上跑，agent 就在哪台电脑上干活。** 电脑休眠或断网时机器人不响应；网络恢复后会自动重连。
- **后台服务只支持 macOS 和 Linux。** `wb-bot service install` 生成 launchd 或 systemd 用户服务，登录后启动；Linux 上想在没登录时也运行，要执行 `loginctl enable-linger $USER`。在 Windows 上要自己用别的工具守护。
- **旧卡片上的按钮保留 7 天。** 超过之后点按钮会提示失效，需要重新发消息。
- **这是个人工具。** 版本之间不保证配置项和命令兼容。飞书端到端只在我自己的电脑和飞书租户上手工测过。

## 排障

| 现象 | 原因 | 处理 |
|---|---|---|
| 机器人完全没反应 | 没开长连接、没订阅 `im.message.receive_v1`、权限或事件改完没发布版本，或者你不在可用范围里 | 对照「创建飞书应用」逐项检查，改完重新发布 |
| 卡片显示「agent 命令没能启动」或 `command not found` | `claude` / `codex` 不在启动 bot 的那个 shell 的 PATH 里 | 在同一个终端跑 `claude --version`；用 wrapper 的话检查 `WB_CLAUDE_COMMAND` |
| 卡片报模型不可用（403 model not allowed），但终端里直接跑 `claude` 正常 | bot 的环境变量会传给 agent。从另一个 Claude Code 会话或改过 `ANTHROPIC_MODEL` 的 shell 里启动，会带上那里的模型设置 | 在一个干净的终端里启动 bot，或者在 `WB_CLAUDE_COMMAND` 里写明 `--model` |
| 卡片显示「agent 进程异常退出 (退出码 1)」，「详细输出」里写着打不开 TTY 之类 | `WB_CLAUDE_COMMAND` 是个要交互的包装脚本（比如启动时让你选模型），bot 在后台没有终端 | 在命令里把参数写全，比如 `WB_CLAUDE_COMMAND="my-claude --model <模型>"` |
| ACP agent 的卡片报「agent 要求先登录」 | agent 还没登录，或者需要的凭证变量没传过去 | 在终端里登录一次这个 agent；用 API key 的话，把变量名写进 `WB_ACP_ENV`；凭证要靠包装脚本拿（像 `WB_CLAUDE_COMMAND` 里的那种）的话，写一个设好凭证再 `exec` agent 的脚本，把它填进 `WB_ACP_AGENTS` |
| ACP agent 的卡片报「agent closed its output」，后面跟着一行报错 | agent 进程启动后就退出了，后面那行是它 stderr 的最后一行 | 按那行报错处理；在终端里直接运行 `WB_ACP_AGENTS` 里的命令也能看到 |
| 机器人回「你不在这个机器人的使用名单里」 | 设了 `WB_ALLOWED_OPEN_IDS`，发消息的人不在里面 | 把回复里的 open_id 加进配置文件，然后重启 bot；装成服务的话用 `wb-bot service restart` |
| 装成服务后机器人没反应 | 服务启动失败 | 看 `wb-bot service status` 和 `~/.weaverbird/logs/<bot id>/service.err.log` |

`wb-bot doctor --bot <id>` 能查出大部分配置问题；运行中的状态用飞书里的 `/health` 看。

## 从源码运行

```bash
git clone https://github.com/zyaochen/weaverbird.git
cd weaverbird
npm install
npm run wb-bot:dev -- init       # 等同于 wb-bot init
npm run wb-bot:dev -- --bot default
```

改代码后的检查：`npm run build && npm run typecheck && npm test`。设计取舍见 [`docs/product-strategy.md`](docs/product-strategy.md)，agent 接入方式见 [`docs/topics/agent-adapter.md`](docs/topics/agent-adapter.md)。

## 许可

MIT，见 [LICENSE](LICENSE)。
