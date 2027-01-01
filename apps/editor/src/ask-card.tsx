// Ask: a question about the selection, an image, a section or the whole article, answered in Markdown in a card.
// Nothing here can change the article. The target is marked by a decoration that only meta transactions set (no step,
// never in the undo history, never saved), and the card holds no action that edits text.
import { CloseIcon } from './close-icon';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { EditorContent, useEditor } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { markdownExtensions, ShieldedMarkdown } from './markdown.mjs';
import { imageUrlFor } from './image-node.mjs';
import { agentFailureText, type AgentFailure } from './agent-error';
import type { RequestImage } from './inline-request.mjs';
import { ThreeStrings } from './brand-mark';
import { t, type MessageKey } from './i18n';
import { awaitAgentRun, cancelAgentRun, startAgentRun } from './agent-run';
import './ask.css';

export type AskScope =
  | { kind: 'selection'; spans: string[] }
  | { kind: 'image'; image: RequestImage; occurrence: number }
  | { kind: 'section'; section_id: string }
  | { kind: 'article' };
/** What a card asks about: the scope sent to the server, and what the card shows of it. */
export type AskTarget = { scope: AskScope; quote: string; heading: string };
type Turn = { question: string; status: 'waiting' | 'answered' | 'failed'; answer?: string; streamingAnswer?: string; error?: string; stale?: boolean; imageAttached?: boolean; startedAt: number };
export type AskSession = { draftId: string; target: AskTarget; turns: Turn[]; thread?: string; input: string };

// ---- The target in the text ---------------------------------------------------------------------------------------

type Span = { from: number; to: number };
type AskMark = { spans: Span[]; texts: string[]; anchor: number; image: RequestImage | null; gone: boolean };
export const askTargetKey = new PluginKey<AskMark | null>('askTarget');
const spanText = (state: Pick<EditorState, 'doc'>, span: Span) => state.doc.textBetween(span.from, span.to, '\n', '￼');

/** Maps the asked-about spans through every edit; `gone` once one of them is edited or deleted. Meta-only to set or clear. */
export const askTargetExtension = Extension.create({
  name: 'askTarget',
  addProseMirrorPlugins() {
    return [new Plugin<AskMark | null>({
      key: askTargetKey,
      state: {
        init: () => null,
        apply(tr, current, _old, state) {
          const meta = tr.getMeta(askTargetKey) as { clear: true } | { spans: Span[]; anchor: number; image: RequestImage | null } | undefined;
          if (meta && 'clear' in meta) return null;
          if (meta) return { spans: meta.spans, anchor: meta.anchor, image: meta.image, texts: meta.spans.map(span => spanText(state, span)), gone: false };
          if (!current || !tr.docChanged) return current;
          const spans = current.spans.map(span => { const from = tr.mapping.map(span.from, 1), to = tr.mapping.map(span.to, -1); return { from, to: Math.max(from, to) }; });
          const gone = current.gone || spans.some((span, index) => span.to <= span.from || spanText(state, span) !== current.texts[index]) ||
            (current.image !== null && state.doc.nodeAt(spans[0]?.from ?? -1)?.type.name !== 'image');
          return { ...current, spans, anchor: tr.mapping.map(current.anchor, -1), gone };
        },
      },
      props: {
        decorations(state) {
          const mark = askTargetKey.getState(state);
          const live = mark?.spans.filter(span => span.to > span.from && span.to <= state.doc.content.size) ?? [];
          return live.length ? DecorationSet.create(state.doc, live.map(span => Decoration.inline(span.from, span.to, { class: 'ask-target' }))) : null;
        },
      },
    })];
  },
});
export const askTargetMark = (state: EditorState) => askTargetKey.getState(state) ?? null;

// ---- The conversation ---------------------------------------------------------------------------------------------

const POLL_MS = 700;
const MAX_POLLS = 430; // about five minutes, the agents' own limit
const failure = (result: AgentFailure) => agentFailureText(result) ?? (result.code === 'empty' ? t('ask.empty') : t('ask.failed'));
class AskFailure extends Error {}

/**
 * One card at a time. Every request carries the generation it started in: closing, a new card, a draft switch or
 * unmounting moves the generation on and aborts the fetch, so a late answer finds nothing to write into. The question
 * the agent is still working on is cancelled on the server too, so the agent stops instead of running out its time.
 */
