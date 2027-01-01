// Incremental preview extraction and SSE streaming helper shared by /api/edits and /api/asks.

const KEEPALIVE_MS = 15_000;

function decodePartialJsonString(src, startIdx) {
  let idx = startIdx;
  let out = '';
  while (idx < src.length) {
    const ch = src[idx];
    if (ch === '"') return { value: out, end: idx + 1, closed: true };
    if (ch === '\\') {
      if (idx + 1 >= src.length) return { value: out, end: idx, closed: false };
      const next = src[idx + 1];
      if (next === '"') { out += '"'; idx += 2; continue; }
      if (next === '\\') { out += '\\'; idx += 2; continue; }
      if (next === '/') { out += '/'; idx += 2; continue; }
      if (next === 'b') { out += '\b'; idx += 2; continue; }
      if (next === 'f') { out += '\f'; idx += 2; continue; }
      if (next === 'n') { out += '\n'; idx += 2; continue; }
      if (next === 'r') { out += '\r'; idx += 2; continue; }
      if (next === 't') { out += '\t'; idx += 2; continue; }
      if (next === 'u') {
        if (idx + 6 > src.length) return { value: out, end: idx, closed: false };
        const hex = src.slice(idx + 2, idx + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) { out += String.fromCharCode(parseInt(hex, 16)); idx += 6; continue; }
        idx += 2; continue;
      }
      out += next;
      idx += 2;
      continue;
    }
    out += ch;
    idx++;
  }
  return { value: out, end: idx, closed: false };
}

function skipWs(src, idx) {
  while (idx < src.length && /\s/.test(src[idx])) idx++;
  return idx;
}

function skipJsonValue(src, idx) {
  idx = skipWs(src, idx);
  if (idx >= src.length) return idx;
  const ch = src[idx];
  if (ch === '"') return decodePartialJsonString(src, idx + 1).end;
  if (ch === '{' || ch === '[') {
    let depth = 0;
    let inStr = false;
    let esc = false;
    while (idx < src.length) {
      const c = src[idx++];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') {
        inStr = true;
      } else if (c === '{' || c === '[') {
        depth++;
      } else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) return idx;
      }
    }
    return idx;
  }
  while (idx < src.length && !/[,}\]\s]/.test(src[idx])) idx++;
  return idx;
}

/**
 * Extracts and JSON-unescapes the partial string value of top-level `"key":"..."` from an incomplete JSON stream.
 * Walks top-level object keys so occurrences inside earlier string values (such as `"quote"`) are never matched,
 * and stops cleanly before any incomplete escape sequence so partial tokens never show broken escapes.
 */
export function extractPartialJsonString(raw, key, { fallbackProse = false } = {}) {
  const input = String(raw ?? '');
  const stripped = input.replace(/^\s*```(?:json)?\s*/i, '');
  const trimmed = stripped.trimStart();
  if (!trimmed) return '';
  if (!trimmed.startsWith('{')) return fallbackProse ? stripped.replace(/\s*```\s*$/, '') : '';
  let idx = 1;
  while (idx < trimmed.length) {
    idx = skipWs(trimmed, idx);
    if (idx >= trimmed.length || trimmed[idx] === '}') return '';
    if (trimmed[idx] === ',') { idx++; continue; }
    if (trimmed[idx] !== '"') return '';
    const parsedKey = decodePartialJsonString(trimmed, idx + 1);
    if (!parsedKey.closed) return '';
    idx = skipWs(trimmed, parsedKey.end);
    if (trimmed[idx] !== ':') return '';
    idx = skipWs(trimmed, idx + 1);
    if (idx >= trimmed.length) return '';
    if (parsedKey.value === key) {
      if (trimmed[idx] !== '"') return '';
      return decodePartialJsonString(trimmed, idx + 1).value;
    }
    idx = skipJsonValue(trimmed, idx);
  }
  return '';
}

/** True when a request explicitly asks for an SSE stream via its Accept header. */
export function wantsEventStream(req) {
  return /\btext\/event-stream\b/i.test(String(req?.headers?.accept ?? ''));
}

const isDisconnected = (req, res) => Boolean(req?.destroyed || req?.aborted || res?.destroyed || res?.writableEnded);

/**
 * Streams a run over SSE (`event: chunk` / `event: done`).
 * Responds `204 No Content` when the provider does not support live streaming, signalling the client to fall back to polling.
 */
export function streamSessionSse({ req, res, agent, runId, getResult, onRunDone, formatChunk }) {
  if (isDisconnected(req, res)) {
    if (!res?.writableEnded && !res?.destroyed) res?.end?.();
    return true;
  }
  if (typeof agent?.subscribe !== 'function' || (!runId && !getResult())) {
    res.writeHead(204);
    res.end();
    return true;
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders?.();

  if (isDisconnected(req, res)) {
    if (!res.writableEnded && !res.destroyed) res.end();
    return true;
  }

  const existing = getResult();
  if (existing) {
    res.write(`event: done\ndata: ${JSON.stringify(existing)}\n\n`);
    res.end();
    return true;
  }

  return new Promise(resolve => {
    let closed = false;
    let unsubscribe = () => {};
    let keepalive = null;

    const finish = () => {
      if (closed) return;
      closed = true;
      if (keepalive !== null) { clearInterval(keepalive); keepalive = null; }
      unsubscribe();
      req.removeListener?.('close', finish);
      req.removeListener?.('aborted', finish);
      res.removeListener?.('close', finish);
      res.removeListener?.('error', finish);
      if (!res.writableEnded && !res.destroyed) res.end();
      resolve(true);
    };

    const sendEvent = (event, payload) => {
      if (closed || res.writableEnded || res.destroyed) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    };

    req.once?.('close', finish);
    req.once?.('aborted', finish);
    res.once?.('close', finish);
    res.once?.('error', finish);

    if (isDisconnected(req, res)) {
      finish();
      return;
    }

    keepalive = setInterval(() => {
      if (isDisconnected(req, res)) { finish(); return; }
      if (!closed) res.write(': keepalive\n\n');
    }, KEEPALIVE_MS);
    keepalive.unref?.();

    const unsub = agent.subscribe(runId, event => {
      if (closed) return;
      if (event.type === 'chunk') {
        sendEvent('chunk', formatChunk ? formatChunk(event) : { delta: event.delta, chars: event.text.length });
        return;
      }
      if (event.type === 'done') {
        const settled = getResult() ?? onRunDone(event.state);
        sendEvent('done', settled);
        finish();
      }
    });
    if (closed) unsub();
    else unsubscribe = unsub;
  });
}
