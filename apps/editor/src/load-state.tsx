import { useEffect, useState } from 'react';

// Loading and load-failure states shared by the list, the ledger and the proposals (spec D-13, D-14).

export type LoadFailure = { kind: 'offline' | 'server'; detail: string };

// fetch() rejects with a TypeError when it never reached the server; anything else is the server answering badly.
export function loadFailure(error: unknown, status?: number): LoadFailure {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof TypeError) return { kind: 'offline', detail };
  return { kind: 'server', detail: status ? `${status} ${detail}`.trim() : detail };
}

// GET a JSON page and keep the failure kind. Throws a tagged error so callers can tell offline from server errors.
export async function getJson<T>(url: string): Promise<T> {
  let r: Response;
  try { r = await fetch(url); } catch (e) { throw Object.assign(new Error((e as Error).message), { failure: loadFailure(e) }); }
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(body.error ?? `HTTP ${r.status}`), { failure: loadFailure(new Error(body.error ?? ''), r.status) });
  return body as T;
}

export function failureOf(e: unknown): LoadFailure {
  return (e as { failure?: LoadFailure })?.failure ?? loadFailure(e);
}

// Nothing for the first 300ms (most loads finish by then), then 「読み込み中…」 where the first row would start.
export function Loading() {
  const [shown, setShown] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShown(true), 300); return () => clearTimeout(t); }, []);
  return <p className="load-state load-pending" role="status" aria-live="polite">{shown ? '読み込み中…' : ''}</p>;
}

const sentence = {
  offline: '通信できません。接続が戻ったら、もう一度読んでください。',
  server: 'サーバーでエラーが起きました。少し待ってから、もう一度読んでください。',
};

export function LoadError({ what, failure, onRetry, retrying }: { what: string; failure: LoadFailure; onRetry: () => void; retrying?: boolean }) {
  return <div className="load-state load-error" role="alert">
    <h2>{what}を読めませんでした</h2>
    <p>{sentence[failure.kind]}</p>
    <div className="load-actions">
      <button type="button" onClick={onRetry} disabled={retrying}>もう一度読む</button>
      {failure.detail && <details><summary>詳細</summary><pre>{failure.detail}</pre></details>}
    </div>
  </div>;
}