export function useAsk(apiBase: string) {
  const [session, setSession] = useState<AskSession | null>(null);
  const generation = useRef(0);
  const abort = useRef<AbortController | undefined>(undefined);
  const live = useRef(session); live.current = session;
  const pending = useRef<{ id: string; draftId: string } | null>(null);
  const askUrl = (id: string, draftId: string) => `${apiBase}/api/asks/${id}?target=${encodeURIComponent(draftId)}`;
  const askStreamUrl = (id: string, draftId: string) => `${apiBase}/api/asks/${id}/stream?target=${encodeURIComponent(draftId)}`;
  const stopWaiting = () => {
    generation.current++; abort.current?.abort(); abort.current = undefined;
    const asked = pending.current;
    pending.current = null;
    if (asked) cancelAgentRun(askUrl(asked.id, asked.draftId));
  };
  useEffect(() => () => stopWaiting(), []);
  const open = (draftId: string, target: AskTarget) => { stopWaiting(); setSession({ draftId, target, turns: [], input: '' }); };
  const close = () => { stopWaiting(); setSession(null); };
  const setInput = (input: string) => setSession(current => (current ? { ...current, input } : current));
  const send = async (question: string, revision: string) => {
    const current = live.current;
    if (!current || !question.trim() || current.turns.at(-1)?.status === 'waiting') return;
    stopWaiting();
    const mine = generation.current, controller = new AbortController();
    abort.current = controller;
    const { draftId, target, thread } = current;
    const update = (change: Partial<Turn>, extra: Partial<AskSession> = {}) => {
      if (generation.current !== mine) return;
      setSession(s => (s && s.draftId === draftId ? { ...s, ...extra, turns: s.turns.map((turn, index) => (index === s.turns.length - 1 ? { ...turn, ...change } : turn)) } : s));
    };
    // The waiting turn is recorded at once, so a second send before the next render sees it and stops.
    const waitingSession: AskSession = { ...current, input: '', turns: [...current.turns, { question: question.trim(), status: 'waiting', startedAt: Date.now() }] };
    live.current = waitingSession; setSession(waitingSession);
    try {
      const begun = await startAgentRun(`${apiBase}/api/asks`, { target: draftId, revision, scope: target.scope, question: question.trim(), ...(thread ? { thread } : {}) }, () => generation.current === mine, id => askUrl(id, draftId));
      if (!begun) return;
      const { response: started, opened } = begun;
      if (started.status === 409) throw new AskFailure(t('ask.sectionMissing'));
      if (!started.ok) throw new AskFailure(agentFailureText(opened) ?? t('ask.sendFailed'));
      update({}, { thread: opened.thread });
      pending.current = { id: opened.id, draftId };
      const outcome = await awaitAgentRun({
        streamUrl: askStreamUrl(opened.id, draftId),
        pollUrl: askUrl(opened.id, draftId),
        streaming: opened.streaming === true,
        signal: controller.signal,
        stillMine: () => generation.current === mine,
        pollMs: POLL_MS,
        maxPolls: MAX_POLLS,
        onChunk: chunk => {
          if (typeof chunk.preview === 'string' && chunk.preview) update({ streamingAnswer: chunk.preview });
        },
      });
      if (!outcome || generation.current !== mine) return;
      if (outcome.timedOut) throw new AskFailure(t('ask.timedOut'));
      const { result } = outcome;
      if (!outcome.ok || result.status === 'failed') throw new AskFailure(failure(result));
      if (result.status !== 'completed') throw new AskFailure(failure(result));
      update({ status: 'answered', answer: result.answer, streamingAnswer: undefined, stale: result.stale === true, imageAttached: result.imageAttached }, { thread: result.thread ?? opened.thread });
      return;
    } catch (error) {
      if (generation.current !== mine || (error instanceof DOMException && error.name === 'AbortError')) return;
      update({ status: 'failed', error: error instanceof AskFailure ? error.message : t('ask.failed') });
    } finally {
      if (generation.current === mine) { abort.current = undefined; pending.current = null; }
    }
  };
  // Stop: the question goes back into the box, and the answer on its way is dropped.
  const stop = () => {
    stopWaiting();
    setSession(s => { const last = s?.turns.at(-1); return s && last?.status === 'waiting' ? { ...s, input: last.question, turns: s.turns.slice(0, -1) } : s; });
  };
  // Try again: the failed question is asked again.
  const retry = (revision: string) => {
    const s = live.current, last = s?.turns.at(-1);
    if (!s || last?.status !== 'failed') return;
    const trimmed = { ...s, turns: s.turns.slice(0, -1) };
    live.current = trimmed; setSession(trimmed);
    void send(last.question, revision);
  };
  return { session, open, close, send, stop, retry, setInput, waiting: session?.turns.at(-1)?.status === 'waiting' };
}

