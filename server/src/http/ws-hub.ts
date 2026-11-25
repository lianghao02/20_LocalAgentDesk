import type http from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  API_ROUTES,
  type AgentStreamEvent,
  type ApprovalDecision,
  type ApprovalScope,
  type WsClientMessage,
  type WsServerMessage,
} from '@local-agent-desk/shared';
import type { ServerDependencies } from '../contracts.js';
import { extractSessionToken } from './http-helpers.js';

export interface WsHubCallbacks {
  getBoundPort(): number;
  recordSecurityAudit(params: {
    action: string;
    summary: string;
    metadata?: Record<string, unknown>;
  }): void;
  onAbortThread(threadId: string): Promise<void>;
}

interface ClientSession {
  socket: WebSocket;
  subscribedThreads: Set<string>;
}

function writeRawUpgradeRejection(socket: Duplex, statusCode: number, statusText: string, body: string): void {
  const payload = JSON.stringify({ error: { code: statusText.toUpperCase().replace(/\s+/g, '_'), message: body } });
  socket.write(
    `HTTP/1.1 ${statusCode} ${statusText}\r\n` +
      'Content-Type: application/json; charset=utf-8\r\n' +
      `Content-Length: ${Buffer.byteLength(payload)}\r\n` +
      'Connection: close\r\n\r\n' +
      payload,
  );
  socket.destroy();
}

function isValidScope(scope: unknown): scope is ApprovalScope {
  return scope === 'once' || scope === 'turn-safe-edits';
}

/**
 * 本機 WebSocket 推播與互動中樞（嚴格驗證 Origin 與 Session Token）。
 */
export class WsHub {
  private readonly deps: ServerDependencies;
  private readonly callbacks: WsHubCallbacks;
  private readonly wss: WebSocketServer;
  private readonly clients = new Set<ClientSession>();

  constructor(deps: ServerDependencies, callbacks: WsHubCallbacks) {
    this.deps = deps;
    this.callbacks = callbacks;
    this.wss = new WebSocketServer({ noServer: true });
    this.wss.on('connection', (socket) => this.handleConnection(socket));
  }

  handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    const boundPort = this.callbacks.getBoundPort();
    let url: URL;
    try {
      url = new URL(req.url ?? '/', `http://127.0.0.1:${boundPort}`);
    } catch {
      writeRawUpgradeRejection(socket, 400, 'Bad Request', '無效的 WebSocket 請求 URL');
      return;
    }

    if (url.pathname !== API_ROUTES.WS) {
      writeRawUpgradeRejection(socket, 404, 'Not Found', '找不到對應的 WebSocket 端點');
      return;
    }

    // 1. CSWSH Origin 防護：若帶有非法 Origin（含 "" 或 "null"）一律拒絕 403
    const rawOrigin = req.headers.origin;
    if (rawOrigin !== undefined && !this.deps.securityGuard.validateOrigin(rawOrigin, boundPort)) {
      this.callbacks.recordSecurityAudit({
        action: 'ws.origin_blocked',
        summary: `拒絕非法 WebSocket Origin 連線：${String(rawOrigin)}`,
        metadata: { origin: rawOrigin, path: url.pathname },
      });
      writeRawUpgradeRejection(socket, 403, 'Forbidden', '禁止來自非白名單 Origin 的 WebSocket 連線');
      return;
    }

