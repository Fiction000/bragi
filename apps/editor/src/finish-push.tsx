// The finish screen of a GitHub range: what has not been sent yet, and the one way to send it. Nothing is sent until the writer
// presses the confirm button of the dialog, which names the branch the server will check the checkout against.
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ConfirmDialog from './confirm-dialog';
import { t, type MessageKey } from './i18n';
import './finish-push.css';

export type PushState = { branch: string | null; ahead: number | null; isDefaultBranch: boolean; canPush: boolean };
type Outcome =
  | { status: 'sent'; branch: string; compareUrl: string | null }
  | { status: 'failed'; code: string; hint?: string };

const FAILURES: Record<string, MessageKey> = {
  auth: 'push.fail.auth', rejected: 'push.fail.rejected', network: 'push.fail.network',
  noRemote: 'push.fail.noRemote', detached: 'push.fail.detached', branchChanged: 'push.fail.branchChanged',
};

export function FinishPush({ initial, workspace, onSent }: { initial: PushState; workspace: string; onSent: () => void }) {
  const [state, setState] = useState(initial);
  // The branch named in the open dialog, kept apart from `state` so the request carries exactly what the writer read.
  const [asking, setAsking] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  // A push can take a minute; by then the writer may be on another screen.
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  // `busy` only reaches the buttons with the next render; this stops a second send in the same tick.
  const busyRef = useRef(false);

  const send = async (branch: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    let next: Outcome;
    let latest: PushState | undefined;
    try {
      const r = await fetch('/api/git/push', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ confirmBranch: branch, ...(workspace && { workspace }) }) });
      const result = await r.json();
      if (result.pushed) next = { status: 'sent', branch: result.branch, compareUrl: result.compareUrl };
      else { next = { status: 'failed', code: result.code ?? 'failed', hint: result.hint }; latest = result.state; }
    } catch { next = { status: 'failed', code: 'failed' }; }
    if (!mounted.current) return;
    busyRef.current = false;
    if (latest) setState(latest);
    setBusy(false); setAsking(null); setOutcome(next);
    if (next.status === 'sent') onSent();
  };

  if (outcome?.status === 'sent') return <section className="finish-push" aria-label={t('push.aria')}>
    <p role="status">{t('push.sent', { branch: outcome.branch })}</p>
    {outcome.compareUrl && <a className="finish-push-pr" href={outcome.compareUrl} target="_blank" rel="noopener noreferrer">{t('push.pr')} <span aria-hidden="true">↗</span></a>}
  </section>;
  const ready = state.canPush && state.branch !== null;
  if (!ready && !outcome) return null;
  return <section className="finish-push" aria-label={t('push.aria')}>
    {ready && <>
      <p><code>{state.branch}</code><span>{t('push.unsent', { n: state.ahead ?? 0 })}</span></p>
      <button type="button" disabled={busy} onClick={() => { setOutcome(null); setAsking(state); }}>{t('push.button')}</button>
    </>}
    {outcome && <div className="finish-push-failed" role="alert">
      <p>{t(FAILURES[outcome.code] ?? 'push.fail.failed')}</p>
      <p>{t('push.fail.kept')}</p>
      {outcome.hint && <p>{t('push.fail.hint')} <code>{outcome.hint}</code></p>}
    </div>}
    {/* Outside the completion column, whose button style would paint over the dialog's own. */}
    {asking?.branch && createPortal(<ConfirmDialog busy={busy}
      title={t('push.dialog.title')}
      quote={<><p><code className="finish-push-branch">{asking.branch}</code></p>
        {asking.isDefaultBranch && <p className="finish-push-warning" role="alert">{t('push.dialog.warning', { branch: asking.branch })}</p>}</>}
      meta={t('push.unsent', { n: asking.ahead ?? 0 })}
      note={t('push.dialog.note')}
      confirm={asking.isDefaultBranch ? t('push.dialog.confirmDefault', { branch: asking.branch }) : t('push.dialog.confirm')}
      danger={asking.isDefaultBranch}
      onCancel={() => { if (!busy) setAsking(null); }} onConfirm={() => void send(asking.branch!)} />, document.body)}
  </section>;
}
