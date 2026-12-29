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
- 一个飞书自建应用的 App ID 和 App Secret，创建方法见下一节；
- 建议装上 tmux（`brew install tmux` 或 `apt install tmux`）。有 tmux 时每个对话的 `claude` 常驻在 tmux 里，没有时每条消息单独跑一次 `claude -p`，见下面「`claude` 常驻在 tmux 里」。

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
✅ claude 常驻        每个对话的 claude 常驻在 tmux 里 (`tmux`)
⚠️ 使用名单           没有设置 WB_ALLOWED_OPEN_IDS, 任何能给机器人发消息的人都能在这台电脑上执行命令
                      私聊机器人发 /whoami 拿到 open_id 后填进配置文件
✅ 默认工作目录       /Users/me/code
✅ 版本               0.3.0, 是最新版本
✅ 数据目录           /Users/me/.weaverbird 可写, better-sqlite3 可用

共 11 项: 10 通过 · 1 提醒 · 0 失败
```

有 ❌ 项时，末尾会提示先处理它们；应用权限没开全时，还会接着打印一份飞书后台的配置清单。

装了 tmux 的话，再跑一次 `wb-bot doctor --bot default --resident`。它多查一项「常驻自检」：在一个临时的 tmux 服务器里起一个 `claude`，发一句话跑完一轮，然后把这个 `claude` 和这一轮的会话文件都删掉。大约十几秒，会用掉一次很短的对话。通过时这一行是：

```text
✅ 常驻自检           起 claude 0.9s, 跑一轮 3.6s, 答复「pong」
```

`claude` 没登录或者停在首次设置页时，这一行会写它停在哪一页，并附上当时的终端画面。升级 tmux 之后值得再跑一次。

升级 `claude` 之后不用手动跑。bot 起的 `claude` 报出一个它没查过的版本时，bot 会在一分钟内自己跑同样的一轮，也用掉一次很短的对话。通过只记日志；没通过或有提醒时私聊每位主人一次，写明哪一步不对。没通过的版本每 6 小时重查一次，之后通过了会再说一声。最近一次的结果写在不带 `--resident` 的 `wb-bot doctor` 里。不想让它自己跑，设 `WB_RESIDENT_SELFCHECK=0`。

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

**`claude` 常驻在 tmux 里。** 装了 tmux 时，每个对话有一个一直开着的 `claude`，跑在 bot 自己的 tmux 服务器 `wb-<bot id>` 里。消息被打进它的输入框，回复从它写的会话文件里读出来，所以上下文、加载过的文件和后台任务都留在同一个进程里，不用每条消息重启一次。运行中再发的消息直接打进正在跑的 `claude`，回执是「✉️ 已送进正在跑的会话」，`claude` 做完手上这一步就会看到，回复接在原来那张卡里。`claude` 停在权限确认框上时 bot 不往终端里打字，这时发来的消息排到这一轮后面。`claude` 的后台任务跑完来汇报时，对话里会多一张「📬 后台任务有结果了」。`/stop` 只发 Esc 打断这一轮，`claude` 本身不退出。空闲 120 分钟的 `claude` 会被关掉，最多同时开 8 个，再多就关最久没用的；下一条消息用 `--resume` 接回原来的会话。出问题时在配置里设 `WB_CLAUDE_BACKEND=print`，就回到每条消息跑一次 `claude -p`。

**在网页上看终端。** 常驻的 `claude` 在跑时，主人的运行卡上多一个「看终端」按钮，打开是这个 `claude` 此刻的终端画面，带颜色，画面一变就更新（每 0.4 秒查一次）。页面只读，打不了字。链接 12 小时内有效，只能看这一个对话。默认只在本机 `127.0.0.1:7690` 上开，手机要看的话设 `WB_TERMINAL_HOST=0.0.0.0` 让局域网能访问；`WB_TERMINAL=0` 关掉。

![运行卡上的看终端按钮打开一个只读网页，显示 claude 的终端画面：用户消息、一次 Bash 调用和它的输出、正在思考的状态行](docs/images/web-terminal.svg)

*示意图：网页显示的就是 tmux 里那块屏幕，和电脑上 `tmux attach` 看到的一样。*

**`claude` 在终端里等你答复时，用 `/keys` 按键。** 常驻的 `claude` 有时会在终端里弹出一个没有卡片的选择框或面板，比如某个 skill 让你选一项。它停在上面 5 到 10 秒后，运行卡上多一行「⏸ claude 在终端里等一个答复: 选择框或面板」，话题里 @ 你一次。这时主人发 `/keys`，bot 回一张卡：上面是终端画面最下面的 24 行，下面是一排按键。

```text
/keys
```

按键有数字 1–5、四个方向键、Enter、Esc、Tab、空格，外加一个只重读画面的「刷新画面」。每按一下，就是在这个对话的 `claude` 终端里按一个键，卡片随即换成按键后的画面。只有发 `/keys` 的那位主人能按。`claude` 没有弹框时，按下的键会落进它的输入框，卡片下面有一行说明；下一条消息发出前，bot 先把输入框清掉。网页终端只能看，`/keys` 是在飞书里答这类框的办法；人在电脑前时，直接 `tmux -L wb-<bot id> attach` 进去答也一样。

**看上下文用了多少。** 常驻的 `claude` 跑完一轮，结束卡的用量行里多一项，比如「上下文 45.2k (23%)」：最后一次请求读进去的 token 数（含缓存），和它占上下文窗口的比例。比例高了就发 `/compact`，或者用 `/new --carry` 换一个会话。

**接着聊或重来。** 同一个会话默认带上下文。结束卡上的「继续」等于发一句「继续」，「重试」重发原消息，「新会话」把当前会话存档后开一个新的。这三个按钮只有发起人能点，bot 重启后旧卡上的按钮照样能用。

**在一个对话里留几个会话。** `/new 重构` 把当前会话存档，开一个叫「重构」的新会话；`/sessions` 列出存档；`/switch 1` 或 `/switch <名字>` 切回去，上下文和当时的工作目录一起回来。每个对话最多存 20 个，再存会删掉最旧的；任务在跑时不能新开或切换。

```text
/new 重构
/sessions
/switch 1
```

**换个会话但不从头讲。** 会话聊得太长，想换个干净的又不想把背景再讲一遍，发 `/new --carry [名字]`：agent 先在旧会话里写一份交接摘要（你提过的需求和约定、它做过的改动、没做完的事），这一轮的卡片就是摘要本身；写完后旧会话存档，新会话拿这份摘要开头。摘要那一轮失败或被停止时，不开新会话，还留在原来的会话里。

**分叉、回退和插一句。** 这三个命令只对 `claude` 有效，都不改动当前会话的记录文件，原来的会话随时能用 `/switch` 回去。

```text
/fork 换个思路
/rewind
/rewind 2
/btw 刚才那个锁是在哪个文件里加的？
```

- `/fork [名字]`：下一条消息起在当前会话的一份副本上接着聊（`claude --fork-session`），原会话存档为「<原名或时间> (分叉前)」。
- `/rewind` 列出最近 10 条你发过的消息，`/rewind 2` 表示从倒数第 2 条起都不要了，下一条消息从它之前接着聊（`--resume-session-at`），回退前的会话同样存档。回退的只是对话，agent 改过的文件不会撤销；压缩（`/compact`）之前的内容回不去。
- `/btw <问题>`：带着当前上下文问一句，不进会话。它在会话的只读副本上回答，正在跑的任务不用停，也不用排队；答完这一问就丢掉，之后的对话不知道它问过。

**空闲时压缩上下文。** `/idlecompact 30` 之后，这个对话里 `claude` 的任务结束、又空闲 30 分钟，bot 就替你发一次 `/compact`，不出卡片；`/idlecompact off` 关掉。只有主人能设。

**接管电脑上 tmux 里正在跑的 `claude`。** 你在自己的 tmux 里开着 `claude`，发 `/adopt`，列表最上面是这些正在跑的 `claude`（标题、tmux 位置、目录），点「接管」后，在飞书里发的消息直接打进那个窗格，回复照常出运行卡；你在电脑上直接打的一轮，做完后也会作为「💻 电脑上的一轮」同步到这个对话。两边可以交替着打。发 `/detach` 断开，电脑上的 `claude` 继续跑。被接管的 `claude` 不是 bot 启动的，它的权限确认和提问要弹卡，得在电脑上运行一次 `wb-bot hooks install`：这条命令先备份 `~/.claude/settings.json`，再加进两个 hook；hook 对没被接管的 `claude` 什么都不做。`wb-bot hooks uninstall` 删掉它们，`wb-bot hooks status` 看装没装。

**接上电脑上的会话。** 在电脑上用 Claude Code 聊到一半，出门后发 `/adopt`：bot 列出当前工作目录下最近 8 个你在终端里开的 Claude Code 会话（bot 自己、ACP agent 和脚本跑的不列；当前目录没有时改列所有目录的），点「接上」，对话切到那个会话的目录，下一条消息就接着它聊，原来的会话像 `/new` 一样存档。卡片上也给出这个对话当前会话的 `claude --resume <id>`，回到电脑后在那个目录里运行，就能接着在终端里用。`/adopt all` 直接列所有目录的会话；知道会话 id 时，`/adopt <id 的前几位>` 一步接上。

**先出方案再动手，或者每步都问。** 在对话里发 `/mode plan`，之后这个对话里 agent 只读代码、出方案，不改文件；`/mode default` 恢复。`claude` 常驻在 tmux 里时还有两档：`/mode ask` 让 `claude` 每次改文件、执行命令前都先问，`/mode edits` 直接改文件、其他操作先问。问的方式是在运行卡下面弹一张权限卡，写着它想用的工具和命令，点「批准」这一步就做，点「拒绝」这一步跳过、`claude` 接着想别的办法，15 分钟没人点按拒绝处理。`claude` 写完方案请求开始动手时，权限卡上显示的是方案本身。电脑上的终端里同时也显示这个确认框，在终端里先回答了，飞书里的卡会自动作废。`/mode` 只能比配置里的 `WB_CLAUDE_CONSENT_LEVEL` 更谨慎，不能放宽；对 `claude` 和 ACP agent 生效，`codex` 不受影响。

**换模型和思考力度。** `/model sonnet` 只改这个对话用的模型，从下一条消息开始，上下文保留；`/model default` 回到配置里的模型。`claude` 认 `opus`、`sonnet`、`haiku` 或完整模型名，`codex` 写它认的模型名。`/effort high` 设置 `claude` 的思考力度（`low`、`medium`、`high`、`xhigh`、`max`）。两者只有主人能改，`/now` 里能看到当前值。

**用 `claude` 自带的命令。** 在 `claude` 的对话里，bot 不认识的 `/` 命令原样交给 `claude`，所以 `/compact`、`/context`、skills 和 `.claude/commands` 里的自定义命令都能直接发。和 bot 的命令重名时写两个斜杠：`//help` 发给 `claude` 的是 `/help`。有的命令在终端里打开的是一个面板或选择框（比如 `/model`），飞书里操作不了：bot 按 Esc 关掉它，把当时的画面贴在卡片上。

