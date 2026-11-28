import { API_ROUTES, WS_TOKEN_QUERY_PARAM } from '@local-agent-desk/shared';

export interface AuthCredentials {
  baseUrl: string;
  token: string;
}

const SESSION_STORAGE_KEY = 'lad.session.auth.v1';
const LOOPBACK_BASE_URL_PATTERN = /^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})$/i;

/** 僅保存於記憶體中的當次工作階段憑證（嚴禁寫入 localStorage） */
let memoryAuth: AuthCredentials | null = null;

/**
 * 嚴格驗證伺服器位址僅能為本機迴路位址（http://127.0.0.1:<port> 或 http://localhost:<port>）。
 * 防止使用者誤填外部位址導致一次性 Session Token 外洩。
 */
export function isAllowedLoopbackBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  const match = LOOPBACK_BASE_URL_PATTERN.exec(trimmed);
  if (!match) {
    return false;
  }
  const port = Number(match[2]);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/** 正規化本機伺服器位址（移除尾端斜線）並驗證合法性 */
export function normalizeLoopbackBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/\/+$/, '');
  if (!isAllowedLoopbackBaseUrl(trimmed)) {
    throw new Error(
      `安全防線阻擋：僅允許連線至本機迴路位址（http://127.0.0.1:<port> 或 http://localhost:<port>），已拒絕「${rawUrl}」。`,
    );
  }
  return trimmed;
}

/** 取得預設本機伺服器位址（優先採用目前頁面同源位址，非本機則回退 http://127.0.0.1:4317） */
export function getDefaultBaseUrl(): string {
  if (typeof window !== 'undefined' && isAllowedLoopbackBaseUrl(window.location.origin)) {
    return window.location.origin.replace(/\/+$/, '');
  }
  return 'http://127.0.0.1:4317';
}

/**
 * 從網址列 hash（#token=<hex>）讀取啟動器傳入的一次性 Session Token，
 * 讀出後立即透過 history.replaceState 清除網址列，避免殘留於瀏覽歷史或截圖中。
 */
export function consumeTokenFromLocationHash(): { token: string | null; baseUrl: string | null } {
  if (typeof window === 'undefined') {
    return { token: null, baseUrl: null };
  }

  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) {
    return { token: null, baseUrl: null };
  }

  const hashBody = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash;
  const params = new URLSearchParams(hashBody);
  const token = params.get('token')?.trim() ?? null;
  const rawBaseUrl = params.get('baseUrl')?.trim() ?? null;

  if (token) {
    const cleanUrl = `${window.location.pathname}${window.location.search}`;
    try {
      window.history.replaceState(null, '', cleanUrl);
    } catch {
      // 忽略特定受限環境下的 replaceState 例外
    }
  }

  const validBaseUrl =
    rawBaseUrl && isAllowedLoopbackBaseUrl(rawBaseUrl)
      ? rawBaseUrl.replace(/\/+$/, '')
      : null;

  return { token: token && token.length > 0 ? token : null, baseUrl: validBaseUrl };
}

/**
 * 讀取初始連線憑證：
 * 1. 優先讀取網址列 #token=...（啟動器免貼 Token 模式）並立即清網址列
 * 2. 次之讀取記憶體快取
 * 3. 最後讀取同分頁 sessionStorage（供重新整理延續，嚴禁寫入 localStorage）
 */
export function loadInitialAuth(): AuthCredentials {
  const defaultBaseUrl = getDefaultBaseUrl();
  const fromHash = consumeTokenFromLocationHash();

  if (fromHash.token) {
    const creds: AuthCredentials = {
      baseUrl: fromHash.baseUrl ?? defaultBaseUrl,
      token: fromHash.token,
    };
    saveSessionAuth(creds);
    return creds;
  }

  if (memoryAuth) {
    return { ...memoryAuth };
  }

  if (typeof window !== 'undefined') {
    try {
      const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<AuthCredentials>;
        const baseUrl =
          typeof parsed.baseUrl === 'string' && isAllowedLoopbackBaseUrl(parsed.baseUrl)
            ? parsed.baseUrl.replace(/\/+$/, '')
            : defaultBaseUrl;
        const token = typeof parsed.token === 'string' ? parsed.token.trim() : '';
        if (token.length > 0) {
          memoryAuth = { baseUrl, token };
          return { ...memoryAuth };
        }
      }
    } catch {
      // sessionStorage 不可用或內容無效時忽略
    }
  }

  return { baseUrl: defaultBaseUrl, token: '' };
}

/** 取得目前記憶體中保存的認證憑證 */
export function getMemoryAuth(): AuthCredentials | null {
  return memoryAuth ? { ...memoryAuth } : null;
}

/**
 * 保存本次分頁工作階段憑證至記憶體與 sessionStorage（可選，絕不使用 localStorage）。
 */
export function saveSessionAuth(
  credentials: AuthCredentials,
  options: { persistInSessionStorage?: boolean } = {},
): AuthCredentials {
  const normalized: AuthCredentials = {
    baseUrl: normalizeLoopbackBaseUrl(credentials.baseUrl),
    token: credentials.token.trim(),
  };

  memoryAuth = normalized;

  if (typeof window !== 'undefined' && options.persistInSessionStorage !== false) {
    try {
      if (normalized.token.length > 0) {
        window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(normalized));
      } else {
        window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      }
    } catch {
      // 若瀏覽器停用 sessionStorage，仍可純記憶體運作
    }
  }

  return { ...normalized };
}

/** 清除記憶體與 sessionStorage 中的一次性憑證 */
export function clearSessionAuth(): void {
  memoryAuth = null;
  if (typeof window !== 'undefined') {
    try {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
    } catch {
      // 忽略清理例外
    }
  }
}

/** 依本機伺服器位址與一次性 Token 組合 WebSocket 連線 URL */
export function buildWsUrl(baseUrl: string, token: string): string {
  const normalizedBase = normalizeLoopbackBaseUrl(baseUrl);
  const wsOrigin = normalizedBase.replace(/^http:\/\//i, 'ws://');
  const query = new URLSearchParams({ [WS_TOKEN_QUERY_PARAM]: token.trim() });
  return `${wsOrigin}${API_ROUTES.WS}?${query.toString()}`;
}
