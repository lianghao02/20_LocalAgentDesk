import fs from 'node:fs';
import type http from 'node:http';
import path from 'node:path';
import {
  SESSION_TOKEN_HEADER,
  WS_TOKEN_QUERY_PARAM,
  type ApiErrorResponse,
} from '@local-agent-desk/shared';

/** 額外相容的 Session Token HTTP 標頭名稱 */
export const ALT_SESSION_TOKEN_HEADER = 'x-session-token';

/** 結構化 HTTP 業務與安全錯誤 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

export function applySecurityHeaders(res: http.ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

export function applyCorsHeaders(res: http.ServerResponse, origin: string | undefined): void {
  if (!origin) {
    return;
  }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    `Content-Type, Authorization, ${SESSION_TOKEN_HEADER}, ${ALT_SESSION_TOKEN_HEADER}`,
  );
}

export function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  if (res.writableEnded) {
    return;
  }
  applySecurityHeaders(res);
  const body = JSON.stringify(payload);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

export function sendError(
  res: http.ServerResponse,
  statusCode: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): void {
  const body: ApiErrorResponse = {
    error: details ? { code, message, details } : { code, message },
  };
  sendJson(res, statusCode, body);
}

/**
 * 從 HTTP / WebSocket 請求擷取 Session Token。
 * 支援 Authorization: Bearer <token>、x-local-agent-token、x-session-token；
 * 僅在 allowQueryParam 為 true（WebSocket Upgrade）時額外讀取 ?token=。
 */
export function extractSessionToken(
  req: http.IncomingMessage,
  url: URL,
  options?: { allowQueryParam?: boolean },
): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  const primaryHeader = req.headers[SESSION_TOKEN_HEADER];
  if (typeof primaryHeader === 'string' && primaryHeader.trim().length > 0) {
    return primaryHeader.trim();
  }

  const altHeader = req.headers[ALT_SESSION_TOKEN_HEADER];
  if (typeof altHeader === 'string' && altHeader.trim().length > 0) {
    return altHeader.trim();
  }

  if (options?.allowQueryParam) {
    const queryToken = url.searchParams.get(WS_TOKEN_QUERY_PARAM);
    if (queryToken && queryToken.trim().length > 0) {
      return queryToken.trim();
    }
  }

  return null;
}

export async function readJsonBody<T = Record<string, unknown>>(
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : (chunk as Buffer);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      throw new HttpError(413, 'PAYLOAD_TOO_LARGE', `請求內容超過上限（${maxBytes} bytes）`);
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (raw.length === 0) {
    return {} as T;
  }

  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new HttpError(400, 'INVALID_JSON', '請求主體必須為 JSON 物件');
    }
    return parsed as T;
  } catch (err) {
    if (err instanceof HttpError) {
      throw err;
    }
    throw new HttpError(400, 'INVALID_JSON', '無效的 JSON 請求格式');
  }
}

const STATIC_MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * 僅在前端建置目錄存在時，安全提供靜態資源（嚴禁目錄穿越）。
 */
export function tryServeStaticAsset(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  webDistDir: string,
  pathname: string,
): boolean {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return false;
  }
  if (!fs.existsSync(webDistDir)) {
    return false;
  }

  const cleanRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let decodedRel: string;
  try {
    decodedRel = decodeURIComponent(cleanRel);
  } catch {
    return false;
  }

  if (decodedRel.includes('\0')) {
    return false;
  }

  const resolvedDist = path.resolve(webDistDir);
  const candidatePath = path.resolve(resolvedDist, decodedRel);
  const distPrefix = resolvedDist.endsWith(path.sep) ? resolvedDist : `${resolvedDist}${path.sep}`;

  if (
    candidatePath !== resolvedDist &&
    !candidatePath.toLowerCase().startsWith(distPrefix.toLowerCase())
  ) {
    return false;
  }

  let fileToServe = candidatePath;
  if (!fs.existsSync(fileToServe) || !fs.statSync(fileToServe).isFile()) {
    const fallbackIndex = path.join(resolvedDist, 'index.html');
    if (fs.existsSync(fallbackIndex) && fs.statSync(fallbackIndex).isFile()) {
      fileToServe = fallbackIndex;
    } else {
      return false;
    }
  }

  const ext = path.extname(fileToServe).toLowerCase();
  const contentType = STATIC_MIME_TYPES[ext] ?? 'application/octet-stream';
  const content = fs.readFileSync(fileToServe);

  applySecurityHeaders(res);
  res.statusCode = 200;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Length', content.length);
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(content);
  }
  return true;
}
