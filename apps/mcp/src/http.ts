// Streamable HTTP for MCP clients on this computer only. Every request passes, in order: the Host header names the bound
// loopback port; there is no Origin header (a browser page can never reach the tools, whatever DNS says); the bearer
// token matches; the token is under its rate; the body is at most 1 MiB; and a session id belongs to the token that
// opened it. Each session gets its own McpServer from `createServer`, so stdio and HTTP offer the same tools.
import { randomUUID } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { tokenFingerprint, verifyBearerToken } from './token.ts';

export const DEFAULT_MCP_PORT = 4328;
export const MCP_PATH = '/mcp';
export const MAX_BODY_BYTES = 1024 * 1024;

export interface McpHttpOptions {
  /** A new server with every tool registered; called once per session. */
  createServer: () => McpServer;
  /** The current token, read on every request so a rotation takes effect at once. */
  getToken: () => string | Promise<string>;
  /** Only 127.0.0.1 is accepted; anything else throws before a socket is opened. */
  host?: string;
  /** 4328 by default (4327 is the editor's); 0 picks a free port. */
  port?: number;
  /** Requests per token per second. Default 20. */
  rateLimitPerSecond?: number;
  maxBodyBytes?: number;
}

export interface McpHttpServer { readonly url: string; readonly port: number; sessionCount(): number; close(): Promise<void> }

interface Session { transport: StreamableHTTPServerTransport; server: McpServer; fingerprint: string }

class Refusal extends Error {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(status: number, message: string, headers: Record<string, string> = {}) { super(message); this.status = status; this.headers = headers; }
}

function send(res: ServerResponse, { status, message, headers }: Refusal) {
  if (res.headersSent) { res.destroy(); return; }
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
  res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
}

/** A sliding one-second window per token fingerprint. */
function rateLimiter(perSecond: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()) => {
    const recent = (hits.get(key) ?? []).filter(t => now - t < 1000);
    const allowed = recent.length < perSecond;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    return allowed;
  };
}

/** The body, stopped as soon as it passes `max`: a declared length is refused before reading, a stream at the byte. */
function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  const tooLarge = () => new Refusal(413, `The request body is larger than ${max} bytes`, { Connection: 'close' });
  const cutOff = () => new Refusal(400, 'The request body was cut off');
  if (Number(req.headers['content-length'] ?? 0) > max) return Promise.reject(tooLarge());
  // The handler awaits the token and session cleanup first, so the request may have ended or died before we listen.
  if (req.errored) return Promise.reject(req.errored);
  if ((req.destroyed || req.closed) && !req.complete) return Promise.reject(cutOff());
  if (req.readableEnded) return Promise.resolve(Buffer.alloc(0));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const cleanup = () => { req.off('data', onData); req.off('end', onEnd); req.off('error', onError); req.off('close', onClose); };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size <= max) { chunks.push(chunk); return; }
      cleanup();
      req.pause();
      reject(tooLarge());
    };
    const onEnd = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    // A client that disconnects mid-body never sends 'end'; settle instead of waiting forever.
    const onClose = () => { if (!req.complete) { cleanup(); reject(cutOff()); } };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('close', onClose);
  });
}

export async function createMcpHttpServer(options: McpHttpOptions): Promise<McpHttpServer> {
  const host = options.host ?? '127.0.0.1';
  if (host !== '127.0.0.1') throw new Error(`The MCP HTTP server listens on 127.0.0.1 only, not ${JSON.stringify(host)}`);
  const maxBody = options.maxBodyBytes ?? MAX_BODY_BYTES;
  const allow = rateLimiter(options.rateLimitPerSecond ?? 20);
  const sessions = new Map<string, Session>();
  /** Sessions ended because their token was rotated away; reusing one is a 403, not an unknown session. */
  const revoked = new Set<string>();
  let port = 0;

  const closeSession = async (id: string, revoke = false) => {
    const session = sessions.get(id);
    if (!session) return;
    sessions.delete(id);
    if (revoke) { revoked.add(id); if (revoked.size > 1000) revoked.delete(revoked.values().next().value!); }
    await session.transport.close().catch(() => {});
    await session.server.close().catch(() => {});
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (hostHeader !== `127.0.0.1:${port}` && hostHeader !== `localhost:${port}`) throw new Refusal(403, 'This Host is not allowed');
    if (req.headers.origin !== undefined) throw new Refusal(403, 'Requests from a web page are not accepted');
    let pathname: string;
    try { pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname; } catch { throw new Refusal(400, 'The request target is not a path'); }
    if (pathname !== MCP_PATH) throw new Refusal(404, 'Not found');
    if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') throw new Refusal(405, 'Method not allowed', { Allow: 'GET, POST, DELETE' });

    const token = await options.getToken();
    if (!verifyBearerToken(req.headers.authorization, token)) throw new Refusal(401, 'A valid bearer token is required', { 'WWW-Authenticate': 'Bearer' });
    const fingerprint = tokenFingerprint(token);
    if (!allow(fingerprint)) throw new Refusal(429, 'Too many requests', { 'Retry-After': '1' });
    // A rotated token ends every session the old one opened.
    for (const [id, session] of sessions) if (session.fingerprint !== fingerprint) await closeSession(id, true);

    let body: unknown;
    if (req.method === 'POST') {
      const raw = await readBody(req, maxBody);
      try { body = JSON.parse(raw.toString('utf8')); } catch { throw new Refusal(400, 'The body is not JSON'); }
    }

    const sessionId = req.headers['mcp-session-id'];
    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId);
      // Sessions of any other token were closed just above, so a session found here is this token's.
      if (!session) throw revoked.has(sessionId) ? new Refusal(403, 'This session belongs to another token') : new Refusal(404, 'Unknown session');
      await session.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) throw new Refusal(400, 'Start a session with an initialize request');

    const server = options.createServer();
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: id => { sessions.set(id, { transport, server, fingerprint }); },
      onsessionclosed: id => { void closeSession(id); },
    });
    try {
      await server.connect(transport);
      // connect() installs its own transport.onclose; chain onto it rather than being overwritten.
      const serverOnClose = transport.onclose;
      transport.onclose = () => { serverOnClose?.(); if (transport.sessionId) sessions.delete(transport.sessionId); };
      await transport.handleRequest(req, res, body);
    } finally {
      // An initialize that failed before the session was registered leaves nothing open.
      if (!transport.sessionId || !sessions.has(transport.sessionId)) {
        await transport.close().catch(() => {});
        await server.close().catch(() => {});
      }
    }
  };

  /** Requests still being handled; close() waits for them, so a handler that never settles shows up as a close that never ends. */
  const inFlight = new Set<Promise<void>>();
  const http = createHttpServer((req, res) => {
    const handled: Promise<void> = handle(req, res).catch((error: unknown) => {
      send(res, error instanceof Refusal ? error : new Refusal(500, 'Internal error'));
      if (error instanceof Refusal && error.status === 413) res.once('finish', () => req.socket.destroy());
    }).finally(() => { inFlight.delete(handled); });
    inFlight.add(handled);
  });
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(options.port ?? DEFAULT_MCP_PORT, host, () => { http.off('error', reject); resolve(); });
  });
  port = (http.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}${MCP_PATH}`,
    port,
    sessionCount: () => sessions.size,
    async close() {
      await Promise.all([...sessions.keys()].map(id => closeSession(id)));
      await new Promise<void>(resolve => { http.close(() => resolve()); http.closeAllConnections(); });
      await Promise.all(inFlight);
    },
  };
}
