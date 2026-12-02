import { describe, expect, it, vi } from 'vitest';
import { AlertPayloadSchema } from '../../packages/core/src/run-observability/contracts.js';
import { pushAlert } from '../../packages/core/src/run-observability/alert-pusher.js';
import { formatDuration, renderAlertCard, renderAtUser } from '../../packages/core/src/run-observability/alert-card-renderer.js';

describe('T9 alert push success', () => {
  it('sends one card with operator mention and marks alerted', async () => {
    const payload = AlertPayloadSchema.parse({
      run_id: 'run-001',
      session_id: 'sid-001',
      reason: 'silent_timeout',
      last_output_at: null,
      elapsed_s: 301,
      exit_code: null,
      signal: null,
    });
    const sendMessage = vi.fn(async () => undefined);
    const onAlerted = vi.fn();
    await pushAlert(payload, {
      session: { session_id: 'sid-001', home_group_id: 'grp-001', operator: 'ou_abc12345', agent: 'claude-code' },
      dataDir: '/tmp',
      client: { sendMessage },
      alertEnabled: true,
      alreadyAlerted: false,
      onAlerted,
    });
    expect(sendMessage).toHaveBeenCalledTimes(1);
    const firstCallJson = JSON.stringify(sendMessage.mock.calls[0] ?? []);
    expect(firstCallJson).toContain('<at id=\\"ou_abc12345\\"></at>');
    expect(onAlerted).toHaveBeenCalledTimes(1);
  });

  it('falls back to plain text mention when operator is not ou_ prefixed', () => {
    expect(renderAtUser('alice')).toBe('alice');
  });

  it('says what happened and what to do instead of raw field names', () => {
    const card = renderAlertCard(AlertPayloadSchema.parse({
      run_id: '0f9e8d7c-6b5a-4321-8000-000000000000',
      session_id: 'sid-001',
      reason: 'exit_nonzero',
      last_output_at: null,
      elapsed_s: 534,
      exit_code: 1,
      signal: null,
    }), 'ou_abc12345');
    expect(card['header']).toEqual({
      title: { tag: 'plain_text', content: '⚠️ 任务异常结束' },
      subtitle: { tag: 'plain_text', content: '#0f9e8d7c · 运行了 8 分 54 秒' },
      template: 'red',
    });
    const body = JSON.stringify(card['body']);
    expect(body).toContain('你的任务异常结束了 (退出码 1)');
    expect(body).toContain('「重试」');
    expect(body).not.toMatch(/reason:|elapsed_s|suggest:/);
  });

  it('formats durations in words', () => {
    expect(formatDuration(45)).toBe('45 秒');
    expect(formatDuration(534)).toBe('8 分 54 秒');
    expect(formatDuration(3780)).toBe('1 小时 3 分');
    expect(formatDuration(7200)).toBe('2 小时');
  });
});
