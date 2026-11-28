export {
  buildWsUrl,
  clearSessionAuth,
  consumeTokenFromLocationHash,
  getDefaultBaseUrl,
  getMemoryAuth,
  isAllowedLoopbackBaseUrl,
  loadInitialAuth,
  normalizeLoopbackBaseUrl,
  saveSessionAuth,
  type AuthCredentials,
} from './auth.js';
export { ApiClientError, DeskApiClient } from './client.js';
export {
  DeskWsClient,
  type WsConnectionStatus,
  type WsMessageListener,
  type WsStatusListener,
} from './ws-client.js';
