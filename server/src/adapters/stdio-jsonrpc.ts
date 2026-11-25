import type { ChildProcess } from 'node:child_process';
import { spawnSafeCli } from './cli-utils.js';
import { killChildProcessTree, type KillProcessTreeResult } from './process-tree.js';

export type JsonRpcId = string | number;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcIncomingRequest {
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  method: string;
  params?: unknown;
}

export class JsonRpcProtocolError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'JsonRpcProtocolError';
    this.code = code;
    this.data = data;
  }
}

export interface StdioJsonRpcClientOptions {
  command: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
  killTimeoutMs?: number;
  maxStderrBytes?: number;
}

interface PendingRpcRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout | null;
  cleanupAbort: (() => void) | null;
}

export type IncomingRequestHandler = (
  request: JsonRpcIncomingRequest,
) => Promise<unknown> | unknown;

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const DEFAULT_KILL_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_STDERR_BYTES = 32 * 1024;

/**
 * 穩健的 NDJSON stdio JSON-RPC 2.0 雙向客戶端：
 * - 支援請求／回應匹配與逾時／AbortSignal 控制
 * - 支援串流通知監聽（onNotification）
 * - 支援雙向接收 Agent 主動發起的權限／核准請求（onRequest）並回傳結果或錯誤
 * - 收集有上限的 stderr 串流緩衝
 * - 關閉時透過 killProcessTree 確保 Windows 行程樹完整清除
 */
export class StdioJsonRpcClient {
  private readonly options: StdioJsonRpcClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly killTimeoutMs: number;
  private readonly maxStderrBytes: number;

  private child: ChildProcess | null = null;
  private nextId = 1;
  private stdoutBuffer = '';
  private stderrBuffer = '';
  private closed = false;
  private exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;

