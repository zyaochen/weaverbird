import { describe, expect, it } from 'vitest';
import { stopMessage } from '../../packages/core/src/runner/stop-signal.js';
import { describeRunError } from '../../apps/wb-bot/src/feishu/error-text.js';
import { createInitialState, type StreamState } from '../../apps/wb-bot/src/feishu/stream-state.js';

function failed(errorMessage: string, overrides: Partial<StreamState> = {}): StreamState {
  return { ...createInitialState('claude-code', 'Claude Code', 'Claude Code'), terminalState: 'error', errorMessage, ...overrides };
}

describe('describeRunError', () => {
  it('says nothing more about a stop the header already shows', () => {
    expect(describeRunError(failed(stopMessage('user'), { stopState: 'stopped' }))).toBeNull();
    expect(describeRunError(failed(stopMessage('user')))).toEqual({ headline: '⏹ 任务已被停止' });
  });

  it('explains a shutdown stop and offers a retry', () => {
    expect(describeRunError(failed(stopMessage('shutdown')))).toEqual({
      headline: '⏹ wb-bot 重启或关闭, 这次任务被停了',
      hint: '点「重试」重新跑这条消息',
    });
  });

  it('translates the approval deny reasons', () => {
    expect(describeRunError(failed('approval timeout'))?.headline).toBe('🛑 审批超时, 已按拒绝处理, 任务已停止');
    expect(describeRunError(failed('denied by configured approver'))?.headline).toBe('🛑 审批被拒绝, 任务已停止');
    expect(describeRunError(failed('approval dispatch failed'))?.headline).toBe('🛑 审批卡没发出去, 已按拒绝处理, 任务已停止');
  });

  it('folds the output of a crashed agent', () => {
    expect(describeRunError(failed('child exited with code 1\nline a\nline b'))).toEqual({
      headline: '❌ agent 进程异常退出 (退出码 1)',
      detail: 'line a\nline b',
      collapsed: true,
      hint: '点「重试」再跑一次, 或点「新会话」换个干净的上下文; 反复出现就发 /logs 看日志',
    });
    expect(describeRunError(failed('child exited with code 137'))).not.toHaveProperty('detail');
  });

  it('names the setup page claude stopped at and says who has to answer it', () => {
    expect(describeRunError(failed('claude stopped at a setup page (login)\n Select login method:'))).toEqual({
      headline: '❌ claude 没启动起来: 停在登录页',
      detail: 'Select login method:',
      collapsed: true,
      hint: '这一页要人来答, bot 不替你选。在这台电脑的终端里用同样的命令和环境跑一次 claude, 走完登录和首次设置, 再点「重试」',
    });
    expect(describeRunError(failed('claude stopped at a setup page (theme)'))?.headline).toBe('❌ claude 没启动起来: 停在首次运行的主题选择页');
  });

  it('tells a used-up quota, a lost login and a full context apart from a crash', () => {
    expect(describeRunError(failed("You've hit your session limit · resets 3pm"))).toMatchObject({
      headline: '⏳ 额度用完了, 这一轮没有跑完',
      detail: "You've hit your session limit · resets 3pm",
    });
    expect(describeRunError(failed("You're out of extra usage · resets 3pm"))?.headline).toBe('⏳ 额度用完了, 这一轮没有跑完');
    expect(describeRunError(failed('Credit balance is too low'))?.headline).toBe('⏳ 额度用完了, 这一轮没有跑完');
    expect(describeRunError(failed('Not logged in · Please run /login'))?.headline).toBe('❌ claude 没有登录, 或者凭证失效了');
    expect(describeRunError(failed('Prompt is too long'))?.headline).toBe('❌ 上下文太长, claude 接不下去了');
    // Long output that only mentions a limit is not claude's own error line.
    expect(describeRunError(failed(`${'log line\n'.repeat(60)}usage limit reached`))?.headline).toBe('❌ 出错了');
  });

  it('points at doctor when the agent command cannot start', () => {
    expect(describeRunError(failed('spawn failed: spawn claude ENOENT'))).toMatchObject({
      headline: '❌ agent 命令没能启动',
      detail: 'spawn claude ENOENT',
    });
  });

  it('keeps unknown errors verbatim', () => {
    expect(describeRunError(failed('API Error: 529 overloaded'))).toMatchObject({ headline: '❌ 出错了', detail: 'API Error: 529 overloaded' });
  });

  it('drops the hint once the follow-up buttons are gone', () => {
    expect(describeRunError(failed('API Error: 529 overloaded', { stopState: 'stopping' }))).not.toHaveProperty('hint');
  });

  it('leaves system cards to their own text', () => {
    expect(describeRunError({ ...failed('watchdog auto-recovered stale run'), agentId: 'system' })).toBeNull();
  });
});