// ---- The card -----------------------------------------------------------------------------------------------------

// An answer is read-only Markdown in the editor's own schema: HTML stays text in a protected block, and pictures, which
// would fetch whatever an answer names, are shown as their description.
const withoutPictures = (markdown: string) => markdown.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1');
function AnswerView({ markdown }: { markdown: string }) {
  const editor = useEditor({ extensions: [...markdownExtensions(), ShieldedMarkdown], editable: false, content: withoutPictures(markdown), contentType: 'markdown', editorProps: { attributes: { class: 'ask-answer-doc', role: 'document', 'aria-label': t('ask.answer') } } }, [markdown]);
  return <EditorContent editor={editor} className="ask-answer-body" data-testid="ask-answer" />;
}

function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <span className="ask-elapsed" data-testid="ask-elapsed">{t('ask.elapsed', { n: Math.max(0, Math.floor((now - since) / 1000)) })}</span>;
}

export type AskCardProps = {
  session: AskSession;
  apiBase: string;
  layout: 'anchored' | 'side' | 'sheet' | 'static';
  style?: CSSProperties;
  targetChanged: boolean;
  canRequest: boolean;
  onSend: (question: string) => void;
  onInput: (text: string) => void;
  onStop: () => void;
  onRetry: () => void;
  onClose: () => void;
  onToRequest: () => void;
};

// The side card scrolls with the text it was opened beside, then stays in the window: held under the masthead as the text
// goes by, and lifted when it would run off the bottom. Written straight to the element, so scrolling never re-renders the editor.
function useSidePin(ref: RefObject<HTMLElement | null>, active: boolean, place: string) {
  useLayoutEffect(() => {
    const card = ref.current;
    if (!active || !card) return;
    let frame = 0;
    const pin = () => {
      frame = 0;
      card.style.transform = '';
      const box = card.getBoundingClientRect(), header = document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0;
      const least = Math.max(header, 0) + 16, most = Math.max(least, window.innerHeight - box.height - 16);
      const top = Math.min(Math.max(box.top, least), most);
      if (top !== box.top) card.style.transform = `translateY(${top - box.top}px)`;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(pin); };
    pin();
    const observer = new ResizeObserver(schedule);
    observer.observe(card);
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', schedule);
    return () => { cancelAnimationFrame(frame); observer.disconnect(); window.removeEventListener('scroll', schedule); window.removeEventListener('resize', schedule); card.style.transform = ''; };
  }, [ref, active, place]);
}

