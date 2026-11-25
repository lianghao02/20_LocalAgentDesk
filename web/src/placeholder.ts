import type {
  AgentStreamEvent,
  ApprovalMode,
  ProviderHealthStatus,
  ServerInfoResponse,
  WsClientMessage,
  WsServerMessage,
} from '@local-agent-desk/shared';
import { DEFAULT_APPROVAL_MODE } from '@local-agent-desk/shared';

/**
 * 第 2 輪前端（Vite + React）接手前的型別驗證佔位檔。
 * 確認 web workspace 可正確引用 @local-agent-desk/shared 契約。
 */
export interface WebBootstrapContract {
  readonly defaultApprovalMode: ApprovalMode;
  readonly serverInfo: ServerInfoResponse | null;
  readonly providers: ProviderHealthStatus[];
  readonly lastEvent: AgentStreamEvent | null;
  readonly sampleClientMessage: WsClientMessage;
  readonly sampleServerMessage: WsServerMessage | null;
}

export function createPlaceholderState(): WebBootstrapContract {
  return {
    defaultApprovalMode: DEFAULT_APPROVAL_MODE,
    serverInfo: null,
    providers: [],
    lastEvent: null,
    sampleClientMessage: {
      type: 'ping',
      clientTime: new Date(0).toISOString(),
    },
    sampleServerMessage: null,
  };
}
