import { useEffect, useState } from 'react';
import { t } from './i18n';

// Loading and load-failure states shared by the list, the ledger and the proposals (spec D-13, D-14).

export type LoadFailure = { kind: 'offline' | 'server'; detail: string };

// fetch() rejects with a TypeError when it never reached the server; anything else is the server answering badly.
export function loadFailure(error: unknown, status?: number): LoadFailure {
  const detail = error instanceof Error ? error.message : String(error);
  if (error instanceof TypeError) return { kind: 'offline', detail };
  return { kind: 'server', detail: status ? `${status} ${detail}`.trim() : detail };
}

// GET a JSON page and keep the failure kind. Anything that is not the expected JSON (a proxy or login page, a cut-off body)
// counts as the server answering badly, so the caller shows a load error instead of crashing on a half value.
export async function getJson<T>(url: string, valid: (body: any) => boolean, init?: RequestInit): Promise<T> {
  let r: Response;
  try { r = await fetch(url, init); } catch (e) { throw Object.assign(new Error((e as Error).message), { failure: loadFailure(e) }); }
  const text = await r.text().catch(() => '');
  let body: any = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  const message = body && typeof body === 'object' && typeof body.error === 'string' ? body.error : '';
  // The writing folder went away while the app ran: the welcome screen at / says so and lets the writer choose again.
  if (r.status === 409 && body?.code === 'missingFolder') { location.assign('/'); return new Promise<never>(() => {}); }
  if (!r.ok) throw Object.assign(new Error(message || `HTTP ${r.status}`), { failure: { kind: 'server', detail: `${r.status} ${message}`.trim() } satisfies LoadFailure });
  if (!body || typeof body !== 'object' || !valid(body)) throw Object.assign(new Error('unexpected response'), { failure: { kind: 'server', detail: `${r.status} ${t('load.unexpected')}` } satisfies LoadFailure });
  return body as T;
}

export function failureOf(e: unknown): LoadFailure {
  return (e as { failure?: LoadFailure })?.failure ?? loadFailure(e);
}

// Nothing for the first 300ms (most loads finish by then), then the loading text where the first row would start.
export function Loading() {
  const [shown, setShown] = useState(false);
  useEffect(() => { const t = setTimeout(() => setShown(true), 300); return () => clearTimeout(t); }, []);
  return <p className="load-state load-pending" role="status" aria-live="polite">{shown ? t('load.loading') : ''}</p>;
}

export function LoadError({ what, failure, onRetry, retrying }: { what: string; failure: LoadFailure; onRetry: () => void; retrying?: boolean }) {
  return <div className="load-state load-error" role="alert">
    <h2>{t('load.failedTitle', { what })}</h2>
    <p>{t(failure.kind === 'offline' ? 'load.offline' : 'load.server')}</p>
    <div className="load-actions">
      <button type="button" onClick={onRetry} disabled={retrying}>{t('load.retry')}</button>
      {failure.detail && <details><summary>{t('load.details')}</summary><pre>{failure.detail}</pre></details>}
    </div>
  </div>;
}
