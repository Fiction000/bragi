import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n';

type Section = { index: number; heading: string; section_id: string; section_sha: string };
type Finding = { finding_id: string; section_id: string; base_revision: string; anchor: { quote: string; occurrence: number }; category: 'auto' | 'decision'; rationale: string; proposal: string; decision_required: boolean; source_refs: string[] };
// What the Claude Code CLI says when it is installed but nobody has logged in (it ends up in the agent's error).
const CLAUDE_LOGGED_OUT = /\bNot logged in\b.*\/login/i;

type Session = { id: string; runId: string; status: string; section_id: string; section_sha: string; result: null | { state: string; findings?: Finding[]; reason?: string }; decisions: { findingId: string; action: string }[]; turns: { message: string; runId: string; status: string }[]; judgments?: number };
type ReviewAnchor = { quote: string; sectionIndex: number; heading: string; hasPreface: boolean; number: number; findingId: string; proposal: string };

export default function ReviewPanel({ apiBase, targetId, revision, markdown, save, mobileOpen, onMobileOpenChange, onAnchorFocus, onApplied, onAnchors, onFocusFindingReady, onApplyBusyChange, onSectionStartReady }: { apiBase: string; targetId: string; revision: string; markdown: string; save: () => Promise<boolean>; mobileOpen: boolean; onMobileOpenChange: (open: boolean) => void; onAnchorFocus: (id: string) => void; onApplied: (markdown: string, revision: string) => void; onAnchors: (anchors: ReviewAnchor[]) => void; onFocusFindingReady: (focus: (id: string) => void) => void; onApplyBusyChange: (busy: boolean) => void; onSectionStartReady?: (start: ((headingOrdinal: number, headingText: string) => void) | null) => void }) {
  const [sections, setSections] = useState<Section[]>([]);
  const [sectionId, setSectionId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [stale, setStale] = useState(false);
  const [focusedFinding, setFocusedFinding] = useState('');
  const findingNodes = useRef(new Map<string, HTMLElement>());
  // The "review this section" trigger beside a heading picks that section, then starts a review once we know it has none yet.
  const pendingStart = useRef('');
  // Bumped by every start(); a /session answer that predates a start is stale and must not overwrite or restart it.
  const startGen = useRef(0);
  // Whether /session has answered for the selected section; until then we cannot tell if a review exists.
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const startRef = useRef<(() => Promise<void>) | null>(null);
  const identity = useRef({ targetId, sectionId });
  identity.current = { targetId, sectionId };
  useLayoutEffect(() => () => { identity.current = { targetId: '', sectionId: '' }; }, []);
  const section = sections.find(item => item.section_id === sectionId) ?? sections[0];
  const endpoint = `${apiBase}/api/reviews`;
  const url = (route: string) => `${endpoint}${route}${route.includes('?') ? '&' : '?'}target=${encodeURIComponent(targetId)}`;
  const focusFinding = useCallback((id: string) => {
    const card = findingNodes.current.get(id);
    if (!card) return;
    setFocusedFinding(id);
    const mobile = window.matchMedia('(max-width: 900px)').matches;
    if (mobile && !mobileOpen) {
      onMobileOpenChange(true);
      requestAnimationFrame(() => { onAnchorFocus(id); });
    } else {
      onAnchorFocus(id);
      if (!mobile) card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    card.focus({ preventScroll: true });
  }, [mobileOpen, onAnchorFocus, onMobileOpenChange]);
  // Narrow screens show one finding at a time, so bring it into the sheet only after the others are hidden.
  useLayoutEffect(() => {
    if (!focusedFinding || !mobileOpen || !window.matchMedia('(max-width: 900px)').matches) return;
    const card = findingNodes.current.get(focusedFinding);
    const panel = card?.closest<HTMLElement>('.review-panel');
    if (!card || !panel) return;
    const frame = requestAnimationFrame(() => {
      const panelRect = panel.getBoundingClientRect(), cardRect = card.getBoundingClientRect();
      const offset = cardRect.top < panelRect.top || cardRect.bottom > panelRect.bottom ? cardRect.top - panelRect.top - 56 : 0;
      if (offset) panel.scrollTo({ top: panel.scrollTop + offset });
    });
    return () => cancelAnimationFrame(frame);
  }, [focusedFinding, mobileOpen]);
  useEffect(() => { onFocusFindingReady(focusFinding); return () => onFocusFindingReady(() => {}); }, [focusFinding, onFocusFindingReady]);
  const request = async (route: string, body?: unknown) => {
    const response = await fetch(url(route), body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(data.error || t('review.connectFailed')), { status: response.status, code: data.code });
    return data;
  };
  useEffect(() => { let live = true; setSections([]); setSectionId(''); setSession(null); setStale(false); setAnswers({}); setMessage(''); fetch(url('/enabled')).then(response => response.json()).then(data => { if (live) setEnabled(data.enabled); }).catch(() => { if (live) setEnabled(false); }); return () => { live = false; }; }, [apiBase, targetId]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    fetch(url('/sections')).then(async response => {
      if (!response.ok) throw new Error(t('review.sectionsFailed'));
      const data = await response.json();
      if (!Array.isArray(data.sections) || typeof data.revision !== 'string') throw new Error(t('review.sectionsInvalid'));
      if (live) setSections(data.sections);
    }).catch(() => { if (live) setSections([]); });
    return () => { live = false; };
  }, [enabled, apiBase, targetId, revision]);
  useEffect(() => { if (sections.length && !sections.some(item => item.section_id === sectionId)) setSectionId(sections[0].section_id); }, [sections, sectionId]);
  useEffect(() => { setAnswers({}); }, [targetId, sectionId]);
  useEffect(() => { setSession(null); setStale(false); }, [targetId]);
  useEffect(() => {
    if (!enabled || !section) return;
    let live = true;
    setSession(null); setSessionLoaded(false);
    const target = targetId, selected = section.section_id, gen = startGen.current;
    request('/session?sectionId=' + encodeURIComponent(selected)).then(data => {
      if (!(live && identity.current.targetId === target && identity.current.sectionId === selected)) return;
      if (startGen.current !== gen) { setSessionLoaded(true); return; }
      setSession(data); setStale(Boolean(data?.stale)); setSessionLoaded(true);
      if (pendingStart.current === selected) { pendingStart.current = ''; if (!data) void startRef.current?.(); }
    }).catch(() => {
      // A lookup that was already superseded must not touch the newer lookup's state.
      if (!(live && identity.current.targetId === target && identity.current.sectionId === selected)) return;
      setSessionLoaded(true); if (pendingStart.current === selected) pendingStart.current = '';
    });
    // A superseded lookup must not leave a start pending for later.
    return () => { live = false; if (pendingStart.current === selected) pendingStart.current = ''; };
  }, [enabled, section?.section_id, section?.section_sha, targetId]);
  useEffect(() => {
    if (!session || stale || session.result?.state !== 'valid' || session.section_id !== section?.section_id || session.section_sha !== section?.section_sha) { onAnchors([]); return; }
    onAnchors(session.result.findings?.map((finding, index) => ({ quote: finding.anchor.quote, sectionIndex: section.index, heading: section.heading, hasPreface: sections[0]?.heading === '本文', number: index + 1, findingId: finding.finding_id, proposal: session.decisions.some(item => item.findingId === finding.finding_id) ? '' : finding.proposal })) ?? []);
  }, [session?.result, session?.section_id, session?.section_sha, session?.decisions, stale, section?.section_id, section?.section_sha, section?.index, section?.heading, sections, onAnchors]);
  useEffect(() => {
    if (!session || !['queued', 'running', 'in_progress'].includes(session.status)) return;
    let live = true;
    const target = targetId, selected = sectionId, sessionId = session.id;
    const receive = (data: Session) => { if (live && identity.current.targetId === target && identity.current.sectionId === selected && data.id === sessionId) setSession(data); };
    const timer = window.setInterval(() => { request(`/${sessionId}`).then(receive).catch(error => { if (live) setError(error.message); }); }, 1200);
    const stream = new EventSource(url(`/${sessionId}/events`));
    stream.onmessage = () => { request(`/${sessionId}`).then(receive).catch(() => {}); };
    return () => { live = false; clearInterval(timer); stream.close(); };
  }, [session?.id, session?.status, targetId, sectionId]);
  const headingSections = sections.filter(item => item.heading.startsWith('#'));
  // Stable for the panel's lifetime: it reads the latest state from a ref, so polls and lookups don't re-create it
  // (which would make the editor drop the trigger under the pointer).
  const latest = useRef({ headingSections, sectionId: section?.section_id, session, sessionLoaded, busy });
  latest.current = { headingSections, sectionId: section?.section_id, session, sessionLoaded, busy };
  const startFromHeading = useCallback((ordinal: number, text: string) => {
    const { headingSections, sectionId: selectedId, session, sessionLoaded, busy } = latest.current;
    // Match by position, but trust the heading text over the position if the two disagree.
    const plain = (heading: string) => heading.replace(/^ {0,3}#{1,6}\s*/, '').replace(/\s*#*\s*$/, '').trim();
    const byText = headingSections.filter(item => plain(item.heading) === text.trim());
    const chosen = headingSections[ordinal] && (!byText.length || byText.includes(headingSections[ordinal])) ? headingSections[ordinal] : byText.length === 1 ? byText[0] : null;
    if (!chosen || busy) return;
    if (chosen.section_id === selectedId) {
      // Already selected: start only once we know it has no review yet; if /session is still out, let its answer decide.
      if (!sessionLoaded) pendingStart.current = chosen.section_id;
      else if (!session) void startRef.current?.();
      return;
    }
    pendingStart.current = chosen.section_id;
    setSectionId(chosen.section_id);
  }, []);
  const canStartFromHeading = enabled && headingSections.length > 0;
  useEffect(() => {
    onSectionStartReady?.(canStartFromHeading ? startFromHeading : null);
  }, [canStartFromHeading, startFromHeading, onSectionStartReady]);
  useEffect(() => () => onSectionStartReady?.(null), [onSectionStartReady]);
  // D-18: once every finding in the section is handled, the phone/iPad sheet closes itself and says so for 3 seconds.
  const handledFindings = !stale && session?.result?.state === 'valid' ? session.result.findings ?? [] : [];
  const allHandled = handledFindings.length > 0 && handledFindings.every(finding => session?.decisions.some(item => item.findingId === finding.finding_id));
  // Fires only when this same session goes from "something left" to "all handled" while we watch it:
  // reloading, switching sections or opening another draft never announces a section that was already done.
  const seen = useRef<{ key: string | null; allHandled: boolean }>({ key: null, allHandled: false });
  const [handledNotice, setHandledNotice] = useState(false);
  const sessionKey = session ? `${session.id}:${session.section_id}:${session.section_sha}` : null;
  useEffect(() => {
    const before = seen.current;
    seen.current = { key: sessionKey, allHandled };
    if (!sessionKey || before.key !== sessionKey || before.allHandled || !allHandled) return;
    if (!window.matchMedia('(max-width: 900px)').matches) return;
    onMobileOpenChange(false); setHandledNotice(true);
  }, [allHandled, sessionKey, onMobileOpenChange]);
  useEffect(() => {
    if (!handledNotice) return;
    const t = setTimeout(() => setHandledNotice(false), 3000);
    return () => clearTimeout(t);
  }, [handledNotice]);
  useEffect(() => { if (!allHandled) setHandledNotice(false); }, [allHandled]);
  if (!enabled || !section) return null;
  const start = async () => {
    const target = targetId, selected = section;
    startGen.current += 1; pendingStart.current = '';
    setError(''); setBusy(true);
    try {
      if (!await save()) throw new Error(t('review.saveFirstStart'));
      if (identity.current.targetId !== target || identity.current.sectionId !== selected.section_id) return;
      const draftResponse = await fetch(`${apiBase}/api/drafts/${target}`);
      if (!draftResponse.ok) throw new Error(t('review.savedLoadFailed'));
      const saved = await draftResponse.json();
      const sectionResponse = await request('/sections');
      const savedSections = sectionResponse.sections as Section[];
      if (identity.current.targetId !== target || identity.current.sectionId !== selected.section_id) return;
      if (sectionResponse.revision !== saved.revision || !savedSections.some(item => item.section_id === selected.section_id)) throw new Error(t('review.sectionsChanged'));
      const started = await request('/start', { sectionId: selected.section_id, baseRevision: saved.revision });
      if (identity.current.targetId === target && identity.current.sectionId === selected.section_id) { setSession(started); setStale(false); }
    } catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  };
  startRef.current = start;
  const apply = async (finding: Finding) => {
    const target = targetId, selected = sectionId;
    if (busy) return;
    setError(''); setBusy(true); onApplyBusyChange(true);
    try {
      if (!await save()) throw new Error(t('review.saveFirstApply'));
      if (identity.current.targetId !== target || identity.current.sectionId !== selected) return;
      const result = await request(`/${session!.id}/apply`, { findingId: finding.finding_id });
      if (identity.current.targetId !== target || identity.current.sectionId !== selected) return;
      onApplied(result.markdown, result.revision);
      const updated = await request(`/${session!.id}`);
      if (identity.current.targetId === target && identity.current.sectionId === selected && updated.id === session!.id) setSession(updated);
    } catch (e) { const err = e as Error & { code?: string }; if (identity.current.targetId === target && identity.current.sectionId === selected) { if (err.code === 'stale') setStale(true); setError(err.message); } }
    finally { if (identity.current.targetId === target && identity.current.sectionId === selected) { onApplyBusyChange(false); setBusy(false); } }
  };
  const discard = async (finding: Finding) => {
    const target = targetId, selected = sectionId, sessionId = session!.id;
    if (busy) return;
    setBusy(true);
    try { const data = await request(`/${sessionId}/discard`, { findingId: finding.finding_id }); if (identity.current.targetId === target && identity.current.sectionId === selected) setSession(data); }
    catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const talk = async () => { if (!message.trim()) return; const target = targetId, selected = sectionId, sessionId = session!.id, text = message; setBusy(true); setError(''); try { const data = await request(`/${sessionId}/talk`, { message: text }); if (identity.current.targetId === target && identity.current.sectionId === selected) { setSession(data); setMessage(''); } } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); } finally { setBusy(false); } };
  const propose = async (finding: Finding) => { const answer = answers[finding.finding_id] ?? ''; const target = targetId, selected = sectionId, sessionId = session!.id; setBusy(true); setError(''); try { await request(`/${sessionId}/propose`, { findingId: finding.finding_id, answer }); if (identity.current.targetId === target && identity.current.sectionId === selected) { setAnswers(current => ({ ...current, [finding.finding_id]: '' })); setSession(await request(`/${sessionId}`)); } } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); } finally { setBusy(false); } };
  const openTalk = () => document.getElementById('review-message')?.focus();
  const discardAll = async () => {
    const target = targetId, selected = sectionId, sessionId = session!.id;
    setBusy(true); setError('');
    try {
      await request(`/${sessionId}/discard`, { discardAll: true });
      if (identity.current.targetId === target && identity.current.sectionId === selected) { setSession(null); setStale(false); }
    } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); }
    finally { setBusy(false); }
  };
  const done = (finding: Finding) => session?.decisions.some(item => item.findingId === finding.finding_id);
  const pendingPreviews = session?.result?.findings?.filter(finding => !done(finding) && finding.proposal.trim()) ?? [];
  const focusNext = () => {
    if (!pendingPreviews.length) return;
    const findings = session?.result?.findings ?? [];
    const currentIndex = findings.findIndex(finding => finding.finding_id === focusedFinding);
    const next = pendingPreviews.find(finding => findings.findIndex(item => item.finding_id === finding.finding_id) > currentIndex) ?? pendingPreviews[0];
    focusFinding(next.finding_id);
  };
  // On phones and iPad the sheet shows one finding at a time (Figma D-7, D-8): ‹ n / N › steps through them.
  const findings = !stale && session?.result?.state === 'valid' ? session.result.findings ?? [] : [];
  const at = findings.findIndex(finding => finding.finding_id === focusedFinding);
  const step = (delta: number) => { const next = findings[at + delta]; if (next) focusFinding(next.finding_id); };
  // Phones and iPad: with nothing to look at, the bottom bar stays away (start a review from ⋯ instead).
  const running = Boolean(session && ['queued', 'running', 'in_progress'].includes(session.status));
  const empty = at < 0 && pendingPreviews.length === 0 && !running && !stale && !error;
  const notice = handledNotice && createPortal(<p className="review-handled-notice" role="status">{t('review.allHandled')}</p>, document.body);
  return <>{notice}<aside className={`review-panel${mobileOpen ? ' is-open' : ''}${at >= 0 ? ' has-focus' : ''}${empty ? ' is-empty' : ''}`} aria-label={t('review.aria')}>
    <div className="review-sheet-peek"><span>{at >= 0 ? <>{t('review.peek')} <span className="review-position">{at + 1} / {findings.length}</span></> : <>{t('review.pending', { n: pendingPreviews.length })}</>}</span>{at >= 0 ? <><button type="button" aria-label={t('review.prev')} disabled={at === 0} onClick={() => step(-1)}>‹</button><button type="button" aria-label={t('review.next')} disabled={at === findings.length - 1} onClick={() => step(1)}>›</button></> : pendingPreviews.length > 0 && <button type="button" onClick={focusNext}>{t('action.next')}</button>}<button type="button" className="review-expand" aria-label={t(mobileOpen ? 'review.close' : 'review.open')} onClick={() => onMobileOpenChange(!mobileOpen)}>{mobileOpen ? '×' : t('action.open')}</button></div>
    <header><span>{t('review.title')}</span><button className="review-close" type="button" aria-label={t('review.close')} onClick={() => onMobileOpenChange(false)}>×</button><label>{t('review.sectionLabel')}<select aria-label={t('review.sectionSelect')} value={section.section_id} disabled={busy} onChange={event => { pendingStart.current = ''; setSectionId(event.target.value); }}>{sections.map((item, index) => <option key={item.section_id} value={item.section_id}>{index + 1}. {item.heading}</option>)}</select></label></header>
    {!session && <button type="button" className="review-start" disabled={busy || !sessionLoaded} onClick={() => void start()}>{t('review.start')}</button>}
    {session && <><div className="review-meta">{t('review.base', { id: session.id.slice(0, 8), status: session.status })}</div>
      {(session.judgments ?? 0) > 0 && <p className="review-meta review-judgments" data-testid="review-judgments">{t('review.judgments', { n: session.judgments ?? 0 })}</p>}
      {!stale && session.result?.state === 'valid' && <nav className="review-navigation" aria-label={t('review.navigation')}><button type="button" disabled={!pendingPreviews.length} onClick={focusNext}>{t('action.next')}</button></nav>}
      {(['failed', 'cancelled', 'interrupted', 'discarded'].includes(session.status) || session.result?.state === 'invalid') && <button type="button" className="review-start" disabled={busy} onClick={() => void start()}>{t('review.again')}</button>}
      {['queued', 'running', 'in_progress'].includes(session.status) && <p className="review-progress" role="status">{t('review.generating')}<br />{t('review.receiving')}</p>}
      {session.result?.state === 'invalid' && <p role="alert">{t('review.invalid')}</p>}
      {session.result?.state === 'failed' && <p role="alert">{t('review.failed')}{session.result.reason && <>
        <br /><span className="review-reason">{CLAUDE_LOGGED_OUT.test(session.result.reason) ? t('review.loginNeeded') : session.result.reason}</span></>}</p>}
      {stale && <div className="review-stale"><strong>{t('review.stale')}</strong><p>{t('review.staleNote')}</p><button disabled={busy} onClick={() => void start()}>{t('review.again')}</button><button disabled={busy} onClick={() => void discardAll()}>{t('review.discardAll')}</button></div>}
      {!stale && session.result?.state === 'valid' && session.result.findings?.map((finding, index) => <article className={`review-finding${focusedFinding === finding.finding_id ? ' focused' : ''}`} key={finding.finding_id} data-finding-id={finding.finding_id} ref={node => { if (node) findingNodes.current.set(finding.finding_id, node); else findingNodes.current.delete(finding.finding_id); }} tabIndex={-1}>
        <h3>{['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'][index] ?? `#${index + 1}`} {t(finding.category === 'decision' ? 'review.decision' : 'review.fix')}</h3><p>{finding.rationale}</p><p className="review-current">{t('review.current', { quote: finding.anchor.quote })}</p><p className="review-proposal">{t('review.proposal', { proposal: finding.proposal })}</p>
        {done(finding) ? <p className="review-decision">{session.decisions.find(item => item.findingId === finding.finding_id)?.action === 'applied' ? t('review.applied') : session.decisions.find(item => item.findingId === finding.finding_id)?.action === 'proposed' ? t('review.proposed') : t('review.handled')}</p> : <div className="review-actions"><button disabled={busy} onClick={() => void apply(finding)}>{t('action.adopt')}</button><button disabled={busy} onClick={() => void discard(finding)}>{t('action.reject')}</button><button disabled={busy} onClick={openTalk}>{t('review.talk')}</button></div>}
        {finding.decision_required && session.turns.some(turn => turn.runId === session.runId && ['completed', 'succeeded'].includes(turn.status)) && !done(finding) && <div className="review-answer"><label htmlFor={`review-answer-${index}`}>{t('review.answerLabel')}</label><textarea id={`review-answer-${index}`} value={answers[finding.finding_id] ?? ''} onChange={event => setAnswers(current => ({ ...current, [finding.finding_id]: event.target.value }))} /><button disabled={busy || !(answers[finding.finding_id] ?? '').trim()} onClick={() => void propose(finding)}>{t('review.makeProposal')}</button></div>}
      </article>)}
      {session.turns?.map((turn, index) => <p className="review-turn" key={index}>{t('review.you', { message: turn.message })}</p>)}
      {!stale && session.result?.state === 'valid' && <div className="review-chat"><label htmlFor="review-message">{t('review.talk')}</label><textarea id="review-message" value={message} onChange={event => setMessage(event.target.value)} /><button disabled={busy || !message.trim()} onClick={() => void talk()}>{t('action.send')}</button></div>}
    </>}
    {error && <p className="review-error" role="alert">{error}</p>}
  </aside></>;
}
