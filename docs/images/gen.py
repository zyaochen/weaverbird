#!/usr/bin/env python3
"""Generate the README illustrations (zh + en) as standalone SVG files.

usage: python3 docs/images/gen.py [out-dir]   (default: docs/images)
Card text copies the real wording from apps/wb-bot/src/feishu/card-renderer.ts and
approval-gate/cards.ts (the UI is Chinese in both READMEs); only annotations are translated.
The header avatar is read from the pixel grid in apps/wb-bot/src/feishu/agent-avatars.ts.
"""
import math
import re
import sys
from pathlib import Path
from xml.sax.saxutils import escape

FONT = "-apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', 'Noto Sans CJK SC', 'Segoe UI', sans-serif"
MONO = "SFMono-Regular, Menlo, Consolas, monospace"
INK, GREY, LINE, PANEL, BLUE, BG = '#1f2329', '#646a73', '#dee0e3', '#f5f6f7', '#3370ff', '#ffffff'
ACCENT = '#e8f0ff'
# Light header tints standing in for the Feishu card templates.
HEADER = {'blue': '#e8f0ff', 'green': '#e3f6e8', 'orange': '#fff1e3'}
ROOT = Path(__file__).resolve().parents[2]


def load_avatar(agent='claude-code'):
    """The avatar grid and palette from agent-avatars.ts, so the figures match what Feishu shows."""
    src = (ROOT / 'apps/wb-bot/src/feishu/agent-avatars.ts').read_text('utf-8')
    bird = re.findall(r"'([.a-z]+)',", src[src.index('const BIRD'):src.index('];')])
    size = int(re.search(r'const SIZE = (\d+);', src).group(1))
    ox, oy = map(int, re.search(r'BIRD_OFFSET = \{ x: (\d+), y: (\d+) \}', src).groups())
    rgb = lambda m: '#%02x%02x%02x' % tuple(int(v) for v in m.split(',')[:3])
    fixed = {k: rgb(v) for k, v in re.findall(r"^  (\w): \[([\d, ]+)\],$", src[src.index('const FIXED'):], re.M)}
    line = re.search(rf"'{agent}': \{{ disc: \[([\d, ]+)\], body: \[([\d, ]+)\], wing: \[([\d, ]+)\]", src)
    disc, body, wing = (rgb(g) for g in line.groups())
    palette = {**fixed, 'c': disc, 'o': wing, 'b': body, 'd': wing}
    center = size / 2
    grid = []
    for y in range(size):
        row = ''
        for x in range(size):
            cell = bird[y - oy][x - ox] if 0 <= y - oy < len(bird) and 0 <= x - ox < len(bird[0]) else '.'
            if cell == '.':
                d = math.hypot(x + 0.5 - center, y + 0.5 - center)
                cell = '.' if d > center else ('o' if d > center - 1.2 else 'c')
            row += cell
        grid.append(row)
    return grid, palette


AVATAR = load_avatar()