    // 2. Session Token 驗證（Header 或 ?token=）
    const token = extractSessionToken(req, url, { allowQueryParam: true });
    if (!this.deps.securityGuard.validateToken(token)) {
      this.callbacks.recordSecurityAudit({
        action: 'ws.token_rejected',
        summary: '拒絕無效或缺少 Session Token 的 WebSocket 連線',
        metadata: { path: url.pathname, hasToken: token !== null },
      });
      writeRawUpgradeRejection(socket, 401, 'Unauthorized', '無效或缺少 Session Token');
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wss.emit('connection', ws, req);
    });
  }

  private handleConnection(socket: WebSocket): void {
    const session: ClientSession = {
      socket,
      subscribedThreads: new Set<string>(),
    };
    this.clients.add(session);

    this.sendTo(socket, {
      type: 'connected',
      serverTime: new Date().toISOString(),
      serverVersion: this.deps.config.version,
    });

    socket.on('message', (data) => {
      void this.handleClientMessage(session, data.toString('utf8'));
    });

    socket.on('close', () => {
      this.clients.delete(session);
    });

    socket.on('error', () => {
      this.clients.delete(session);
    });
  }

  private async handleClientMessage(session: ClientSession, rawText: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      this.sendTo(session.socket, {
        type: 'error',
        code: 'INVALID_JSON',
        message: 'WebSocket 訊息必須為合法 JSON 格式',
      });
      return;
    }

    if (!parsed || typeof parsed !== 'object' || typeof (parsed as { type?: unknown }).type !== 'string') {
      this.sendTo(session.socket, {
        type: 'error',
        code: 'INVALID_MESSAGE',
        message: '缺少有效的 WebSocket 訊息 type 欄位',
      });
      return;
    }

    const msg = parsed as WsClientMessage;
    switch (msg.type) {
      case 'ping': {
        this.sendTo(session.socket, {
          type: 'pong',
          clientTime: typeof msg.clientTime === 'string' ? msg.clientTime : '',
          serverTime: new Date().toISOString(),
        });
        return;
      }

      case 'subscribe_thread': {
        if (typeof msg.threadId !== 'string' || msg.threadId.trim().length === 0) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'INVALID_THREAD_ID',
            message: 'subscribe_thread 缺少有效的 threadId',
          });
          return;
        }
        session.subscribedThreads.add(msg.threadId);
        let replayedCount = 0;
        if (typeof msg.afterSeq === 'number' && Number.isFinite(msg.afterSeq)) {
          const missedEvents = this.deps.auditStore.listStreamEvents(msg.threadId, msg.afterSeq);
          for (const event of missedEvents) {
            this.sendTo(session.socket, { type: 'stream_event', event });
            replayedCount += 1;
          }
        }
        this.sendTo(session.socket, {
          type: 'subscribed',
          threadId: msg.threadId,
          replayedCount,
        });
        return;
      }

      case 'unsubscribe_thread': {
        if (typeof msg.threadId === 'string') {
          session.subscribedThreads.delete(msg.threadId);
          this.sendTo(session.socket, {
            type: 'unsubscribed',
            threadId: msg.threadId,
          });
        }
        return;
      }

      case 'submit_approval': {
        if (
          typeof msg.requestId !== 'string' ||
          msg.requestId.trim().length === 0 ||
          (msg.decision !== 'approve' && msg.decision !== 'reject')
        ) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'INVALID_APPROVAL_PAYLOAD',
            message: 'submit_approval 參數格式錯誤',
          });
          return;
        }
        if (msg.scope !== undefined && !isValidScope(msg.scope)) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'INVALID_APPROVAL_SCOPE',
            message: '不允許的核准範圍 scope',
          });
          return;
        }

        const decision: ApprovalDecision = {
          requestId: msg.requestId,
          decision: msg.decision,
          scope: msg.scope,
          reason: typeof msg.reason === 'string' ? msg.reason : undefined,
          decidedBy: 'user',
          decidedAt: new Date().toISOString(),
        };

        try {
          // 由 ApprovalGate 統一持久化與寫入稽核，並透過 onRequestResolved 單次廣播 approval_updated
          this.deps.approvalGate.resolveApproval(decision);
        } catch (err) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'APPROVAL_RESOLVE_FAILED',
            message: err instanceof Error ? err.message : '核准決議提交失敗',
          });
        }
        return;
      }

      case 'abort_turn': {
        if (typeof msg.threadId !== 'string' || msg.threadId.trim().length === 0) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'INVALID_THREAD_ID',
            message: 'abort_turn 缺少有效的 threadId',
          });
          return;
        }
        try {
          await this.callbacks.onAbortThread(msg.threadId);
        } catch (err) {
          this.sendTo(session.socket, {
            type: 'error',
            code: 'ABORT_FAILED',
            message: err instanceof Error ? err.message : '中斷執行緒失敗',
            threadId: msg.threadId,
          });
        }
        return;
      }

      default: {
        this.sendTo(session.socket, {
          type: 'error',
          code: 'UNKNOWN_MESSAGE_TYPE',
          message: '不支援的 WebSocket 訊息類型',
        });
      }
    }
  }

  broadcastStreamEvent(event: AgentStreamEvent): void {
    const message: WsServerMessage = { type: 'stream_event', event };
    for (const client of this.clients) {
      if (client.subscribedThreads.has(event.threadId)) {
        this.sendTo(client.socket, message);
      }
    }
  }

  broadcastGlobal(message: WsServerMessage): void {
    for (const client of this.clients) {
      this.sendTo(client.socket, message);
    }
  }

  private sendTo(socket: WebSocket, message: WsServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  }

  async close(): Promise<void> {
    for (const client of this.clients) {
      try {
        client.socket.close(1001, 'Server shutting down');
      } catch {
        // 忽略已關閉連線
      }
    }
    this.clients.clear();

    await new Promise<void>((resolve) => {
      this.wss.close(() => resolve());
    });
  }
}
