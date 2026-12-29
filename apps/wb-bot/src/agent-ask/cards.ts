import { buttonRow, callbackButton, collapsiblePanel } from '../feishu/card-renderer.js';
import { getAgentDisplay } from '../agent-display.js';
import type { AskQuestion, AskRequestRecord } from './store.js';

export const AGENT_ASK_ANSWER_ACTION = 'agent_ask_answer';

/** A lone single-choice question with at most this many options gets one button per option. */
const MAX_BUTTON_OPTIONS = 4;

export type AskFormValue = Record<string, unknown>;

function plain(content: string): Record<string, unknown> {
  return { tag: 'plain_text', content };
}

/** Collapse option descriptions into a panel when they would push the buttons off a phone screen. */
const LONG_OPTION_DESCRIPTIONS_CHARS = 280;

function questionElements(question: AskQuestion, prefix = ''): Array<Record<string, unknown>> {
  const title = `${prefix}${question.header ? `**${question.header}** · ${question.question}` : `**${question.question}**`}`;
  const described = question.options.filter((option) => option.description);
  if (described.length === 0) return [{ tag: 'markdown', content: title }];
  const detail = described.map((option) => `- **${option.label}**: ${option.description}`).join('\n');
  if (detail.length <= LONG_OPTION_DESCRIPTIONS_CHARS) {
    return [{ tag: 'markdown', content: `${title}\n${described.map((option) => `- ${option.label}: ${option.description}`).join('\n')}` }];
  }
  return [
    { tag: 'markdown', content: title },
    collapsiblePanel(`📖 查看各选项说明 (${described.length} 项)`, detail),
  ];
}

export function usesOptionButtons(request: AskRequestRecord): boolean {
  const [only] = request.questions;
  return request.questions.length === 1 && !only!.multiSelect && only!.options.length <= MAX_BUTTON_OPTIONS;
}

function questionForm(request: AskRequestRecord): Record<string, unknown> {
  const elements: Array<Record<string, unknown>> = [];
  request.questions.forEach((question, index) => {
    const prefix = request.questions.length > 1 ? `${index + 1}. ` : '';
    elements.push(...questionElements(question, prefix));
    elements.push({
      tag: question.multiSelect ? 'multi_select_static' : 'select_static',
      name: `q${index}`,
      placeholder: plain(question.multiSelect ? '可多选' : '请选择'),
      width: 'fill',
      options: question.options.map((option, optionIndex) => ({ text: plain(option.label), value: String(optionIndex) })),
    });
    elements.push({ tag: 'input', name: `q${index}_other`, placeholder: plain('其他 (可选): 直接写你的答案'), width: 'fill' });
  });
  elements.push({
    tag: 'button',
    text: plain('提交'),
    type: 'primary_filled',
    name: 'ask_submit',
    form_action_type: 'submit',
    behaviors: [{ type: 'callback', value: { action: AGENT_ASK_ANSWER_ACTION, requestId: request.requestId } }],
  });
  return { tag: 'form', name: 'ask_form', elements };
}

export function renderAskCard(request: AskRequestRecord): Record<string, unknown> {
  const buttons = usesOptionButtons(request);
  const how = buttons ? '点一个选项, 或者直接在这里回复文字' : '选好后点提交, 或者直接在这里回复文字';
  const elements: Array<Record<string, unknown>> = [
    { tag: 'markdown', content: `<at id="${request.userOpenId}"></at> ${how}, 回答后它接着做` },
  ];
  if (buttons) {
    const question = request.questions[0]!;
    elements.push(...questionElements(question));
    elements.push(buttonRow(question.options.map((option, index) => (
      callbackButton(option.label, { action: AGENT_ASK_ANSWER_ACTION, requestId: request.requestId, index }, index === 0 ? 'primary_filled' : 'default')
    ))));
  } else {
    elements.push(questionForm(request));
  }
  return {
    schema: '2.0',
    config: { wide_screen_mode: true, summary: { content: `${request.agentId} 有问题要问你` } },
    header: {
      title: plain(`❓ ${getAgentDisplay(request.agentId).emoji} ${request.agentId} 有问题要问你`),
      subtitle: plain('30 分钟内没回答, 它会把问题写进回复然后结束这一轮'),
      template: 'blue',
    },
    body: { elements },
  };
}

/** resolutionReason of a question whose hook stopped waiting: answered or cancelled in the terminal. */
export const ASK_HOOK_GONE_REASON = 'no longer awaited';

const RESOLVED_HEADER: Record<string, { label: string; template: string }> = {
  answered: { label: '✅ 已回答', template: 'green' },
  expired: { label: '⌛ 没等到回答', template: 'grey' },
  cancelled: { label: '⏹ 已作废', template: 'grey' },
};

export function renderAskResolvedCard(request: AskRequestRecord): Record<string, unknown> {
  const header = RESOLVED_HEADER[request.status] ?? { label: request.status, template: 'grey' };
  const lines = request.questions.map((question) => {
    const answer = request.answers?.[question.question];
    return answer ? `**${question.question}**\n→ ${answer}` : `**${question.question}**`;
  });
  const footnote = request.resolutionReason === ASK_HOOK_GONE_REASON
    ? '已经在电脑上回答或取消了, 这张卡不用再管'
    : request.status === 'expired'
      ? '30 分钟内没收到回答, 已让它把问题写进回复'
      : request.status === 'cancelled'
        ? '任务已经结束, 这个问题不用再回答'
        : request.answeredBy ? `由 <at id="${request.answeredBy}"></at> 回答` : null;
  return {
    schema: '2.0',
    config: { wide_screen_mode: true },
    header: { title: plain(`${header.label} · ${request.agentId} 的问题`), template: header.template },
    body: {
      elements: [
        { tag: 'markdown', content: lines.join('\n\n') },
        ...(footnote ? [{ tag: 'markdown', content: footnote, text_size: 'notation' }] : []),
      ],
    },
  };
}

function selectedIndexes(value: unknown): number[] {
  const raw = Array.isArray(value) ? value : value === undefined || value === null || value === '' ? [] : [value];
  return raw.map((item) => Number(item)).filter((item) => Number.isInteger(item));
}

/** Answers from the form card; `missing` is the 1-based number of the first question left empty. */
export function answersFromForm(request: AskRequestRecord, formValue: AskFormValue): { answers: Record<string, string> } | { missing: number } {
  const answers: Record<string, string> = {};
  for (const [index, question] of request.questions.entries()) {
    const labels = selectedIndexes(formValue[`q${index}`])
      .map((optionIndex) => question.options[optionIndex]?.label)
      .filter((label): label is string => Boolean(label));
    const other = formValue[`q${index}_other`];
    const parts = [...labels, ...(typeof other === 'string' && other.trim() ? [other.trim()] : [])];
    if (parts.length === 0) return { missing: index + 1 };
    answers[question.question] = parts.join(', ');
  }
  return { answers };
}

export function answersFromOption(request: AskRequestRecord, optionIndex: number): Record<string, string> | null {
  const [question] = request.questions;
  const label = question?.options[optionIndex]?.label;
  return question && label ? { [question.question]: label } : null;
}

/** A text reply answers every question with the same words. */
export function answersFromText(request: AskRequestRecord, text: string): Record<string, string> {
  return Object.fromEntries(request.questions.map((question) => [question.question, text.trim()]));
}
