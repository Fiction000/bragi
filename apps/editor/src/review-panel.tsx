import { createPortal } from 'react-dom';
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { t } from './i18n';
import { DonePill, ProposalCard, ProposalPill, WaitingCard, type Finding } from './review-card';
import { Fold } from './fold';
import { reviewHost } from './review-slot';
import { agentErrorText, agentFailureText, probeAgentEnabled, type AgentFailure } from './agent-error';

type Section = { index: number; heading: string; section_id: string; section_sha: string };
const RUNNING = ['queued', 'running', 'in_progress'];

type Session = { id: string; runId: string; status: string; section_id: string; section_sha: string; section_content?: string; startedAt?: string; createdAt?: string; result: null | ({ state: string; findings?: Finding[]; reason?: string } & AgentFailure); decisions: { findingId: string; action: string; reason?: string }[]; turns: { message: string; runId: string; status: string }[]; judgments?: number };
export type ReviewAnchor = { quote: string; sectionIndex: number; heading: string; hasPreface: boolean; number: number; findingId: string; proposal: string };
/** What the editor needs to draw around the selected section: where the cards go, what to tint, what the heading trigger says. */
export type ReviewView = { sectionIndex: number; heading: string; hasPreface: boolean; hostKey: string | null; activeFindingId: string | null; hold: boolean; count: number; waiting: boolean };

export const REVIEW_HOST_PREFIX = 'review-cluster:';

