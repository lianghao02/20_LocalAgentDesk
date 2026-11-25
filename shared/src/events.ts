import type { ApprovalDecision, ApprovalMode, ApprovalRequest } from './approval.js';
import type { CheckpointInfo } from './git.js';
import type { ProviderId, TokenUsage } from './providers.js';

/** 所有統一串流事件的共同基底欄位 */
export interface BaseStreamEvent {
  id: string;
  threadId: string;
  turnId: string;
  provider: ProviderId;
  timestamp: string;
  /** 單一 Thread 內單調遞增序號，供 WebSocket 斷線補播 */
  seq: number;
}

export interface InitStreamEvent extends BaseStreamEvent {
  type: 'init';
  sessionId?: string;
  modelId: string | null;
  cwd: string;
  approvalMode: ApprovalMode;
}

export interface TextDeltaStreamEvent extends BaseStreamEvent {
  type: 'text_delta';
  delta: string;
}

export interface ThoughtDeltaStreamEvent extends BaseStreamEvent {
  type: 'thought_delta';
  delta: string;
}

export interface ToolCallStreamEvent extends BaseStreamEvent {
  type: 'tool_call';
  callId: string;
  toolName: string;
  args: Record<string, unknown>;
  targetPaths?: string[];
  command?: string;
}

export interface ToolResultStreamEvent extends BaseStreamEvent {
  type: 'tool_result';
  callId: string;
  toolName: string;
  success: boolean;
  output: string;
  error?: string;
  durationMs?: number;
}

export interface ApprovalRequiredStreamEvent extends BaseStreamEvent {
  type: 'approval_required';
  request: ApprovalRequest;
}

export interface ApprovalResolvedStreamEvent extends BaseStreamEvent {
  type: 'approval_resolved';
  decision: ApprovalDecision;
}

export interface TerminalOutputStreamEvent extends BaseStreamEvent {
  type: 'terminal_output';
  stream: 'stdout' | 'stderr';
  chunk: string;
  command?: string;
  exitCode?: number | null;
}

export interface UsageUpdateStreamEvent extends BaseStreamEvent {
  type: 'usage_update';
  usage: TokenUsage;
  cumulativeUsage?: TokenUsage;
}

export interface CheckpointCreatedStreamEvent extends BaseStreamEvent {
  type: 'checkpoint_created';
  checkpoint: CheckpointInfo;
}

export interface ErrorStreamEvent extends BaseStreamEvent {
  type: 'error';
  code: string;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
}

export interface TurnCompletedStreamEvent extends BaseStreamEvent {
  type: 'turn_completed';
  status: 'completed' | 'aborted' | 'failed';
  finalText?: string;
  usage?: TokenUsage;
  durationMs: number;
}

/** 各 Provider Adapter 轉換後的統一串流事件聯合型別 */
export type AgentStreamEvent =
  | InitStreamEvent
  | TextDeltaStreamEvent
  | ThoughtDeltaStreamEvent
  | ToolCallStreamEvent
  | ToolResultStreamEvent
  | ApprovalRequiredStreamEvent
  | ApprovalResolvedStreamEvent
  | TerminalOutputStreamEvent
  | UsageUpdateStreamEvent
  | CheckpointCreatedStreamEvent
  | ErrorStreamEvent
  | TurnCompletedStreamEvent;

export type StreamEventType = AgentStreamEvent['type'];