class Svg:
    def __init__(self, w, h):
        self.w, self.h, self.parts = w, h, []

    def rect(self, x, y, w, h, fill=BG, stroke=LINE, rx=10, dash=None, sw=1):
        d = f' stroke-dasharray="{dash}"' if dash else ''
        self.parts.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="{rx}" fill="{fill}" stroke="{stroke}" stroke-width="{sw}"{d}/>')

    def text(self, x, y, s, size=13, color=INK, weight='normal', anchor='start', mono=False):
        fam = MONO if mono else FONT
        self.parts.append(f'<text x="{x}" y="{y}" font-family="{fam}" font-size="{size}" fill="{color}" font-weight="{weight}" text-anchor="{anchor}">{escape(s)}</text>')

    def line(self, x1, y1, x2, y2, color=LINE, sw=1, arrow=False, dash=None):
        m = ' marker-end="url(#arrow)"' if arrow else ''
        d = f' stroke-dasharray="{dash}"' if dash else ''
        self.parts.append(f'<line x1="{x1}" y1="{y1}" x2="{x2}" y2="{y2}" stroke="{color}" stroke-width="{sw}"{m}{d}/>')

    def path(self, d, color=GREY, sw=1.5, arrow=True):
        m = ' marker-end="url(#arrow)"' if arrow else ''
        self.parts.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{sw}"{m}/>')

    def circle(self, cx, cy, r, fill):
        self.parts.append(f'<circle cx="{cx}" cy="{cy}" r="{r}" fill="{fill}"/>')

    def button(self, x, y, w, label, primary=False, danger=False):
        if primary:
            self.rect(x, y, w, 30, fill=BLUE, stroke=BLUE, rx=6)
            self.text(x + w / 2, y + 20, label, 13, '#ffffff', anchor='middle')
        else:
            self.rect(x, y, w, 30, fill=BG, stroke='#d0d3d6', rx=6)
            self.text(x + w / 2, y + 20, label, 13, '#f54a45' if danger else INK, anchor='middle')

    def code_pill(self, x, y, s, size=12):
        w = len(s) * size * 0.62 + 12
        self.rect(x, y - size - 2, w, size + 8, fill=PANEL, stroke=LINE, rx=4)
        self.text(x + 6, y + 1, s, size, INK, mono=True)
        return w

    def avatar(self, x, y, px):
        grid, palette = AVATAR
        cell = px / len(grid)
        for j, row in enumerate(grid):
            for i, c in enumerate(row):
                if c != '.':
                    self.parts.append(f'<rect x="{x + i * cell:.2f}" y="{y + j * cell:.2f}" width="{cell + 0.05:.2f}" height="{cell + 0.05:.2f}" fill="{palette[c]}" shape-rendering="crispEdges"/>')

    def card_header(self, x, y, w, template, title, subtitle, size=14, avatar=True):
        """Card header: tinted band with the avatar, a bold title and a grey subtitle."""
        self.rect(x, y, w, 58, fill=HEADER[template], stroke=LINE, rx=12)
        self.rect(x + 1, y + 40, w - 2, 18, fill=HEADER[template], stroke=HEADER[template], rx=0)
        self.line(x, y + 58, x + w, y + 58)
        tx = x + 18
        if avatar:
            self.avatar(x + 16, y + 10, 26)
            tx = x + 50
        self.text(tx, y + 25, title, size, INK, 'bold')
        self.text(tx, y + 45, subtitle, size - 2, GREY)

    def note(self, x, y, lines, color=BLUE, size=13):
        for i, s in enumerate(lines):
            self.text(x, y + i * (size + 7), s, size, color, 'bold' if i == 0 else 'normal')

    def render(self):
        head = (f'<svg xmlns="http://www.w3.org/2000/svg" width="{self.w}" height="{self.h}" viewBox="0 0 {self.w} {self.h}">'
                '<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
                f'<path d="M0,0 L10,5 L0,10 z" fill="{GREY}"/></marker></defs>'
                f'<rect width="{self.w}" height="{self.h}" fill="#fafbfc" rx="12"/>')
        return head + ''.join(self.parts) + '</svg>\n'


L = {
    'zh': {
        'feishu': '飞书', 'you': '你', 'ask': '@my-bot 帮我看下这个报错',
        'computer': '你的电脑', 'wbbot_sub1': '长连接收消息', 'wbbot_sub2': '会话 · 卡片 · 审批',
        'agent_sub': '子进程', 'cwd': '工作目录 ~/code/my-repo', 'cwd_sub': 'agent 在这里读写文件、执行命令',
        'in': '消息事件', 'out': '更新卡片', 'spawn': '启动',
        'running': '运行中', 'finished': '结束后',
        'group': '# 项目群', 'teammate': '同事', 'g_ask': '@my-bot 帮我看下 CI 为什么红了',
        'g_follow': '@my-bot 把超时调到 10s 再跑一遍',
        'thread_note1': '回复挂进话题', 'thread_note2': '群里不刷屏',
        'session_note1': '在话题里接着 @', 'session_note2': '是同一个会话，带上下文',
        'wt_note': ['只读，打不了字', '链接 12 小时内有效', '默认只在本机打开'],
        'ap_note': ['只有四类操作会弹审批卡', '往 main 推代码 · 超时 10 分钟', '读写环境变量 · 超时 30 分钟', '升级外部依赖 · 超时 60 分钟', '删工作目录外的文件 · 超时 10 分钟', '超时默认拒绝'],
    },
    'en': {
        'feishu': 'Feishu', 'you': 'You', 'ask': '@my-bot fix this error',
        'computer': 'Your computer', 'wbbot_sub1': 'persistent connection', 'wbbot_sub2': 'sessions · cards · approvals',
        'agent_sub': 'child process', 'cwd': 'Working directory ~/code/my-repo', 'cwd_sub': 'the agent reads, writes and runs here',
        'in': 'events', 'out': 'card updates', 'spawn': 'spawns',
        'running': 'While running', 'finished': 'When finished',
        'group': '# project group', 'teammate': 'Teammate', 'g_ask': '@my-bot why is CI red?',
        'g_follow': '@my-bot raise the timeout to 10s and rerun',
        'thread_note1': 'Replies go into a thread', 'thread_note2': 'the group stays readable',
        'session_note1': '@ the bot again in the thread', 'session_note2': 'same session, same context',
        'wt_note': ['Read-only, no typing', 'The link works for 12 hours', 'Only on this computer by default'],
        'ap_note': ['Only four kinds of action ask', 'push to main · 10 min timeout', 'read/write env vars · 30 min', 'upgrade a dependency · 60 min', 'delete outside the cwd · 10 min', 'no answer means deny'],
    },
}