// True whenever the section shows the plain start trigger: no review, a cancelled one, or one that finished with nothing left to decide.
const openOf = (session: Session) => session.result?.state === 'valid' ? (session.result.findings ?? []).filter(finding => !session.decisions.some(item => item.findingId === finding.finding_id)).length : 0;
const canStartFresh = (session: Session | null, isStale: boolean) => !session || session.status === 'discarded' || (!isStale && !RUNNING.includes(session.status) && !['failed', 'cancelled', 'interrupted'].includes(session.status) && session.result?.state !== 'invalid' && session.result?.state !== 'failed' && openOf(session) === 0);
export default function ReviewPanel({ apiBase, targetId, revision, markdown, save, onAnchorFocus, onApplied, onAnchors, onView, onJudgmentState, onFocusFindingReady, onApplyBusyChange, onSectionStartReady, onEnabledChange, onDetachReady, hasAgentSettings, judgments, linked = [], onLink }: { judgments?: { id: string; statement: string }[]; linked?: number[]; onLink?: (numbers: number[] | null) => void; apiBase: string; targetId: string; revision: string; markdown: string; save: () => Promise<boolean>; onAnchorFocus: (id: string) => void; onApplied: (markdown: string, revision: string, finding: Finding) => void; onAnchors: (anchors: ReviewAnchor[]) => void; onView: (view: ReviewView | null) => void; onJudgmentState?: (state: { waiting: boolean; proposals: { number: number; refs: string[] }[] }) => void; onFocusFindingReady: (focus: (id: string) => void) => void; onApplyBusyChange: (busy: boolean) => void; onSectionStartReady?: (start: ((headingOrdinal: number, headingText: string) => void) | null) => void; onEnabledChange?: (enabled: boolean | null) => void; onDetachReady?: (detach: (() => void) | null) => void; hasAgentSettings?: boolean }) {
  const [sections, setSections] = useState<Section[]>([]);
  const [sectionId, setSectionId] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [session, setSession] = useState<Session | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [stale, setStale] = useState(false);
  // Proposals whose own quote was changed by an earlier accept or by hand: only these refuse, the rest stay acceptable.
  const [blocked, setBlocked] = useState<Set<string>>(() => new Set());
  const [focusedFinding, setFocusedFinding] = useState('');
  const [askFor, setAskFor] = useState('');
  const [handledNotice, setHandledNotice] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const findingNodes = useRef(new Map<string, HTMLElement>());
  // The "review this section" trigger beside a heading picks that section, then starts a review once we know it has none yet.
  const pendingStart = useRef('');
  // Bumped by every start(); a /session answer that predates a start is stale and must not overwrite or restart it.
  // (Every mutation — start, apply, discard, talk, propose, discard-all — bumps it too, so an older lookup can never overwrite what they just set.)
  const startGen = useRef(0);
  // Whether /session has answered for the selected section; until then we cannot tell if a review exists.
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const startRef = useRef<(() => Promise<void>) | null>(null);
  // Bumped by every apply and by a target switch: only the newest apply may clear the busy flag, but a stale one must never leave it set.
  const applyGen = useRef(0);
  // One counter for every operation (start, apply, discard, talk, propose, discard-all): only the newest may clear `busy`.
  const opGen = useRef(0);
  const applyActive = useRef(false);
  const releaseApply = () => { applyGen.current += 1; if (applyActive.current) { applyActive.current = false; busyChange.current(false); } };
  const busyChange = useRef(onApplyBusyChange);
  busyChange.current = onApplyBusyChange;
  const identity = useRef({ targetId, sectionId });
  identity.current = { targetId, sectionId };
  useLayoutEffect(() => () => { identity.current = { targetId: '', sectionId: '' }; releaseApply(); }, []);
  const section = sections.find(item => item.section_id === sectionId) ?? sections[0];
  const endpoint = `${apiBase}/api/reviews`;
  const url = (route: string) => `${endpoint}${route}${route.includes('?') ? '&' : '?'}target=${encodeURIComponent(targetId)}`;
  const focusFinding = useCallback((id: string) => {
    setFocusedFinding(id);
    onAnchorFocus(id);
    requestAnimationFrame(() => { const card = findingNodes.current.get(id); card?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); card?.focus({ preventScroll: true }); });
  }, [onAnchorFocus]);
  useEffect(() => { onFocusFindingReady(focusFinding); return () => onFocusFindingReady(() => {}); }, [focusFinding, onFocusFindingReady]);
  const request = async (route: string, body?: unknown) => {
    const response = await fetch(url(route), body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const data = await response.json();
    if (!response.ok) throw Object.assign(new Error(agentErrorText(data, t('review.connectFailed'), { hasSettings: hasAgentSettings === true })), { status: response.status, code: data.code, scope: data.scope });
    return data;
  };
  const enabledProbeRef = useRef<{ gen: number; abort?: AbortController }>({ gen: 0 });
  const probeEnabled = useCallback((reset = false) => {
    if (reset) {
      setSections([]); setSectionId(''); setSession(null); setStale(false); setAnswers({}); setMessage(''); setError('');
      onEnabledChange?.(null);
    }
    enabledProbeRef.current.abort?.abort();
    const gen = ++enabledProbeRef.current.gen;
    const controller = new AbortController();
    enabledProbeRef.current.abort = controller;
    void probeAgentEnabled(`${apiBase}/api/reviews/enabled?target=${encodeURIComponent(targetId)}`, controller.signal).then(state => {
      if (enabledProbeRef.current.gen !== gen) return;
      if (enabledProbeRef.current.abort === controller) enabledProbeRef.current.abort = undefined;
      if (state === null) {
        if (reset) setEnabled(false);
        onEnabledChange?.(null);
        return;
      }
      setEnabled(state);
      onEnabledChange?.(state);
    });
  }, [apiBase, targetId, onEnabledChange]);
  useEffect(() => {
    probeEnabled(true);
    const reprobe = () => probeEnabled(false);
    const onVis = () => { if (document.visibilityState === 'visible') reprobe(); };
    window.addEventListener('focus', reprobe);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', reprobe);
      document.removeEventListener('visibilitychange', onVis);
      enabledProbeRef.current.gen += 1;
      enabledProbeRef.current.abort?.abort();
    };
  }, [probeEnabled]);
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
  useEffect(() => { setAnswers({}); setBlocked(new Set()); setAskFor(''); setFocusedFinding(''); setError(''); opGen.current += 1; setBusy(false); }, [targetId, sectionId]);
  useEffect(() => { setSession(null); setStale(false); setBusy(false); releaseApply(); }, [targetId]);
  useEffect(() => {
    if (!enabled || !section) return;
    let live = true;
    // Looking the same section up again after the writer's own accept must not flash the cards away.
    const target = targetId, selected = section.section_id, gen = startGen.current;
    setSessionLoaded(false);
    request('/session?sectionId=' + encodeURIComponent(selected)).then(data => {
      if (!(live && identity.current.targetId === target && identity.current.sectionId === selected)) return;
      if (startGen.current !== gen) { setSessionLoaded(true); return; }
      setSession(data); setStale(Boolean(data?.stale)); setSessionLoaded(true);
      const wantsStart = pendingStart.current === selected; pendingStart.current = '';
      if (wantsStart && canStartFresh(data, Boolean(data?.stale))) void startRef.current?.();
    }).catch(() => {
      // A lookup that was already superseded must not touch the newer lookup's state.
      if (!(live && identity.current.targetId === target && identity.current.sectionId === selected)) return;
      setSessionLoaded(true); if (pendingStart.current === selected) pendingStart.current = '';
    });
    // A superseded lookup must not leave a start pending for later.
    return () => { live = false; if (pendingStart.current === selected) pendingStart.current = ''; };
  }, [enabled, section?.section_id, section?.section_sha, targetId]);
  // Another section's review must not linger while its own lookup is out.
  useEffect(() => { setSession(current => current && section && current.section_id !== section.section_id ? null : current); }, [section?.section_id]);
  const sessionCurrent = Boolean(session && section && session.section_id === section.section_id);
  // A cancelled (discarded) review counts as no review at all, so the heading trigger can start a new one.
  const live = sessionCurrent && session!.status !== 'discarded' ? session : null;
  // A failed review says why by its kind only; a reason saved by an older version (the agent's own words) is not shown.
  const failedWhy = live?.result?.state === 'failed' ? agentFailureText(live.result) : null;
  const running = Boolean(live && RUNNING.includes(live.status));
  const pollCleanupRef = useRef<(() => void) | null>(null);
  const elapsedCleanupRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!live || !RUNNING.includes(live.status)) return;
    let current = true;
    const target = targetId, selected = sectionId, sessionId = live.id;
    const receive = (data: Session) => { if (current && identity.current.targetId === target && identity.current.sectionId === selected && data.id === sessionId) { setSession(data); setError(''); } };
    const timer = window.setInterval(() => { request(`/${sessionId}`).then(receive).catch(error => { if (current) setError(error.message); }); }, 1200);
    const stream = new EventSource(url(`/${sessionId}/events`));
    stream.onmessage = () => { request(`/${sessionId}`).then(receive).catch(() => {}); };
    const stop = () => { current = false; clearInterval(timer); stream.close(); };
    pollCleanupRef.current = stop;
    return () => { stop(); if (pollCleanupRef.current === stop) pollCleanupRef.current = null; };
  }, [live?.id, live?.status, targetId, sectionId]);
  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    const stop = () => { clearInterval(timer); };
    elapsedCleanupRef.current = stop;
    return () => { stop(); if (elapsedCleanupRef.current === stop) elapsedCleanupRef.current = null; };
  }, [running, session?.id]);

  const findings = !stale && live?.result?.state === 'valid' ? live.result.findings ?? [] : [];
  const decisionFor = (finding: Finding) => live?.decisions.find(item => item.findingId === finding.finding_id);
  const open = findings.filter(finding => !decisionFor(finding));
  // The card in front: the one chosen, or the next open one after it (so accepting ① moves on to ②), else the first open one.
  const focusedAt = findings.findIndex(finding => finding.finding_id === focusedFinding);
  const active = open.find(finding => finding.finding_id === focusedFinding) ?? open.find(finding => findings.indexOf(finding) > focusedAt) ?? open[0];
  const hasPreface = sections[0]?.heading === '本文' && !sections[0].heading.startsWith('#');
  useEffect(() => {
    if (!section || !live || stale || live.result?.state !== 'valid') { onAnchors([]); return; }
    onAnchors(findings.map((finding, index) => ({ quote: finding.anchor.quote, sectionIndex: section.index, heading: section.heading, hasPreface, number: index + 1, findingId: finding.finding_id, proposal: decisionFor(finding) ? '' : finding.proposal })));
  }, [live?.result, live?.section_sha, live?.decisions, stale, section?.section_id, section?.section_sha, section?.index, section?.heading, hasPreface, onAnchors]);
  // Stable for the panel's lifetime: it reads the latest state from a ref, so polls and lookups don't re-create it
  // (which would make the editor drop the trigger under the pointer).
  const headingSections = sections.filter(item => item.heading.startsWith('#'));
  const startable = canStartFresh(live, stale) && !handledNotice;
  const latest = useRef({ sections, sectionId: section?.section_id, startable, sessionLoaded, busy, active: active?.finding_id ?? '' });
  latest.current = { sections, sectionId: section?.section_id, startable, sessionLoaded, busy, active: active?.finding_id ?? '' };
  const startFromHeading = useCallback((ordinal: number, text: string) => {
    const { sections, sectionId: selectedId, startable, sessionLoaded, busy, active } = latest.current;
    const headings = sections.filter(item => item.heading.startsWith('#'));
    // Match by position, but trust the heading text over the position if the two disagree.
    const plain = (heading: string) => heading.replace(/^ {0,3}#{1,6}\s*/, '').replace(/\s*#*\s*$/, '').trim();
    const byText = headings.filter(item => plain(item.heading) === text.trim());
    const preface = sections[0] && !sections[0].heading.startsWith('#') ? sections[0] : null;
    const chosen = ordinal < 0 ? preface : headings[ordinal] && (!byText.length || byText.includes(headings[ordinal])) ? headings[ordinal] : byText.length === 1 ? byText[0] : null;
    if (!chosen || busy) return;
    if (chosen.section_id === selectedId) {
      // Already selected: a section with open proposals brings its card forward; start only once we know it has no review yet.
      if (!sessionLoaded) pendingStart.current = chosen.section_id;
      else if (startable) void startRef.current?.();
      else if (active) focusRef.current(active);
      return;
    }
    pendingStart.current = chosen.section_id;
    setSectionId(chosen.section_id);
  }, []);
  const focusRef = useRef(focusFinding);
  focusRef.current = focusFinding;
  const canStartFromHeading = enabled && sections.length > 0 && (headingSections.length > 0 || hasPreface);
  useEffect(() => {
    onSectionStartReady?.(canStartFromHeading ? startFromHeading : null);
  }, [canStartFromHeading, startFromHeading, onSectionStartReady]);
  useEffect(() => () => onSectionStartReady?.(null), [onSectionStartReady]);
  const detachClient = useCallback(() => {
    identity.current = { targetId: '', sectionId: '' };
    startGen.current += 1;
    opGen.current += 1;
    pendingStart.current = '';
    pollCleanupRef.current?.();
    pollCleanupRef.current = null;
    elapsedCleanupRef.current?.();
    elapsedCleanupRef.current = null;
    setSession(null);
    setStale(false);
    setError('');
  }, []);
  useEffect(() => {
    onDetachReady?.(detachClient);
    return () => onDetachReady?.(null);
  }, [detachClient, onDetachReady]);
  // D-18: once every finding in the section is handled, say so for 3 seconds.
  const allHandled = findings.length > 0 && open.length === 0;
  // Fires only when this same session goes from "something left" to "all handled" while we watch it:
  // reloading, switching sections or opening another draft never announces a section that was already done.
  const seen = useRef<{ key: string | null; allHandled: boolean }>({ key: null, allHandled: false });
  const sessionKey = live ? live.id : null;
  useEffect(() => {
    const before = seen.current;
    seen.current = { key: sessionKey, allHandled };
    if (!sessionKey || before.key !== sessionKey || before.allHandled || !allHandled) return;
    setHandledNotice(true);
  }, [allHandled, sessionKey]);
  useEffect(() => {
    if (!handledNotice) return;
    const timer = setTimeout(() => setHandledNotice(false), 3000);
    return () => clearTimeout(timer);
  }, [handledNotice]);
  useEffect(() => { if (!allHandled) setHandledNotice(false); }, [allHandled]);
  useEffect(() => { setHandledNotice(false); }, [sectionId]);

  const failed = Boolean(live && (['failed', 'cancelled', 'interrupted', 'discarded'].includes(live.status) || live.result?.state === 'invalid' || live.result?.state === 'failed'));
  const hasCluster = enabled && Boolean(section) && (running || stale || failed || Boolean(error) || open.length > 0 || handledNotice);
  const hostKey = hasCluster ? `${REVIEW_HOST_PREFIX}${targetId}` : null;
  const view = section && enabled ? { sectionIndex: section.index, heading: section.heading, hasPreface, hostKey, activeFindingId: running || stale ? null : active?.finding_id ?? null, hold: running, count: open.length, waiting: running } : null;
  const viewKey = view ? JSON.stringify(view) : '';
  useEffect(() => { onView(view); }, [viewKey, onView]);
  useEffect(() => () => onView(null), [onView]);
  // The margin's "decisions in effect" follows this section: waiting on the agent, or which proposals (by their circled numbers) cite which decision. Set-aside proposals cite nothing any more.
  const judgmentState = { waiting: running, proposals: stale ? [] : findings.flatMap((finding, index) => (decisionFor(finding)?.action === 'discarded' ? [] : [{ number: index + 1, refs: finding.source_refs }])) };
  const judgmentKey = JSON.stringify(judgmentState);
  useEffect(() => { onJudgmentState?.(JSON.parse(judgmentKey)); }, [judgmentKey, onJudgmentState]);
  useEffect(() => () => onJudgmentState?.({ waiting: false, proposals: [] }), [onJudgmentState]);

  if (!enabled || !section) return null;
  const start = async () => {
    const target = targetId, selected = section;
    const op = ++opGen.current;
    startGen.current += 1; pendingStart.current = '';
    setError(''); setAskFor(''); setBusy(true);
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
      if (identity.current.targetId === target && identity.current.sectionId === selected.section_id) { startGen.current += 1; setSession(started); setStale(false); setBlocked(new Set()); }
    } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected.section_id) setError((e as Error).message); }
    finally { if (opGen.current === op && identity.current.targetId === target) setBusy(false); }
  };
  startRef.current = start;
  // `text`: the writer's edit of the proposal, sent only when it differs; the server puts it in place of the quote.
  const apply = async (finding: Finding, text?: string) => {
    const target = targetId, selected = sectionId;
    if (busy) return;
    const gen = ++applyGen.current; applyActive.current = true; startGen.current += 1; const op = ++opGen.current;
    setError(''); setBusy(true); onApplyBusyChange(true);
    try {
      if (!await save()) throw new Error(t('review.saveFirstApply'));
      if (identity.current.targetId !== target || identity.current.sectionId !== selected) return;
      const result = await request(`/${session!.id}/apply`, { findingId: finding.finding_id, ...(text !== undefined ? { text } : {}) });
      // The text was changed on the server even if the writer moved to another section meanwhile; only another draft discards it.
      if (identity.current.targetId !== target) return;
      startGen.current += 1;
      if (identity.current.sectionId === selected && result.session?.id === session!.id) { setSession(result.session); setStale(Boolean(result.stale)); }
      onApplied(result.markdown, result.revision, text !== undefined ? { ...finding, proposal: text } : finding);
    } catch (e) {
      const err = e as Error & { code?: string; scope?: string };
      if (identity.current.targetId === target && identity.current.sectionId === selected) {
        if (err.code === 'stale' && err.scope === 'quote') setBlocked(current => new Set(current).add(finding.finding_id));
        else if (err.code === 'stale') setStale(true); else setError(err.message);
      }
    }
    finally { if (applyGen.current === gen) { applyActive.current = false; onApplyBusyChange(false); } if (opGen.current === op) setBusy(false); }
  };
  const discard = async (finding: Finding, reason: string) => {
    const target = targetId, selected = sectionId, sessionId = session!.id;
    if (busy) return;
    startGen.current += 1; const op = ++opGen.current; setBusy(true); setError('');
    try { const data = await request(`/${sessionId}/discard`, { findingId: finding.finding_id, ...(reason.trim() ? { reason: reason.trim() } : {}) }); if (identity.current.targetId === target && identity.current.sectionId === selected) { startGen.current += 1; setSession(data); } }
    catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); }
    finally { if (opGen.current === op && identity.current.targetId === target) setBusy(false); }
  };
  const talk = async () => { if (!message.trim()) return; const target = targetId, selected = sectionId, sessionId = session!.id, text = message; startGen.current += 1; const op = ++opGen.current; setBusy(true); setError(''); try { const data = await request(`/${sessionId}/talk`, { message: text }); if (identity.current.targetId === target && identity.current.sectionId === selected) { startGen.current += 1; setSession(data); setMessage(''); } } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); } finally { if (opGen.current === op && identity.current.targetId === target) setBusy(false); } };
  const propose = async (finding: Finding) => { const answer = answers[finding.finding_id] ?? ''; const target = targetId, selected = sectionId, sessionId = session!.id; startGen.current += 1; const op = ++opGen.current; setBusy(true); setError(''); try { await request(`/${sessionId}/propose`, { findingId: finding.finding_id, answer }); if (identity.current.targetId === target && identity.current.sectionId === selected) { setAnswers(current => ({ ...current, [finding.finding_id]: '' })); const fresh = await request(`/${sessionId}`); startGen.current += 1; setSession(fresh); } } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); } finally { if (opGen.current === op && identity.current.targetId === target) setBusy(false); } };
  const discardAll = async () => {
    const target = targetId, selected = sectionId, sessionId = session!.id;
    startGen.current += 1; const op = ++opGen.current; setBusy(true); setError('');
    try {
      await request(`/${sessionId}/discard`, { discardAll: true });
      if (identity.current.targetId === target && identity.current.sectionId === selected) { startGen.current += 1; setSession(null); setStale(false); }
    } catch (e) { if (identity.current.targetId === target && identity.current.sectionId === selected) setError((e as Error).message); }
    finally { if (opGen.current === op && identity.current.targetId === target) setBusy(false); }
  };
  const notice = handledNotice && createPortal(<p className="review-handled-notice" role="status">{t('review.allHandled')}</p>, document.body);
  const startedAt = Date.parse(live?.startedAt ?? live?.createdAt ?? '') || now;
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const answered = (live?.turns ?? []).some(turn => turn.runId === live?.runId && ['completed', 'succeeded'].includes(turn.status));
  const cluster = hostKey && <div className="review-cluster" data-testid="review-cluster">
    {!running && (live?.judgments ?? 0) > 0 && <p className="review-waiting-note review-judgments" data-testid="review-judgments">{t('review.judgments', { n: live?.judgments ?? 0 })}</p>}
    {running && <WaitingCard seconds={seconds} judgments={live?.judgments ?? 0} busy={busy} onCancel={() => void discardAll()} />}
    {live?.result?.state === 'invalid' && <p role="alert" className="review-status">{t('review.invalid')}</p>}
    {live?.result?.state === 'failed' && <p role="alert" className="review-status">{t('review.failed')}{failedWhy && <><br /><span className="review-reason">{failedWhy}</span></>}</p>}
    {live && failed && !stale && <button type="button" className="review-btn review-btn-secondary" disabled={busy} onClick={() => void start()}>{t('review.again')}</button>}
    {stale && <div className="review-stale review-status"><strong>{t('review.stale')}</strong><p>{t('review.staleNote')}</p><div className="review-card-actions"><button type="button" className="review-btn review-btn-secondary" disabled={busy} onClick={() => void start()}>{t('review.again')}</button><button type="button" className="review-btn review-btn-quiet" disabled={busy} onClick={() => void discardAll()}>{t('review.discardAll')}</button></div></div>}
    {findings.length > 0 && findings.map((finding, index) => {
      const decision = decisionFor(finding);
      const isActive = !decision && active?.finding_id === finding.finding_id;
      // The open card folds away in place when it is decided or another proposal is opened; the pill or the done line takes its room.
      return <Fragment key={finding.finding_id}>
        <Fold key={`${live?.id}:${finding.finding_id}`} open={isActive}>
          <ProposalCard nodeRef={node => { if (node) findingNodes.current.set(finding.finding_id, node); else findingNodes.current.delete(finding.finding_id); }} finding={finding} index={index} total={findings.length} position={index + 1} sectionContent={live?.section_content ?? ''} judgments={judgments} busy={busy} notice={blocked.has(finding.finding_id) ? t('review.targetChanged') : ''} focused={focusedFinding === finding.finding_id} ghost={!isActive} linked={linked.includes(index + 1)} onLink={onLink} onAdopt={text => void apply(finding, text)} onSkip={reason => void discard(finding, reason)} onAsk={() => { setAskFor(current => current === finding.finding_id ? '' : finding.finding_id); }}>
            {askFor === finding.finding_id && <div className="review-chat"><textarea id="review-message" aria-label={t('review.talk')} value={message} onChange={event => setMessage(event.target.value)} /><button type="button" className="review-btn review-btn-secondary" disabled={busy || !message.trim()} onClick={() => void talk()}>{t('action.send')}</button></div>}
            {(live?.turns ?? []).map((turn, turnIndex) => <p className="review-turn" key={turnIndex}>{t('review.you', { message: turn.message })}</p>)}
            {finding.decision_required && answered && <div className="review-answer"><label htmlFor={`review-answer-${index}`}>{t('review.answerLabel')}</label><textarea id={`review-answer-${index}`} value={answers[finding.finding_id] ?? ''} onChange={event => setAnswers(current => ({ ...current, [finding.finding_id]: event.target.value }))} /><button type="button" className="review-btn review-btn-secondary" disabled={busy || !(answers[finding.finding_id] ?? '').trim()} onClick={() => void propose(finding)}>{t('review.makeProposal')}</button></div>}
          </ProposalCard>
        </Fold>
        {decision ? <DonePill index={index} action={decision.action} /> : !isActive && <ProposalPill finding={finding} index={index} onOpen={() => focusFinding(finding.finding_id)} />}
      </Fragment>;
    })}
    {error && <p className="review-error" role="alert">{error}</p>}
  </div>;
  return <>{notice}{cluster && hostKey && createPortal(cluster, reviewHost(hostKey))}</>;
}