export function AskCard({ session, apiBase, layout, style, targetChanged, canRequest, onSend, onInput, onStop, onRetry, onClose, onToRequest }: AskCardProps) {
  const { target, turns } = session;
  const last = turns.at(-1);
  const waiting = last?.status === 'waiting';
  const answers = turns.filter(turn => turn.status === 'answered');
  const rootRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  useSidePin(rootRef, layout === 'side', `${session.draftId}|${style?.left}|${style?.top}|${style?.width}`);
  const [copy, setCopy] = useState<'' | 'copied' | 'failed'>('');
  const scope = target.scope;
  const pill = scope.kind === 'section' ? t('ask.scope.section', { heading: target.heading }) : t(`ask.scope.${scope.kind}` as MessageKey);
  // An answer or a failure hands the box back, unless the writer has gone on to type elsewhere (the text, another control).
  const settled = turns.length > 0 && !waiting ? `${turns.length}:${last?.status}` : '';
  useEffect(() => {
    if (!settled) return;
    const active = document.activeElement;
    if (!active || active === document.body || rootRef.current?.contains(active)) inputRef.current?.focus({ preventScroll: true });
  }, [settled]);
  useEffect(() => { setCopy(''); }, [answers.length]);
  const copyAnswer = () => {
    const text = answers.at(-1)?.answer ?? '';
    navigator.clipboard.writeText(text).then(() => setCopy('copied'), () => setCopy('failed'));
  };
  const image = scope.kind === 'image' ? scope.image : null;
  const thumb = image ? imageUrlFor(image.src, { apiBase, targetId: session.draftId }) : '';
  const unseen = image && answers.some(turn => turn.imageAttached === false);
  return <form ref={rootRef} className={`ask-card is-${layout}`} role="dialog" aria-label={t('ask.aria')} data-scope={scope.kind} style={style} onSubmit={event => { event.preventDefault(); if (!composing.current && !waiting) onSend(session.input); }}>
    <header className="ask-head">
      <strong>{t('ask.heading')}</strong>
      <span className="ask-scope" data-testid="ask-scope">{pill}</span>
      <button type="button" className="ask-close" aria-label={t('action.close')} onClick={onClose}><CloseIcon /></button>
    </header>
    <p className="ask-no-edit" data-testid="ask-no-edit">{t('ask.noEdit')}</p>
    {image ? <div className="ask-image" data-testid="ask-image-target">
      {thumb ? <img src={thumb} alt="" /> : <span className="ask-image-missing" aria-hidden="true" />}
      <span>{image.alt || image.src}</span>
    </div> : target.quote && <p className="ask-quote" data-testid="ask-quote">{target.quote}</p>}
    {targetChanged && <p className="ask-note" data-testid="ask-target-changed">{t('ask.targetChanged')}</p>}
    {turns.length > 0 && <ol className="ask-turns" aria-label={t('ask.answer')}>
      {turns.map((turn, index) => <li key={index} className="ask-turn" data-status={turn.status}>
        <p className="ask-question"><span className="ask-visually-hidden">{t('ask.question')}: </span>{turn.question}</p>
        {turn.status === 'answered' && <>
          {turn.stale && <p className="ask-note" data-testid="ask-stale">{t('ask.stale')}</p>}
          <AnswerView markdown={turn.answer ?? ''} />
        </>}
        {turn.status === 'failed' && <p className="ask-error" role="alert">{turn.error}</p>}
        {turn.status === 'waiting' && <>
          {turn.streamingAnswer && <div className="ask-streaming" data-testid="ask-streaming" aria-live="polite">{withoutPictures(turn.streamingAnswer)}</div>}
          <p className="ask-busy" role="status"><ThreeStrings animated height={12} /><span>{t('ask.busy')}</span><Elapsed since={turn.startedAt} /><button type="button" className="btn-quiet ask-stop" onClick={onStop}>{t('ask.stop')}</button></p>
        </>}
      </li>)}
    </ol>}
    {unseen && <p className="ask-note" data-testid="ask-image-unseen">{t('ask.imageUnseen')}</p>}
    <label className="ask-input">
      <span className="ask-visually-hidden">{turns.length ? t('ask.followUp') : t('ask.label')}</span>
      <input ref={inputRef} autoFocus aria-label={turns.length ? t('ask.followUp') : t('ask.label')} value={session.input} disabled={waiting} placeholder={turns.length ? t('ask.followUp') : t(scope.kind === 'article' ? 'ask.placeholder.article' : scope.kind === 'section' ? 'ask.placeholder.section' : scope.kind === 'image' ? 'ask.placeholder.image' : 'ask.placeholder')}
        onChange={event => onInput(event.target.value)}
        onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { setTimeout(() => { composing.current = false; }, 50); }}
        onKeyDown={event => { if (event.key === 'Enter' && (composing.current || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} />
      <button type="submit" className="btn-secondary" disabled={waiting || !session.input.trim()}>{t('ask.submit')}</button>
    </label>
    {(turns.length > 0 || scope.kind === 'selection' || scope.kind === 'image') && <div className="ask-actions">
      {last?.status === 'failed' && <button type="button" className="btn-secondary" onClick={onRetry}>{t('ask.retry')}</button>}
      {answers.length > 0 && <button type="button" className="btn-quiet" onClick={copyAnswer}>{t('ask.copy')}</button>}
      {(scope.kind === 'selection' || scope.kind === 'image') && <button type="button" className="btn-quiet" disabled={!canRequest || waiting} onClick={onToRequest}>{t('ask.toRequest')}</button>}
      {/* Before any answer the header × is the one way out; the footer close joins it once there is something to read. */}
      {turns.length > 0 && <button type="button" className="btn-quiet ask-dismiss" onClick={onClose}>{t('ask.close')}</button>}
      {copy && <span className="ask-copy-status" role="status">{t(copy === 'copied' ? 'ask.copied' : 'ask.copyFailed')}</span>}
    </div>}
  </form>;
}
