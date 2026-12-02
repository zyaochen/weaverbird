import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

/**
 * Minimal JSON-RPC 2.0 over newline-delimited JSON, the transport of the Agent Client Protocol
 * (https://agentclientprotocol.com). Only what the ACP bridge needs: requests with responses,
 * notifications both ways, and answering requests the agent sends to the client.
 */

type JsonRpcId = number | string;

type JsonRpcMessage = {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

export class AcpRpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'AcpRpcError';
  }
}

/** JSON-RPC "method not found"; returned for client methods we do not offer (fs/*, terminal/*). */
export const METHOD_NOT_FOUND = -32601;

export type AcpHandlers = {
  /** A request from the agent; resolve with the result, or throw AcpRpcError. */
  onRequest(method: string, params: unknown): Promise<unknown>;
  onNotification(method: string, params: unknown): void;
};

export class AcpConnection {
  private nextId = 0;
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private closedError: Error | null = null;

  constructor(
    input: Readable,
    private readonly output: Writable,
    private readonly handlers: AcpHandlers,
  ) {
    const lines = createInterface({ input });
    lines.on('line', (line) => this.receive(line));
    lines.on('close', () => this.close(new Error('agent closed its output')));
  }

  request<T = unknown>(method: string, params: unknown): Promise<T> {
    if (this.closedError) return Promise.reject(this.closedError);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closedError) return;
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** Fails every pending request; later requests fail at once. */
  close(error: Error): void {
    if (this.closedError) return;
    this.closedError = error;
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
  }

  private send(message: JsonRpcMessage): void {
    this.output.write(`${JSON.stringify(message)}\n`);
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      // Agents sometimes log to stdout; anything that is not JSON-RPC is not ours to answer.
      return;
    }
    if (typeof message !== 'object' || message === null) return;
    if (typeof message.method === 'string') {
      if (message.id === undefined || message.id === null) {
        this.handlers.onNotification(message.method, message.params);
        return;
      }
      void this.answer(message.id, message.method, message.params);
      return;
    }
    if (message.id === undefined || message.id === null) return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    if (message.error) waiter.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data));
    else waiter.resolve(message.result);
  }

  private async answer(id: JsonRpcId, method: string, params: unknown): Promise<void> {
    try {
      const result = await this.handlers.onRequest(method, params);
      if (!this.closedError) this.send({ jsonrpc: '2.0', id, result: result ?? null });
    } catch (error) {
      if (this.closedError) return;
      const rpc = error instanceof AcpRpcError ? error : new AcpRpcError(-32603, error instanceof Error ? error.message : String(error));
      this.send({ jsonrpc: '2.0', id, error: { code: rpc.code, message: rpc.message, ...(rpc.data !== undefined ? { data: rpc.data } : {}) } });
    }
  }
}