def how_it_works(t):
    s = Svg(820, 300)
    # Feishu side
    s.rect(20, 40, 210, 220, fill=BG)
    s.text(40, 70, t['feishu'], 15, INK, 'bold')
    s.circle(48, 104, 12, '#c9d7ff')
    s.text(48, 109, t['you'][0], 12, INK, anchor='middle')
    s.rect(66, 90, 150, 30, fill=ACCENT, stroke=ACCENT, rx=8)
    s.text(74, 110, t['ask'], 11.5, INK)
    s.rect(40, 140, 176, 100, fill=BG)
    s.rect(40, 140, 176, 40, fill=HEADER['blue'], stroke=LINE, rx=10)
    s.rect(41, 168, 174, 12, fill=HEADER['blue'], stroke=HEADER['blue'], rx=0)
    s.avatar(48, 147, 18)
    s.text(72, 158, 'Claude Code', 11, INK, 'bold')
    s.text(72, 173, '🟢 运行中', 10, GREY)
    s.text(50, 200, '⏳ Bash', 11, INK)
    s.text(50, 218, '🧰 调用工具中 · 00:05', 11, GREY)
    s.rect(50, 226, 36, 10, fill=BLUE, stroke=BLUE, rx=3)
    # Computer side
    s.rect(300, 16, 500, 268, fill='#ffffff', stroke='#9aa5b8', rx=14, dash='6 5', sw=1.5)
    s.text(320, 42, t['computer'], 15, INK, 'bold')
    s.rect(320, 70, 180, 84, fill=ACCENT, stroke=BLUE, rx=10)
    s.text(410, 100, 'wb-bot', 16, INK, 'bold', 'middle')
    s.text(410, 122, t['wbbot_sub1'], 12, GREY, anchor='middle')
    s.text(410, 140, t['wbbot_sub2'], 12, GREY, anchor='middle')
    for i, name in enumerate(['claude', 'codex']):
        y = 58 + i * 58
        s.rect(590, y, 190, 46, fill=BG, rx=10)
        s.text(606, y + 20, name, 14, INK, 'bold', mono=True)
        s.text(606, y + 37, t['agent_sub'], 11.5, GREY)
        s.path(f'M500,{112} C545,{112} 545,{y + 23} 586,{y + 23}')
    s.text(530, 80, t['spawn'], 11.5, GREY, anchor='middle')
    s.rect(320, 194, 460, 70, fill=PANEL, rx=10)
    s.text(340, 222, '📁 ' + t['cwd'], 13, INK, 'bold')
    s.text(340, 246, t['cwd_sub'], 12, GREY)
    s.path('M685,164 L685,190')
    # Flows between Feishu and the computer
    s.path('M230,95 L316,95', BLUE, 2)
    s.text(273, 85, t['in'], 11.5, BLUE, anchor='middle')
    s.path('M318,140 C268,140 268,190 222,190', BLUE, 2)
    s.text(262, 214, t['out'], 11.5, BLUE, anchor='middle')
    return s.render()