命令名打错时，bot 不把它发出去。`claude` 的终端对一条单独的 `/命令` 按回车，执行的是候选列表里的第一条，不管打的是什么：`/clea` 会执行 `/clear`。所以 `claude` 常驻时，bot 先读终端上的候选列表，第一条不是你发的那条，就把它从输入框里删掉，卡片上写明 `claude` 本来会执行哪一条。打错的像是 bot 自己的命令时（`/adop`），卡片上多一行，提示想发的可能是 `/adopt`。`/reload-plugins` 这类由 `claude` 自己执行的命令没有回复，卡片上是它打印的那几行。

**换 agent 和目录。**

```text
/use codex
/cwd ~/code/my-repo
```

`/cwd` 默认只允许 `~/projects`、`~/code`、`~/work`、`/tmp` 下的目录；别的目录先用 `/cwd-add <名字> <绝对路径>` 加进来。

**一个对话一个 worktree。** 几个对话改同一个仓库时，默认会排队（见下面「两个对话不会同时改一个仓库」）。想让它们并行，在对话里发 `/worktree new`：bot 从当前 HEAD 开一个新分支（默认 `wb/<对话 id 后 8 位>`），在仓库旁边建 `<仓库名>.wb-worktrees/<分支>`，把这个对话的工作目录和 `claude` 会话一起搬过去。`/worktree list` 列出仓库的 worktree 并标出 bot 建的；`/worktree remove` 删掉这个对话的 worktree、搬回原目录，分支保留。有未提交的改动时 `remove` 会拒绝，确定不要了加 `--force`。只有主人能用，任务在跑时不能建或删。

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

