import type {
  ApprovalScope,
  WsClientMessage,
  WsServerMessage,
} from '@local-agent-desk/shared';
import { buildWsUrl, type AuthCredentials } from './auth.js';

export type WsConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'auth-error';

export type WsMessageListener = (message: WsServerMessage) => void;
export type WsStatusListener = (status: WsConnectionStatus, detail?: string) => void;

const HEARTBEAT_INTERVAL_MS = 25_000;
const BASE_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 15_000;
const MAX_CONSECUTIVE_PREOPEN_FAILURES = 4;

/**
 * LocalAgentDesk WebSocket 客戶端：
 * - 自動組裝 ws://127.0.0.1:<port>/ws?token=<token>
 * - 自動心跳 ping、斷線指數退避重連
 * - 自動追蹤每個 Thread 已接收之最新 seq，重連後自動 subscribe_thread 並帶入 afterSeq 補播遺漏事件
 */
export class DeskWsClient {
  private credentials: AuthCredentials | null = null;
  private socket: WebSocket | null = null;
  private status: WsConnectionStatus = 'disconnected';
  private manualClosed = false;
  private reconnectAttempt = 0;
  private consecutivePreOpenFailures = 0;
  private reconnectTimer: number | null = null;
  private heartbeatTimer: number | null = null;

  private activeThreadId: string | null = null;
  private readonly lastSeqByThread = new Map<string, number>();

  private readonly messageListeners = new Set<WsMessageListener>();
  private readonly statusListeners = new Set<WsStatusListener>();

  getStatus(): WsConnectionStatus {
    return this.status;
  }

  isConnected(): boolean {
    return this.status === 'connected' && this.socket?.readyState === WebSocket.OPEN;
  }

  onMessage(listener: WsMessageListener): () => void {
    this.messageListeners.add(listener);
    return () => {
      this.messageListeners.delete(listener);
    };
  }

  onStatusChange(listener: WsStatusListener): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  connect(credentials: AuthCredentials): void {
    this.disconnect();
    this.credentials = {
      baseUrl: credentials.baseUrl,
      token: credentials.token.trim(),
    };
    this.manualClosed = false;
    this.reconnectAttempt = 0;
    this.consecutivePreOpenFailures = 0;
    this.openSocket();
  }

  disconnect(): void {
    this.manualClosed = true;
    this.clearTimers();
    if (this.socket) {
      const target = this.socket;
      this.socket = null;
      target.onopen = null;
      target.onmessage = null;
      target.onerror = null;
      target.onclose = null;
      try {
        target.close(1000, 'client disconnect');
      } catch {
        // 忽略關閉例外
      }
    }
    this.setStatus('disconnected');
  }

  subscribeThread(threadId: string, afterSeq?: number): void {
    if (this.activeThreadId && this.activeThreadId !== threadId) {
      this.sendRaw({ type: 'unsubscribe_thread', threadId: this.activeThreadId });
    }
    this.activeThreadId = threadId;

    const effectiveAfterSeq =
      afterSeq !== undefined ? afterSeq : this.lastSeqByThread.get(threadId);
    if (effectiveAfterSeq !== undefined) {
      this.lastSeqByThread.set(threadId, effectiveAfterSeq);
    }

    if (this.isConnected()) {
      this.sendRaw({
        type: 'subscribe_thread',
        threadId,
        ...(effectiveAfterSeq !== undefined ? { afterSeq: effectiveAfterSeq } : {}),
      });
    }
  }

  unsubscribeThread(threadId: string): void {
    if (this.activeThreadId === threadId) {
      this.activeThreadId = null;
    }
    if (this.isConnected()) {
      this.sendRaw({ type: 'unsubscribe_thread', threadId });
    }
  }

  resetThreadSeq(threadId: string): void {
    this.lastSeqByThread.delete(threadId);
  }

