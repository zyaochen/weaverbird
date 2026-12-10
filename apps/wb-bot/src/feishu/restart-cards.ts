import { buttonRow, callbackButton, renderCard } from './card-renderer.js';
import { createInitialState, type StreamState } from './stream-state.js';

export function renderRestartedCard(mode: 'resumed' | 'lost', runIdShort?: string, agentId?: string, displayName?: string): Record<string, unknown> {
  if (mode === 'resumed') {
    const name = displayName ?? agentId ?? 'Weaverbird';
    const text = `⏳ 服务重启, ${name} 任务 ${runIdShort ?? ''} 仍在运行中, 请稍候`;
    return renderCard({
      ...createInitialState(agentId ?? 'system', name, name),
      text,
      stopState: 'running',
      terminalState: 'running',
    });
  }
  // M13-I: "lost" 卡也带 dismiss, 避免"请重发"死胡同.
  const text = '⚠️ 服务重启了, 这次卡已经断了。\n把你刚才的 prompt 再发一次, 我会当新任务跑。';
  return renderCardWithButtons({
    ...createInitialState('system', 'Weaverbird', 'bot'),
    text,
    stopState: 'running',
    terminalState: 'error',
    errorMessage: '服务重启',
  }, [
    { action: 'watchdog_dismiss', label: '知道了', value: runIdShort ? { runId: runIdShort } : {} },
  ]);
}

// M13-D (2026-08-04): watchdog/restart 卡带"下一步"按钮 — PRD §2.7 礼仪 "@ 必
// 带'下一步动作'"。按钮 callback 由 handleCardAction 处理:
//   - action='watchdog_dismiss': 关卡片
//   - action='watchdog_retry':  重发原 prompt(当前版本 toast 提示重发;未来接
//     session/operator 壳回到 handleMessage).
function renderActionButtons(actions: Array<{ action: string; label: string; primary?: boolean; value?: Record<string, unknown> }>): Record<string, unknown> {
  return buttonRow(actions.map((button) => callbackButton(
    button.label,
    { action: button.action, ...button.value },
    button.primary ? 'primary_filled' : 'default',
  )));
}

function renderCardWithButtons(state: StreamState, actions: Array<{ action: string; label: string; primary?: boolean; value?: Record<string, unknown> }>): Record<string, unknown> {
  const base = renderCard(state);
  const baseBody = (base['body'] as { elements?: Array<Record<string, unknown>> }) ?? { elements: [] };
  baseBody.elements = [...(baseBody.elements ?? []), renderActionButtons(actions)];
  return base;
}

export function renderWatchdogRecoveredCard(runIdShort?: string, runId?: string): Record<string, unknown> {
  const text = `⚠️ 任务 ${runIdShort ?? ''} 卡死了, 我帮你把它停了。\n如果想重跑, 直接再发一次 prompt 即可, 不用手动清现场。`;
  return renderCardWithButtons({
    ...createInitialState('system', 'Weaverbird', 'bot'),
    text,
    stopState: 'stopped',
    terminalState: 'error',
    errorMessage: 'watchdog auto-recovered stale run',
  }, [
    { action: 'watchdog_dismiss', label: '知道了', value: runId ? { runId } : {} },
  ]);
}

export function renderWatchdogEscalatedCard(runIdShort?: string, runId?: string): Record<string, unknown> {
  const text = `⛔ 任务 ${runIdShort ?? ''} 这个人反复卡死, 我已停了自动重试并通知 bot 拥有者。\n需要的话你点下面重试, 或者等 owner 看一下后台。`;
  return renderCardWithButtons({
    ...createInitialState('system', 'Weaverbird', 'bot'),
    text,
    stopState: 'stopped',
    terminalState: 'error',
    errorMessage: 'watchdog auto-recovery disabled after repeated stale detection',
  }, [
    { action: 'watchdog_retry', label: '重试', primary: true, value: runId ? { runId } : {} },
    { action: 'watchdog_dismiss', label: '先这样', value: runId ? { runId } : {} },
  ]);
}