def run_cards(t):
    s = Svg(820, 470)
    s.text(30, 34, t['running'], 15, INK, 'bold')
    s.text(430, 34, t['finished'], 15, INK, 'bold')
    # running card
    s.rect(20, 48, 380, 250, fill=BG, rx=12)
    s.card_header(20, 48, 380, 'blue', 'Claude Code', '🟢 运行中 · #6110a170 · ~/code/demo')
    s.text(38, 134, '🧠 要新建 hello.txt 写入 hello，再读出来确认…', 12, GREY)
    s.text(38, 160, '⏳', 12)
    s.text(58, 160, 'Bash', 12, INK, 'bold')
    s.code_pill(96, 160, "printf 'hello\\n' > hello.txt && cat…", 11)
    s.text(38, 190, '🧰 调用工具中 · 00:05', 12, GREY)
    s.text(38, 214, '📥 已排队 1 条, 本轮结束后自动接着处理', 12, GREY)
    s.button(38, 248, 60, '停止', primary=True)
    # finished card
    s.rect(420, 48, 380, 410, fill=BG, rx=12)
    s.card_header(420, 48, 380, 'green', 'Claude Code', '✅ 完成 · #6110a170 · 00:12 · ~/code/demo')
    s.rect(438, 120, 344, 32, fill=BG, rx=8)
    s.text(452, 141, '🧠 思考过程  ⌄', 13, INK)
    s.rect(438, 160, 344, 32, fill=BG, rx=8)
    s.text(452, 181, '🧰 1 个工具调用  ⌄', 13, INK)
    s.text(438, 220, '已完成，输出是：', 13, INK)
    s.rect(438, 230, 344, 36, fill=PANEL, rx=6)
    s.text(452, 253, 'hello', 13, INK, mono=True)
    s.text(438, 292, 'claude-sonnet-4-6 · 新对话 · tokens 1.4k in / 136 out · $0.010', 11.5, GREY)
    s.text(438, 324, '📎 本轮产物', 12, GREY)
    s.code_pill(438, 356, 'hello.txt', 12)
    s.button(712, 336, 70, '发送')
    s.button(438, 400, 60, '继续', primary=True)
    s.button(506, 400, 60, '重试')
    s.button(574, 400, 74, '新会话')
    # caption-like hints on the left under the running card
    hints = {'zh': ['思考、最近 3 个工具调用、阶段和耗时随运行刷新', '结束后思考和工具收起，正文、用量和按钮留在卡上', '产物点「发送」才上传；按钮只有发起人能点'],
             'en': ['Reasoning, the last 3 tool calls, phase and time refresh live', 'At the end they fold away; answer, usage and buttons stay', 'Files upload only on Send; only the requester can press buttons']}
    lang = 'zh' if t['feishu'] == '飞书' else 'en'
    for i, h in enumerate(hints[lang]):
        s.text(24, 340 + i * 26, '· ' + h, 12.5, GREY)
    return s.render()


def group_thread(t):
    s = Svg(820, 400)
    s.rect(20, 20, 560, 362, fill=BG, rx=12)
    s.text(40, 50, t['group'], 14, INK, 'bold')
    s.line(20, 64, 580, 64)
    s.circle(54, 96, 14, '#ffd7a8')
    s.text(54, 101, t['teammate'][0], 12, INK, anchor='middle')
    s.text(78, 90, t['teammate'], 12, GREY)
    s.rect(78, 98, 300, 30, fill=ACCENT, stroke=ACCENT, rx=8)
    s.text(88, 118, t['g_ask'], 12.5, INK)
    s.text(78, 150, '💬 1 条话题回复' if t['feishu'] == '飞书' else '💬 1 thread reply', 12, BLUE)
    # thread panel
    s.rect(70, 162, 490, 206, fill=PANEL, stroke=PANEL, rx=10)
    s.circle(96, 190, 13, '#b9e5c8')
    s.text(96, 195, 'B', 12, INK, anchor='middle')
    s.text(116, 186, 'my-bot', 12, GREY)
    s.rect(116, 194, 420, 116, fill=BG, rx=10)
    s.rect(116, 194, 420, 44, fill=HEADER['green'], stroke=LINE, rx=10)
    s.rect(117, 224, 418, 14, fill=HEADER['green'], stroke=HEADER['green'], rx=0)
    s.avatar(128, 202, 26)
    s.text(162, 214, 'Claude Code', 12.5, INK, 'bold')
    s.text(162, 231, '✅ 完成 · ~/code/my-repo', 11, GREY)
    s.text(130, 258, 'tests/api.test.ts 的 fetchUser 用例超时（5s）…', 12, INK)
    s.button(130, 270, 60, '继续', primary=True)
    s.circle(96, 338, 13, '#ffd7a8')
    s.text(96, 343, t['teammate'][0], 12, INK, anchor='middle')
    s.rect(116, 322, 300, 30, fill=ACCENT, stroke=ACCENT, rx=8)
    s.text(126, 342, t['g_follow'], 12, INK)
    # annotations
    s.path('M600,150 L566,150', BLUE, 1.5)
    s.note(606, 146, [t['thread_note1'], t['thread_note2']])
    s.path('M600,338 L422,338', BLUE, 1.5)
    s.note(606, 320, [t['session_note1'], t['session_note2']])
    return s.render()