  submitApproval(payload: {
    requestId: string;
    decision: 'approve' | 'reject';
    scope?: ApprovalScope;
    reason?: string;
  }): boolean {
    return this.sendRaw({
      type: 'submit_approval',
      requestId: payload.requestId,
      decision: payload.decision,
      ...(payload.scope ? { scope: payload.scope } : {}),
      ...(payload.reason ? { reason: payload.reason } : {}),
    });
  }

  abortTurn(threadId: string): boolean {
    return this.sendRaw({
      type: 'abort_turn',
      threadId,
    });
  }

  private openSocket(): void {
    if (this.manualClosed || !this.credentials || !this.credentials.token) {
      return;
    }

    let wsUrl: string;
    try {
      wsUrl = buildWsUrl(this.credentials.baseUrl, this.credentials.token);
    } catch (err) {
      this.setStatus(
        'auth-error',
        err instanceof Error ? err.message : '無效的本機 WebSocket 位址',
      );
      return;
    }

    this.setStatus(this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting');

    let opened = false;
    const ws = new WebSocket(wsUrl);
    this.socket = ws;

    ws.onopen = () => {
      if (this.socket !== ws) {
        return;
      }
      opened = true;
      this.reconnectAttempt = 0;
      this.consecutivePreOpenFailures = 0;
      this.setStatus('connected');
      this.startHeartbeat();

      if (this.activeThreadId) {
        const lastSeq = this.lastSeqByThread.get(this.activeThreadId);
        this.sendRaw({
          type: 'subscribe_thread',
          threadId: this.activeThreadId,
          ...(lastSeq !== undefined ? { afterSeq: lastSeq } : {}),
        });
      }
    };

    ws.onmessage = (event) => {
      if (this.socket !== ws) {
        return;
      }
      let parsed: WsServerMessage;
      try {
        parsed = JSON.parse(String(event.data)) as WsServerMessage;
      } catch {
        return;
      }

      if (parsed.type === 'stream_event') {
        const prev = this.lastSeqByThread.get(parsed.event.threadId) ?? 0;
        if (parsed.event.seq > prev) {
          this.lastSeqByThread.set(parsed.event.threadId, parsed.event.seq);
        }
      }

      for (const listener of this.messageListeners) {
        try {
          listener(parsed);
        } catch {
          // 單一監聽器錯誤不中斷其他事件處理
        }
      }
    };

    ws.onerror = () => {
      // 錯誤收斂統一由 onclose 處理
    };

    ws.onclose = () => {
      if (this.socket !== ws) {
        return;
      }
      this.socket = null;
      this.stopHeartbeat();

      if (this.manualClosed) {
        this.setStatus('disconnected');
        return;
      }

      if (!opened) {
        this.consecutivePreOpenFailures += 1;
        if (this.consecutivePreOpenFailures >= MAX_CONSECUTIVE_PREOPEN_FAILURES) {
          this.setStatus(
            'auth-error',
            'WebSocket 連續握手失敗，請確認本機後端仍在運行且 Session Token 與 Origin 正確。',
          );
          return;
        }
      }

      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.manualClosed) {
      return;
    }
    this.reconnectAttempt += 1;
    const delay = Math.min(
      BASE_RECONNECT_DELAY_MS * 2 ** (this.reconnectAttempt - 1),
      MAX_RECONNECT_DELAY_MS,
    );
    this.setStatus('reconnecting', `即時通道中斷，將於 ${Math.round(delay / 1000)} 秒後自動重連…`);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = window.setInterval(() => {
      if (this.isConnected()) {
        this.sendRaw({ type: 'ping', clientTime: new Date().toISOString() });
      }
    }, HEARTBEAT_INTERVAL_MS);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer !== null) {
      window.clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private clearTimers(): void {
    this.stopHeartbeat();
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private sendRaw(message: WsClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    try {
      this.socket.send(JSON.stringify(message));
      return true;
    } catch {
      return false;
    }
  }

  private setStatus(next: WsConnectionStatus, detail?: string): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      try {
        listener(next, detail);
      } catch {
        // 忽略狀態監聽器例外
      }
    }
  }
}
