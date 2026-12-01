/**
 * Destination for the module-level loggers (transport, event-handler, …). They are created at
 * import time, before createLogger() opens the log file, so they write here: stdout until the
 * file is ready, then stdout and the file. Without this a bot running as a service (stdout
 * discarded) would only have boot lines in its log file.
 */
type Sink = { write(chunk: string): unknown };

let file: Sink | undefined;

export const logSink = {
  write(chunk: string): void {
    process.stdout.write(chunk);
    file?.write(chunk);
  },
};

export function attachLogFile(stream: Sink | undefined): void {
  file = stream;
}