只跑一次的用 `/cron once`，时间写 `10m`、`2h`、`1d`、`HH:MM`（今天，已过就是明天）或 `YYYY-MM-DD HH:MM`。时间前面加 `--if '<命令>'`，每次到点先在任务目录里跑这条命令（最多 60 秒），退出码是 0 才让 agent 做，否则这次跳过，`/cron list` 里会记下来：

```text
/cron once 2h 看一下发布有没有报错
/cron add --if 'test -s /tmp/new-alerts' */30 * * * * 看看新告警
```

agent 也能在任务里自己登记：主人发起的 `claude` 任务会被告知 `wb-bot cron add|once|list|remove` 这个命令，用户说「明早 9 点提醒我看结果」这类话时，它登记的任务挂在这个对话下，bot 在对话里回一条「agent 建了定时任务 #…」。

**接别的 agent。** 支持 [ACP（Agent Client Protocol）](https://agentclientprotocol.com) 的 agent 都能接进来，比如 Claude Code 的 ACP 版 `claude-agent-acp`、Gemini CLI、OpenCode。装好 agent 后在配置文件里登记，格式是 `id=命令 参数`，多个用分号隔开：

```bash
npm i -g @agentclientprotocol/claude-agent-acp
echo 'WB_ACP_AGENTS="claude-acp=claude-agent-acp; gemini=gemini --acp"' >> ~/.weaverbird/configs/.env.default
```

重启 bot 后 `/list-agents` 里会多出这两个，`/use gemini` 切过去。卡片、续接上下文、`/mode plan` 和审批卡都和 `claude` 一样用；`doctor` 会检查这些命令在不在 PATH 上。

**发图片、文件和聊天记录。** 图片、文件、音视频、富文本和合并转发都会解析，附件下载到本机后交给 agent。引用一条消息再提问，被引用的内容会放在问题前面。消息里 @ 了别人时，agent 会拿到这个人的名字和 open_id。

**语音转成文字。** 配置了 `WB_ASR_BASE_URL`（任何 OpenAI 兼容的 `/audio/transcriptions` 接口）后，语音消息先转写，agent 拿到音频文件路径和一行 `[语音转写] …`。转写失败时任务照常开始，提示里写 `[语音转写失败: …]`，运行卡上也会说明。没配置时语音只作为音频文件交给 agent。

**把话题里的讨论交给 agent。** `/quote [N] [要求]` 把这个话题最近 N 条消息（默认 20，最多 50；不在话题里时取整个会话的）拼在要求前面交给 agent；`/summary [要求]` 取最近 50 条，让 agent 总结结论、分歧和待办。

```text
/quote 30 按这些讨论改一版方案
/summary
```

**停下来，或打断。** 卡片上点「停止」，或发 `/stop`。运行中再发的消息会排队（常驻的 `claude` 例外，见上面），本轮结束后合并成下一轮；排队的消息存在本地数据库里，bot 中途重启也不会丢，重启后接着处理（排了超过一天的不再处理）。想让它别做完当前这轮、先处理新消息，在排队提示卡上点「停下当前, 先处理这条」；点「全部停止」则连排队的消息一起丢掉。

**两个对话不会同时改一个仓库。** 一个对话的任务正在某个 git 仓库里跑（不在 git 里时按目录算），另一个对话发来的消息也要在这个仓库里跑，就先排队，提示卡写明在等谁，前一个结束后自动开始；不想等就点「不等了, 直接跑」。`/mode plan` 的对话只读不写，不排这个队；同一个对话里同时跑的几个 agent 也不互相等。设 `WB_CWD_LOCK=off` 关掉这条规则。

**拿回产物。** 本轮在工作目录里新建或改过的文件（单个不超过 20MB，最多 3 个）会列在结束卡上，一行一个。点文件右边的「发送」才上传，不会自动外发。

**任务进行中发消息。** 主人发起的 `claude` 任务会被告知 `wb-bot send` 这个命令：任务做到一半，agent 可以运行 `wb-bot send "测试过了，开始改文档"` 或 `wb-bot send --file /abs/path/chart.png`，消息和文件发在启动这一轮的那条消息下面。这个命令只在 bot 启动的任务里能用，只能发到这个任务所在的对话，每轮最多 30 条。

**审批高风险操作。** agent 准备往 main 分支推代码、改或读环境变量、升级外部依赖、删除工作目录外的文件时，飞书里会弹出审批卡，批准才继续，拒绝就终止这一轮。没人处理的话，这四类操作分别在 10、30、60、10 分钟后按拒绝处理。

![审批卡：标题是准备往 main 提交代码，显示触发的 run、目录、命令、剩余时间和批准、拒绝、转派三个按钮](docs/images/approval.svg)

*审批卡只拦这四类操作，其余命令不会停下来问，见[限制](#限制)。*

**回答 agent 的提问。** `claude` 想先问清楚再做时（它的 AskUserQuestion 工具），运行卡下面会弹出提问卡：只有一个单选题时每个选项是一个按钮，否则是下拉框加一个「其他」输入框。点选项、提交表单，或者直接在话题里回复一句话都算回答，答完 `claude` 接着这一轮做。30 分钟没人回答，它会把问题写进回复然后结束这一轮。

**让 `codex` 也能提问（实验）。** 在配置里加 `WB_CODEX_TRANSPORT=app-server`，`codex` 改走 `codex app-server`：它的提问（`request_user_input` 工具）同样弹提问卡，它要跳出沙箱执行的命令和改动交给审批卡那套规则判断；`/mode` 和 `/effort`（`none` 到 `xhigh`）也对它生效。注意默认的 `auto` 在这个模式下是不加沙箱运行，比 `codex exec` 放得更开，审批卡仍拦那四类操作。不设时一切照旧。

**在云文档评论里提问。** 在 doc / docx / sheet 的评论里 @ 机器人，答案回在同一个评论线程。

**升级。** 用 `npm i -g` 装的 bot，运行 `wb-bot upgrade` 查 npm 上的最新版本，确认后安装，再等正在跑的任务都结束后重启服务；`--check` 只查不装，`--yes` 不再询问。在飞书里，主人发 `/upgrade` 看当前版本和最新版本，`/upgrade now` 直接装并在空闲时重启。bot 每天查一次新版本，有新版时私聊每位主人一次，`/status` 和 `wb-bot doctor` 里也会写；`WB_UPDATE_CHECK=0` 关掉。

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
| `/mode [plan\|ask\|edits\|auto\|default]` | 这个对话里 agent 只出方案、每步先问还是直接动手（`ask` / `edits` 要 `claude` 常驻在 tmux 里） |
| `/new [名字]` | 存档当前会话，开一个新的 |
| `/new --carry [名字]` | 同上，新会话带着旧会话的交接摘要 |
| `/sessions` | 列出存档的会话，`/sessions rm <名字>` 删除 |
| `/switch <名字或序号>` | 切回存档的会话 |
| `/fork [名字]` | 在当前会话的副本上接着聊，原会话存档（`claude`） |
| `/rewind [N]` | 去掉最近 N 条消息，从那之前接着聊；不带 N 列出最近的消息（`claude`） |
| `/btw <问题>` | 带着上下文只读地问一句，不打断正在跑的任务，也不进会话（`claude`） |
| `/idlecompact [分钟\|off]` | 空闲这么久后自动 `/compact`（`claude`） |
| `/model [名字\|default]` | 这个对话用的模型（`claude` 和 `codex`） |
| `/effort [级别\|default]` | 这个对话 `claude` 的思考力度 |
| `/worktree [new\|list\|remove]` | 这个对话用自己的 git worktree 和分支 |
| `/quote [N] [要求]` / `/summary` | 把话题最近的消息交给 agent / 让它总结 |
| `/upgrade [now]` | 查看或安装新版本 |
| `/adopt [all\|会话 id]` | 接管电脑上 tmux 里正在跑的 `claude`，或接上电脑上的 Claude Code 会话（`all` 列所有目录的），也给出回电脑接着用的命令 |
| `/detach` | 断开 `/adopt` 接管的 `claude`，它在电脑上继续跑 |
| `/keys` | 给这个对话的 `claude` 终端按键（按画面自动精简确认/菜单键位，可点「完整键位」展开），答它在终端里弹出的选择框（`claude` 常驻时，仅主人） |
| `/send-now [内容]` | 向运行中的常驻 `claude` 发 `Ctrl+X Ctrl+S`，把当前耗时命令转后台并立刻处理排队或新发的消息（`claude` 常驻时，仅主人） |
| `/cron add <时间> <内容>` | 登记定时任务；`/cron once` 只跑一次，`--if '<命令>'` 先检查；`/cron list`、`run`、`pause`、`resume`、`rm <编号>` 管理 |
| `/status` | 正在跑的任务和活着的常驻 `claude` 终端 |
| `/resident [list\|close <编号\|idle>]` | 查看活着的常驻 `claude` 终端，或关闭指定 / 全部空闲终端（仅主人） |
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
| `WB_ASR_BASE_URL` | 无（不转写） | 语音转写接口的地址，OpenAI 兼容，比如 `https://api.openai.com/v1` |
| `WB_ASR_API_KEY` / `WB_ASR_MODEL` / `WB_ASR_LANGUAGE` | 无 / `whisper-1` / 无 | 转写接口的密钥、模型和语言 |
| `WB_UPDATE_CHECK` | 开 | 设为 `0` 时不查新版本 |
| `WB_CLAUDE_BACKEND` | 无（常驻在 tmux 里） | 设为 `print` 时每条消息跑一次 `claude -p`；没装 tmux 时也是这样 |
| `WB_RESIDENT_MAX` / `WB_RESIDENT_IDLE_MINUTES` | `8` / `120` | 最多同时常驻几个 `claude`，空闲多少分钟后关掉 |
| `WB_RESIDENT_SELFCHECK` | 开 | 设为 `0` 时，bot 见到新版本的 `claude` 不自己跑常驻自检 |
| `WB_TMUX_BIN` | `tmux` | tmux 命令，不在 PATH 上时写绝对路径 |
| `WB_TERMINAL` | 开 | 设为 `0` 时不开网页终端，运行卡上没有「看终端」 |
| `WB_TERMINAL_HOST` / `WB_TERMINAL_PORT` | `127.0.0.1` / `7690` | 网页终端监听的地址和端口；`0.0.0.0` 让局域网能访问 |
| `WB_TERMINAL_URL` | 无 | 链接里用的地址，比如经过反向代理时写 `https://mac.example:8443` |
| `WB_CODEX_TRANSPORT` | 无（`codex exec`） | 设为 `app-server` 时 `codex` 改走 `codex app-server`，能提问，`/mode` 生效（实验） |

ACP agent 拿到的环境变量是一份白名单：`PATH`、`HOME` 这类基础变量，加上 `ANTHROPIC_*`、`OPENAI_*`、`GEMINI_API_KEY`、`GOOGLE_*` 等常见的模型凭证，再加 `WB_ACP_ENV` 里列的名字。`WB_`、`LARK_`、`FEISHU_` 开头的变量写进 `WB_ACP_ENV` 也不会传。

想把卡头的织布鸟换成自己的图，在 `~/.weaverbird/configs/icons/` 放 `claude-code.png`、`codex.png`（ACP agent 用它的 id 做文件名；也认 `.jpg` / `.webp`，不超过 1 MB），重启 bot 即可。ACP agent 没放图时，按 id 从几种配色里选一只织布鸟。

完整列表和说明见 [`apps/wb-bot/README.md`](apps/wb-bot/README.md) 和 [`apps/wb-bot/.env.example`](apps/wb-bot/.env.example)。

一台电脑上跑多个机器人（比如一个用 `claude`、一个用 `codex`），用 `wb-bot-multi`，见 [`docs/guides/multi-bot-setup.md`](docs/guides/multi-bot-setup.md)。不经过飞书、直接在终端里调试 agent，用 `wb-cli`，见 [`docs/guides/cli-debugging.md`](docs/guides/cli-debugging.md)。

## 限制

- **不设 `WB_ALLOWED_OPEN_IDS` 时，谁能发消息，谁就能用你的电脑。** 设了以后，名单外的人发消息、点按钮、在评论里 @ 机器人都不会被处理；没设时，只要能私聊机器人或在群里 @ 它，就能让 agent 在你的电脑上执行命令。另外也请把飞书应用的「可用范围」限制在你自己或可信的人。
- **访客只读，但读得到 agent 读得到的东西。** 设了 `WB_OWNER_OPEN_IDS` 后，使用名单里不是主人的人是访客：他们发起的任务里，`claude` 和 ACP agent 按 plan 模式跑，`codex` 在它的只读沙箱里跑，`WB_CLAUDE_COMMAND` / `WB_CODEX_COMMAND` 里放宽权限的参数对访客不生效，卡片上会写「你不是这个机器人的主人, agent 只读不改」。`/cwd`、`/mode`、`/cron`、`/adopt`、`/status`、`/stop-all`、`/logs` 这类会碰到别人的对话或这台电脑设置的命令，访客发了只收到「这个命令只有机器人的主人能用」。只读拦的是写，不拦读：访客能问到工作目录里的代码，也可能让 agent 读出这台电脑上它读得到的其他文件。所以名单里只放可信的人。名单里不止一个人又没设 `WB_OWNER_OPEN_IDS` 时，启动日志和 `wb-bot doctor` 会提醒。
- **agent 默认不逐步确认。** `WB_CLAUDE_CONSENT_LEVEL` 默认是 `auto`，`claude` 以 `bypassPermissions` 运行，读写文件、执行命令都不会停下来问。只有上面说的四类操作会弹审批卡，而且是按命令文本判断的：删除只认直接写出来的 `rm`，`find -delete` 或脚本里的删除拦不住。想让它每步先问，在对话里发 `/mode ask`（要 `claude` 常驻在 tmux 里）；想让它只出方案不动手，设为 `plan-only`，或者只在某个对话里发 `/mode plan`。`codex` 通过 `codex exec` 调用，沙箱和审批按 `codex` 自己的配置。
- **bot 里的 `claude` 用你自己的配置。** 它读你的 `~/.claude`：CLAUDE.md、rules、skills、hooks 和 `permissions` 里的规则都生效，审批卡用的 hook 在 Claude Code 2.1 起通过 `--plugin-dir` 叠加在上面（旧版回退 `--settings`）。不想让 bot 读这些，在配置文件里设 `CLAUDE_CONFIG_DIR` 指向另一个目录。
- **ACP agent 的审批靠它自己来问。** bot 只有在 agent 发来权限请求时才能拦，所以每一轮开始时会把 agent 切到它的「先问再做」模式（模式 id 是 `default`、`ask` 或 `manual` 的那个），请求再交给审批卡同一套规则判断。没有这种模式、或者自己不发权限请求的 agent，审批卡拦不住它。bot 不向 ACP agent 提供文件读写、终端和 MCP 服务，agent 用自己的工具；图片附件只把本地路径写进消息。实测过 `claude-agent-acp`（续接、`/mode plan`、审批拒绝和放行）；Gemini CLI、OpenCode 只按协议对接，没有实机跑过。`codex-acp` 0.16 在我的电脑上读不了 `~/.codex` 的配置，没跑起来。卡片页脚的费用是 agent 自己报的（只显示美元），通过网关换了模型时可能不准。
- **提问卡对 `claude` 有效，`codex` 要开 `WB_CODEX_TRANSPORT=app-server`。** `codex exec` 会替用户回一个空答案；ACP agent 的提问不会弹卡。app-server 通道是 `codex` 自己标的实验功能，提问工具还在开发中（按 codex-cli 0.142.5 核对），只在本机用模拟的模型接口实测过，没在飞书里跑过；以后 `codex` 改了协议，这条通道可能失效，去掉这个配置就回到 `codex exec`。只有发起这一轮的人能回答；直接回复文字时，同一句话会作为每个问题的答案。
- **常驻的 `claude` 靠读它的会话文件工作。** 一轮何时结束、回复是什么，都从 `~/.claude/projects` 下的会话文件里读；这个格式 Claude Code 没有公开说明，我按 2.1.162 核对过，以后的版本改了格式，常驻模式可能读不出回复或判断不了结束，那时设 `WB_CLAUDE_BACKEND=print` 回到 `claude -p`。消息用 tmux 的粘贴打进输入框，多行、`@`、`;` 都按原文进去。`claude` 停在权限确认或选择框上时，回车会选中框里的第一项，所以 bot 打字前先看 `claude` 写的状态文件，停在框上就不打；状态文件比画面晚一点，确认框正好在粘贴和回车之间弹出时仍可能按到。旧版 `claude` 不写这个状态，bot 改成打字前看一眼屏幕上有没有选项菜单。tmux 3.7 起 bot 能看出 `claude` 的输入框什么时候就绪；更早的版本（比如 Ubuntu 24.04 的 3.4）看不出来，改成等 `claude` 空闲 2 秒再打字，3.4 和 3.8 都实测过；`claude` 刚启动时的「信任这个目录」和 bypass 模式确认框由 bot 代为回答，和 `claude -p` 的行为一致。云文档评论和 `/btw` 仍然跑 `claude -p`。bot 重启时常驻的 `claude` 不受影响，下一条消息接着用；电脑重启后它们没了，下一条消息用 `--resume` 重新起。以上在本机用真实的 `claude` 跑过（续接、运行中追加消息、权限卡的批准 / 拒绝 / 在终端里回答、权限框和 `/model` 面板出现时不打字、网页终端、接管和 `/detach`），飞书里还没有真机测过。
- **`/keys` 按下去的键，`claude` 当场就收。** 它能答选择框，也能答权限确认框：在权限框上按 Enter 等于批准。所以只有主人能发，也只有发的人能按。卡片上的终端画面会发到对话里，群里的人都看得到，画面上有不想给别人看的内容时在私聊里用。按键卡在 bot 重启后失效，重新发 `/keys`。卡上没有 Ctrl+C：连按两次会让 `claude` 退出，要打断这一轮用 `/stop`。对 `/adopt` 接管的 `claude`，键按在你自己 tmux 的那个窗格里。`/keys` 场景精简键位、批准后终端仍停安全确认框时自动弹按键卡、`/send-now` 与 `/resident` 目前只在单元测试和本机模拟终端里测过，飞书里还没有真机测过。
- **上下文比例不一定显示，订阅额度不显示。** 「上下文 45.2k」后面的百分比要知道窗口有多大才算得出：用 `/model`、`WB_CLAUDE_COMMAND` 里的 `--model` 或环境变量 `ANTHROPIC_MODEL` 指定了模型时按 200k 算，模型名以 `[1m]` 结尾或上下文已经超过 200k 时按 1M 算；模型由 `claude` 自己或包装脚本选时两种都有可能，只显示 token 数。5 小时和 7 天的订阅额度还剩多少，卡片上不显示；额度用完时卡片会写「⏳ 额度用完了」，下面是 `claude` 的原话，有恢复时间的话在里面。`claude -p` 的回合没有上下文这一项。
- **命令名的核对，读的是终端画面。** bot 认的是 `claude` 2.1.162 的候选列表样式；读不出列表时照原样发出。带参数的命令 `claude` 不出候选列表，打错时 bot 把它在终端里答的那行 `Unknown command` 放到卡片上。`claude` 不在候选列表里显示的命令，不能单独发。这部分用真实的 `claude` 在 tmux 里核对过，飞书里还没有真机测过。

- **常驻自检查的是装的 `claude` 和 tmux，不是整条链路。** `doctor --resident` 用 `WB_CLAUDE_COMMAND` 原样的命令、在你跑 `doctor` 的这个 shell 的环境里起 `claude`，不带 bot 平时加的 hook 和权限模式，也不经过飞书。它通过，说明 `claude` 能在 tmux 里起来、收下粘贴的消息、写出 bot 认得的会话记录；权限卡、运行卡和装成服务后的环境（PATH、登录状态可能和这个 shell 不同）它查不到。bot 自己跑的那一轮用的是服务的环境，PATH 和登录状态查得到，hook、权限卡和飞书仍然不经过；它只在 `claude` 的版本号变了时跑，只升级 tmux 不会触发。自检的 `claude` 跑在 `<数据目录>/doctor-probe` 里，第一次会代答一次「信任这个目录」。
- **网页终端的链接拿到就能看。** 链接本身就是凭证，12 小时内谁拿到谁能看这个对话的终端画面，别转发。开到局域网时走的是明文 HTTP，同一网络里的人能截获链接和画面；要在外网看，自己放到带 HTTPS 的反向代理后面，并设 `WB_TERMINAL_URL`。
- **接管的 `claude` 是你自己开的那个。** bot 不会关它、重启它，也不改它的启动参数，所以 `/model`、`/effort`、`/mode` 对它不起作用，`wb-bot send` 和 `wb-bot cron` 在它里面也用不了。没运行 `wb-bot hooks install` 时，它的权限确认只在电脑上的终端里出现，飞书这边会一直等。窗格关掉后，下一条消息改由 bot 自己的 `claude` 接着这个会话；会话里一条消息都还没有时接不上，会报找不到会话。
- **`/adopt` 接上后，对话的工作目录跟着换。** Claude Code 按目录找会话，所以接上别的目录的会话时，这个对话的 `/cwd` 会切到那个目录，`/etc`、`~/.ssh` 这类受保护的目录除外。接上之后两边是同一个会话，不要同时在电脑和飞书里用；会话刚写过（2 分钟内）时卡片上会提醒它可能还开着。
- **定时任务只在 bot 运行时触发。** 电脑休眠或 bot 停着时错过的时间点不补跑；上一次还没跑完时，这一次跳过，`/cron list` 里记为「上一轮没跑完, 跳过」。每人最多 20 个任务，内容不超过 2000 字，不能以 `/` 开头。设了 `WB_ALLOWED_OPEN_IDS` 后，登记人不在名单里的任务会被停用。一次性任务是例外：bot 停着时错过的，启动后补跑一次。`--if` 的命令用 `/bin/sh -c` 跑，超时后整组进程会被杀掉，个别情况下 shell 本身会多跑完几行；超时一律按「不满足」处理。
- **分叉、回退、`/btw` 和空闲压缩都只对 `claude` 有效。** `/rewind` 读的是本机 `~/.claude/projects` 里的会话文件，找不到就不能回退。`/btw` 的回答和空闲压缩的计时都不跨 bot 重启：重启时还没答完的 `/btw` 卡片不会恢复，还没到点的压缩不再执行。
- **语音转写和 `/quote` 只用模拟接口测过。** 转写按 OpenAI 的 `/audio/transcriptions` 格式请求，别的服务格式不同就会失败（任务照常跑，只是没有文字）。`/quote` 在群里读消息要给应用开「获取群组中所有消息」权限；机器人自己的运行卡在拼出来的记录里可能只显示成 `[interactive card]`。
- **`wb-bot upgrade` 只管 npm 全局安装。** 从源码运行时它会拒绝并给出更新方法。真实的 `npm i -g` 加服务重启只在单元测试里用替身跑过。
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
| 卡片报「claude 现在不在等输入」或「claude 没有收下这条消息」，后面跟着几行终端画面 | 常驻的 `claude` 停在某个确认框或报错画面上 | 点「看终端」或在电脑上运行 `tmux -L wb-<bot id> attach` 看它停在哪；处理不了就发 `/reset-context` 或在配置里设 `WB_CLAUDE_BACKEND=print` |
| 卡片报「claude 正在等一个确认 (权限或选择框), 没有发出这条消息」 | 常驻的 `claude` 停在权限确认或选择框上，这时打字会替你选中其中一项 | 在权限卡上点批准或拒绝，或者点「看终端」、在电脑上 `tmux -L wb-<bot id> attach` 到终端里答复，然后重发 |
| 运行卡上写着「⏸ claude 在终端里等一个答复」 | 常驻的 `claude` 在终端里弹了一个没有卡片的选择框、面板或确认框 | 主人发 `/keys` 用按键答，或者在电脑上 `tmux -L wb-<bot id> attach` 进去答；不想等就点「停止」 |
| 卡片报「claude 没有 /xxx 这条命令, 没有发出」 | 发的 `/` 命令 bot 和 `claude` 都没有；在终端里按回车的话，`claude` 会改成执行候选列表里的第一条 | 照卡片上列出的相近命令重发；想用的是 bot 的命令就发 `/help` 看拼写 |
| 卡片报「claude 没启动起来: 停在登录页」（或主题选择页、安全须知页、API key 确认页） | `claude` 没登录，或者在这个环境里从没跑过；这几页要人来答，bot 不代答 | 在这台电脑的终端里用 `WB_CLAUDE_COMMAND` 的命令跑一次 `claude`，走完登录和首次设置，再点「重试」；`wb-bot doctor --resident` 能复现并显示当时的画面 |
| 卡片报「⏳ 额度用完了, 这一轮没有跑完」 | 订阅额度或余额用完了，卡片上是 `claude` 的原话 | 等额度恢复（原话里有恢复时间的话照它）再点「重试」，或者用 `/model` 换一个模型 |
| 卡片报「claude 没有登录, 或者凭证失效了」 | 常驻的 `claude` 调接口时被拒绝 | 在这台电脑的终端里跑 `claude`，用 `/login` 重新登录，再点「重试」 |
| 卡片报「上下文太长, claude 接不下去了」 | 会话超过了模型的上下文窗口 | 发 `/compact` 压缩后重发，或者点「新会话」 |
| 回复末尾写着「中途发来的 N 条消息没有等到 claude 的答复」 | 运行中追加的消息打进了终端，`claude` 空下来 12 秒后还没有收下 | 看回复里有没有答到，没有就重发 |
| 运行卡上没有「看终端」 | 没装 tmux、设了 `WB_CLAUDE_BACKEND=print` 或 `WB_TERMINAL=0`，或者端口被占用 | `wb-bot doctor` 会写 tmux 的情况；端口被占时启动日志有一条 `web terminal could not listen`，换个 `WB_TERMINAL_PORT` |

`wb-bot doctor --bot <id>` 能查出大部分配置问题，加 `--resident` 再实际起一个 `claude` 跑一轮；运行中的状态用飞书里的 `/health` 看。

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
