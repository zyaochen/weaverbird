import { afterEach, describe, expect, it, vi } from 'vitest';
import pino from 'pino';
import { attachLogFile, logSink } from '../../apps/wb-bot/src/boot/log-sink.js';

describe('logSink', () => {
  afterEach(() => {
    attachLogFile(undefined);
    vi.restoreAllMocks();
  });

  it('writes module logs to stdout and, once attached, to the log file too', () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const file: string[] = [];
    const logger = pino({ level: 'info' }, logSink);

    logger.info('before file');
    attachLogFile({ write: (chunk: string) => file.push(chunk) });
    logger.info({ messageId: 'om_1' }, 'received lark message');

    expect(stdout).toHaveBeenCalledTimes(2);
    expect(file).toHaveLength(1);
    expect(JSON.parse(file[0]!)).toMatchObject({ msg: 'received lark message', messageId: 'om_1' });
  });
});