  private readonly pendingRequests = new Map<JsonRpcId, PendingRpcRequest>();
  private readonly notificationListeners = new Set<(notification: JsonRpcNotification) => void>();
  private readonly stderrListeners = new Set<(chunk: string) => void>();
  private readonly exitListeners = new Set<
    (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void
  >();
  private requestHandler: IncomingRequestHandler | null = null;

  constructor(options: StdioJsonRpcClientOptions) {
    this.options = options;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.killTimeoutMs = options.killTimeoutMs ?? DEFAULT_KILL_TIMEOUT_MS;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  get isRunning(): boolean {
    return this.child !== null && !this.closed && this.exitInfo === null;
  }

  getStderrBuffer(): string {
    return this.stderrBuffer;
  }

  async start(): Promise<void> {
    if (this.child) {
      return;
    }

    const child = await spawnSafeCli(this.options.command, this.options.args, {
      cwd: this.options.cwd,
      env: this.options.env ? { ...process.env, ...this.options.env } : process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');

    child.stdout?.on('data', (chunk: string) => {
      this.handleStdoutChunk(chunk);
    });

    child.stderr?.on('data', (chunk: string) => {
      this.appendStderr(chunk);
      for (const listener of this.stderrListeners) {
        try {
          listener(chunk);
        } catch {
          // 忽略單一監聽器例外
        }
      }
    });

    child.once('error', (err) => {
      this.rejectAllPending(new Error(`JSON-RPC 子程序啟動或通訊錯誤：${err.message}`));
    });

    child.once('close', (code, signal) => {
      this.exitInfo = { code, signal };
      this.closed = true;
      const reason = new Error(
        `JSON-RPC 子程序已結束（code=${String(code)}, signal=${String(signal)}）${
          this.stderrBuffer.trim() ? `：${this.stderrBuffer.trim().slice(-400)}` : ''
        }`,
      );
      this.rejectAllPending(reason);
      for (const listener of this.exitListeners) {
        try {
          listener({ code, signal, stderr: this.stderrBuffer });
        } catch {
          // 忽略單一監聽器例外
        }
      }
    });
  }

  sendRequest<T = unknown>(
    method: string,
    params?: unknown,
    options?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<T> {
    if (!this.isRunning || !this.child?.stdin) {
      return Promise.reject(new Error(`JSON-RPC 子程序未運行，無法送出請求：${method}`));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(new Error(`JSON-RPC 請求已被中斷：${method}`));
    }

    const id = this.nextId++;
    const timeoutMs = options?.timeoutMs ?? this.requestTimeoutMs;

    return new Promise<T>((resolve, reject) => {
      const pending: PendingRpcRequest = {
        method,
        resolve: resolve as (value: unknown) => void,
        reject,
        timer: null,
        cleanupAbort: null,
      };

      if (timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          this.takePending(id);
          reject(new Error(`JSON-RPC 請求逾時（${timeoutMs}ms）：${method}`));
        }, timeoutMs);
      }

      if (options?.signal) {
        const onAbort = () => {
          this.takePending(id);
          reject(new Error(`JSON-RPC 請求已中斷：${method}`));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        pending.cleanupAbort = () => options.signal?.removeEventListener('abort', onAbort);
      }

      this.pendingRequests.set(id, pending);

      const payload: Record<string, unknown> = {
        jsonrpc: '2.0',
        id,
        method,
      };
      if (params !== undefined) {
        payload.params = params;
      }

      try {
        this.writeFrame(payload);
      } catch (err) {
        this.takePending(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  sendNotification(method: string, params?: unknown): void {
    if (!this.isRunning || !this.child?.stdin) {
      return;
    }
    const payload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
    };
    if (params !== undefined) {
      payload.params = params;
    }
    try {
      this.writeFrame(payload);
    } catch {
      // 忽略已關閉管線的寫入例外
    }
  }

  onNotification(listener: (notification: JsonRpcNotification) => void): () => void {
    this.notificationListeners.add(listener);
    return () => {
      this.notificationListeners.delete(listener);
    };
  }

  onRequest(handler: IncomingRequestHandler | null): () => void {
    this.requestHandler = handler;
    return () => {
      if (this.requestHandler === handler) {
        this.requestHandler = null;
      }
    };
  }

  onStderr(listener: (chunk: string) => void): () => void {
    this.stderrListeners.add(listener);
    return () => {
      this.stderrListeners.delete(listener);
    };
  }

  onExit(
    listener: (info: { code: number | null; signal: NodeJS.Signals | null; stderr: string }) => void,
  ): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async close(timeoutMs = this.killTimeoutMs): Promise<KillProcessTreeResult> {
    this.closed = true;
    this.rejectAllPending(new Error('JSON-RPC 客戶端已主動關閉'));

    const child = this.child;
    if (!child) {
      return { killed: true, pids: [] };
    }

    try {
      child.stdin?.end();
    } catch {
      // 忽略
    }

    if (this.exitInfo !== null) {
      return { killed: true, pids: typeof child.pid === 'number' ? [child.pid] : [] };
    }

    // 短暫等待優雅關閉，否則透過 killProcessTree 強制清理完整行程樹
    const exitedCleanly = await new Promise<boolean>((resolve) => {
      const waitTimer = setTimeout(() => resolve(false), 150);
      child.once('close', () => {
        clearTimeout(waitTimer);
        resolve(true);
      });
    });

    if (exitedCleanly) {
      return { killed: true, pids: typeof child.pid === 'number' ? [child.pid] : [] };
    }

    return await killChildProcessTree(child, timeoutMs);
  }

  private writeFrame(payload: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed || !this.child.stdin.writable) {
      throw new Error('JSON-RPC stdin 串流不可寫入');
    }
    this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private handleStdoutChunk(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).replace(/\r$/, '').trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      newlineIndex = this.stdoutBuffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // 部分 CLI 啟動時可能輸出非 JSON 雜訊行，轉記錄到 stderr 緩衝而不中斷連線
      this.appendStderr(`[stdout-non-json] ${line}\n`);
      return;
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return;
    }

    const msg = parsed as Record<string, unknown>;
    const hasId = typeof msg.id === 'string' || typeof msg.id === 'number';
    const hasMethod = typeof msg.method === 'string';

    // 1. 伺服器主動發起的雙向請求（例如核准回呼或權限請求）
    if (hasId && hasMethod) {
      void this.handleIncomingRequest({
        id: msg.id as JsonRpcId,
        method: msg.method as string,
        params: msg.params,
      });
      return;
    }

    // 2. 對應先前送出請求的回應
    if (hasId && ('result' in msg || 'error' in msg)) {
      const pending = this.takePending(msg.id as JsonRpcId);
      if (!pending) {
        return;
      }
      if ('error' in msg && msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Partial<JsonRpcErrorObject>;
        pending.reject(
          new JsonRpcProtocolError(
            typeof errObj.code === 'number' ? errObj.code : -32000,
            typeof errObj.message === 'string' ? errObj.message : '未知 JSON-RPC 錯誤',
            errObj.data,
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 3. 單向通知事件
    if (hasMethod) {
      const notification: JsonRpcNotification = {
        method: msg.method as string,
        params: msg.params,
      };
      for (const listener of this.notificationListeners) {
        try {
          listener(notification);
        } catch {
          // 忽略單一監聽器例外
        }
      }
    }
  }

  private async handleIncomingRequest(request: JsonRpcIncomingRequest): Promise<void> {
    if (!this.requestHandler) {
      this.safeSendError(request.id, -32601, `未註冊請求處理器：${request.method}`);
      return;
    }

    try {
      const result = await this.requestHandler(request);
      if (!this.closed) {
        this.writeFrame({
          jsonrpc: '2.0',
          id: request.id,
          result: result ?? {},
        });
      }
    } catch (err) {
      if (this.closed) {
        return;
      }
      if (err instanceof JsonRpcProtocolError) {
        this.safeSendError(request.id, err.code, err.message, err.data);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        this.safeSendError(request.id, -32000, message);
      }
    }
  }

  private safeSendError(id: JsonRpcId, code: number, message: string, data?: unknown): void {
    try {
      const errorObj: Record<string, unknown> = { code, message };
      if (data !== undefined) {
        errorObj.data = data;
      }
      this.writeFrame({
        jsonrpc: '2.0',
        id,
        error: errorObj,
      });
    } catch {
      // 忽略已關閉串流
    }
  }

  private takePending(id: JsonRpcId): PendingRpcRequest | null {
    const entry = this.pendingRequests.get(id);
    if (!entry) {
      return null;
    }
    this.pendingRequests.delete(id);
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    if (entry.cleanupAbort) {
      entry.cleanupAbort();
      entry.cleanupAbort = null;
    }
    return entry;
  }

  private rejectAllPending(reason: Error): void {
    const entries = [...this.pendingRequests.values()];
    this.pendingRequests.clear();
    for (const entry of entries) {
      if (entry.timer) {
        clearTimeout(entry.timer);
      }
      if (entry.cleanupAbort) {
        entry.cleanupAbort();
      }
      entry.reject(reason);
    }
  }

  private appendStderr(chunk: string): void {
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > this.maxStderrBytes) {
      this.stderrBuffer = this.stderrBuffer.slice(this.stderrBuffer.length - this.maxStderrBytes);
    }
  }
}
