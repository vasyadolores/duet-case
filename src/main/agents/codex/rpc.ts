import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';

// JSON-RPC 2.0 поверх stdio: одно сообщение — одна строка JSON.
export interface RpcMessage {
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
  }
}

/** Ответа не было за отведённое время: сервер мог всё же принять запрос. */
export class RpcTimeoutError extends Error {
  constructor(readonly method: string, timeoutMs: number) {
    super(`Codex не ответил на ${method} за ${Math.round(timeoutMs / 1000)} с`);
  }
}

export class JsonRpcConnection extends EventEmitter<{
  notification: [string, unknown];
  request: [number | string, string, unknown];
  closed: [];
}> {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  private closed = false;

  constructor(private readonly input: Readable, private readonly output: Writable) {
    super();
    createInterface({ input }).on('line', (line) => this.onLine(line));
    input.once('close', () => this.close());
    output.on('error', () => this.close());
  }

  request<T>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Соединение с Codex закрыто'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  respond(id: number | string, result: unknown): void {
    this.write({ id, result });
  }

  respondError(id: number | string, code: number, message: string): void {
    this.write({ id, error: { code, message } });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Соединение с Codex закрыто'));
    }
    this.pending.clear();
    this.emit('closed');
  }

  private write(msg: RpcMessage): void {
    if (this.closed) return;
    try {
      this.output.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
    } catch {
      this.close();
    }
  }

  private onLine(line: string): void {
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    if (msg.method !== undefined && msg.id !== undefined) {
      this.emit('request', msg.id, msg.method, msg.params);
    } else if (msg.method !== undefined) {
      this.emit('notification', msg.method, msg.params);
    } else if (typeof msg.id === 'number' && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result);
    }
  }
}
