import type { ApprovalDecision, ApprovalRequest, ApprovalScope } from './approval.js';
import type { AgentStreamEvent } from './events.js';
import type { ProviderHealthStatus, Thread } from './providers.js';

/** HTTP Header 與 WebSocket 認證欄位常數 */
export const SESSION_TOKEN_HEADER = 'x-local-agent-token' as const;
export const WS_TOKEN_QUERY_PARAM = 'token' as const;

/** 前端送往本機後端的 WebSocket 訊息 */
export type WsClientMessage =
  | {
      type: 'ping';
      clientTime: string;
    }
  | {
      type: 'subscribe_thread';
      threadId: string;
      /** 若指定序號，後端將先補播該序號之後的遺漏事件 */
      afterSeq?: number;
    }
  | {
      type: 'unsubscribe_thread';
      threadId: string;
    }
  | {
      type: 'submit_approval';
      requestId: string;
      decision: 'approve' | 'reject';
      scope?: ApprovalScope;
      reason?: string;
    }
  | {
      type: 'abort_turn';
      threadId: string;
    };

/** 本機後端推送往前端的 WebSocket 訊息 */
export type WsServerMessage =
  | {
      type: 'connected';
      serverTime: string;
      serverVersion: string;
    }
  | {
      type: 'pong';
      clientTime: string;
      serverTime: string;
    }
  | {
      type: 'subscribed';
      threadId: string;
      replayedCount: number;
    }
  | {
      type: 'unsubscribed';
      threadId: string;
    }
  | {
      type: 'stream_event';
      event: AgentStreamEvent;
    }
  | {
      type: 'approval_updated';
      request: ApprovalRequest;
      decision?: ApprovalDecision;
    }
  | {
      type: 'thread_updated';
      thread: Thread;
    }
  | {
      type: 'doctor_updated';
      providers: ProviderHealthStatus[];
    }
  | {
      type: 'error';
      code: string;
      message: string;
      threadId?: string;
    };