def approval(t):
    s = Svg(820, 300)
    s.rect(20, 20, 470, 260, fill=BG, rx=12)
    s.card_header(20, 20, 470, 'orange', '🚀 准备往 main 提交代码', '需要审批 · 约 9 分钟后自动拒绝', 15, avatar=False)
    s.text(38, 104, '批准 = 放行这次 push · 拒绝 = 终止这个 run', 13, INK)
    s.rect(38, 120, 434, 40, fill=PANEL, rx=6)
    s.text(52, 145, 'git push origin main', 13, INK, mono=True)
    s.text(38, 188, '🧠 claude-code · ~/code/my-repo', 12, GREY)
    s.button(38, 222, 60, '批准', primary=True)
    s.button(106, 222, 60, '拒绝')
    s.button(174, 222, 60, '转派')
    s.path('M560,150 L496,150', BLUE, 1.5)
    s.note(570, 80, t['ap_note'])
    return s.render()


def web_terminal(t):
    s = Svg(820, 330)
    # run card with the link button
    s.rect(20, 20, 300, 200, fill=BG, rx=12)
    s.card_header(20, 20, 300, 'blue', 'Claude Code', '🟢 运行中 · #8f0c2a1d · ~/code/demo', 13)
    s.text(38, 104, '⏳', 12)
    s.text(58, 104, 'Bash', 12, INK, 'bold')
    s.code_pill(96, 104, 'grep -rn TODO src | wc -l', 11)
    s.text(38, 134, '🧰 调用工具中 · 00:04', 12, GREY)
    s.button(38, 166, 60, '停止', primary=True)
    s.button(106, 166, 74, '看终端')
    s.path('M184,181 L356,181', BLUE, 1.5)
    # browser window with the terminal page
    term, fg, dim, accent = '#1e1e1e', '#d4d4d4', '#8a8a8a', '#d7875f'
    s.rect(360, 20, 440, 290, fill=term, stroke='#333333', rx=10)
    s.text(376, 42, '只读 · 200×50 · 10:40:12', 11, dim)
    s.line(360, 52, 800, 52, '#333333')
    rows = [
        (accent, '╭─ Claude Code ─────────────────────────╮'),
        (fg, '❯ 统计一下 src 里有多少个 TODO'),
        (fg, '⏺ Bash(grep -rn TODO src | wc -l)'),
        (dim, '  ⎿  12'),
        (accent, '✻ Thinking… (4s · esc to interrupt)'),
        (dim, '────────────────────────────────────────'),
        (fg, '❯ '),
        (dim, '────────────────────────────────────────'),
        (accent, '⏵⏵ bypass permissions on'),
    ]
    for i, (color, row) in enumerate(rows):
        s.text(376, 78 + i * 24, row, 12, color, mono=True)
    s.note(40, 260, t['wt_note'], BLUE, 12.5)
    return s.render()


FIGURES = {'how-it-works': how_it_works, 'run-card': run_cards, 'group-thread': group_thread, 'approval': approval, 'web-terminal': web_terminal}


def main(out: str = str(Path(__file__).resolve().parent)) -> None:
    out_dir = Path(out)
    out_dir.mkdir(parents=True, exist_ok=True)
    for name, fn in FIGURES.items():
        for lang, labels in L.items():
            suffix = '' if lang == 'zh' else '.en'
            (out_dir / f'{name}{suffix}.svg').write_text(fn(labels), 'utf-8')
    print(f'wrote {len(FIGURES) * len(L)} svg files to {out_dir}')


if __name__ == '__main__':
    main(*sys.argv[1:2])
