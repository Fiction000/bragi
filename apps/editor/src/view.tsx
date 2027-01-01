import { boldFix } from './bold-fix';
// The heavier mincho is the editor's alone (the heading the caret is under); the list never draws it, so it loads with this file.
import '@fontsource/shippori-mincho/600.css';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type CSSProperties } from 'react';
import { runViewTransition, type Direction } from './view-transition';
import { EditorContent, useEditor } from '@tiptap/react';
import WriterToolbar from './toolbar';
import { LanguageCodeBlockExtension } from './code-block';
import { ImageExtension } from './image-view';
import { imageUrlFor } from './image-node.mjs';
import { imageDropExtension, uploadAndInsert, uploadImage } from './images';
import { blockMarkdown, fileStyle, markdownExtensions, readSource, serializeMarkdown, ShieldedMarkdown, sourceBlocks, withFileStyle } from './markdown.mjs';
import { idleWriter, type IdleWriter } from './idle-write.mjs';
import { countProtected, FootnoteRefExtension, ProtectedBlockExtension, ProtectedLock } from './protected-block-view';
import { getLang, t, type MessageKey } from './i18n';
import { T } from './i18n-react';
import { mediumLabel } from './display-names';
import { Extension, type Editor, type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { EditorState, NodeSelection, Plugin, PluginKey, TextSelection, type Selection, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { changedBlockIndices, randomUUID } from './model';
import { apiBase as routeApiBase, setConfirmLeave } from './base';
import { FinishJudgments } from './finish-judgments';
import { BrandHome } from './shell';
import { FinishDiff } from './finish-diff';
import { FinishPush, type PushState } from './finish-push';
import { CommitNote } from './finish-note';
import { pickNextDraft, summarizeEdits } from './finish-summary.mjs';
import { pickInitialTarget, slugFromApiBase } from './run-selection.mjs';
import { findReplacements, previewContext, replaceSelected } from './search-replace.mjs';
import { buildImageTransaction, buildMultiTransaction, deleteInlineRange, imageRequestTarget, inlineAnswer, inlineTargetKey, inlineTargetPlugin, inlineTargetSpans, liveImageAt, locateInlineQuote, parseReplacementContent, requestTarget, type InlineAnswer, type RequestImage, type RequestTarget } from './inline-request.mjs';
import { closeHistory, undoDepth } from '@tiptap/pm/history';
import { CloseIcon } from './close-icon';
import { BragiIcon } from './icons';
import { channelIconFor } from './icon-resolve';
import { AskCard, askTargetExtension, askTargetKey, askTargetMark, useAsk, type AskTarget } from './ask-card';
import { agentErrorText, probeAgentEnabled } from './agent-error';
import { charDiff, compactSegments } from './finish-summary.mjs';
import { cardEditKey, editedReplacements } from './card-edit.mjs';
import ReviewPanel, { type ReviewAnchor, type ReviewView } from './review-panel';
import { ThreeStrings } from './brand-mark';
import { reviewHost } from './review-slot';
import { EditorInspector, NO_RAIL_STATE, useActiveJudgments, useInspectorOpen, type RailState } from './judgments-rail';
import EditorMenu from './editor-menu';
import { RenameDraftDialog, localizedDraftError, postDuplicateDraft } from './draft-lifecycle-dialogs';
import HeadingJump, { collectHeadings, currentHeadingIndex, type HeadingItem, type JumpOrigin } from './heading-jump';
import './suggestions.css';
import './review-cards.css';
import { FrontmatterDrawer } from './frontmatter-drawer';
import SourceView from './source-view';
import { createSourceSession, normalizeForTextarea, parseSourceEdit, type SourceSession } from './source-mode.mjs';
import { acceptSuggestion, addSuggestion, adoptedAtSelection, createSuggestionPlugin, isViewOnly, locateQuote, openSuggestion, ProposalAdopted, ProposalQuote, proposalFreeDoc, rejectSuggestion, resetSuggestion, restoreSuggestions, serializeSuggestions, stripProposalMarks, suggestionKey, suggestionsFor } from './suggestions.mjs';
import { backupKey, takeBackup } from './local-backup.mjs';
import { awaitAgentRun, cancelAgentRun, startAgentRun, waitWhileComposing } from './agent-run';
import { createLookaheadController, safeFocusSnippet } from './prefetch';
import ConfirmDialog from './confirm-dialog';
import { ConflictBand, ConflictPanel } from './conflict-panel';
import { resolveConflictBody, type ConflictResolution, type ConflictView } from './conflict-resolve.mjs';
import { pendingStoreDecisions as pendingDecisionsFor, readConflictResponse, settleStoreDecisions, type StoreDecision } from './store-decisions.mjs';
import { copyTextToClipboard } from './clipboard';
import { findPlaceholders, placeholderItems } from './placeholders.mjs';
import { useFocusTrap } from './focus-trap';
import { getJson, failureOf, loadFailure, Loading, LoadError, type LoadFailure } from './load-state';
import { COMPACT_HEADERS, expandRow } from './compact-rows.mjs';

type Note = { id: string; anchor: { blockIndex: number; text: string }; body: string };
type State = { markdown: string; notes: Note[] };
type Target = { id: string; title: string; medium: string; version: string; finished: boolean };
type Save = 'clean' | 'dirty' | 'saving' | 'saved' | 'failed' | 'conflict' | 'backupFailed';
type Finish = 'idle' | 'finishing' | 'finished' | 'finishFailed';
type Model = { save: Save; finish: Finish };
type Event = { type: 'edit' | 'saving' | 'saved' | 'failed' | 'conflict' | 'backupFailed' | 'finish' | 'finished' | 'finishFailed' | 'reset' };
// Why the finished text did not reach the file, in words; an unknown reason is quoted as the server gave it.
const WRITE_BACK_REASONS = ['changed', 'dialect_violation', 'encoding_changed', 'missing'];
const writeBackKey = (reason?: string) => (WRITE_BACK_REASONS.includes(reason ?? '') ? `writeBack.${reason}` : 'writeBack.other') as MessageKey;
const writeBackIssueOf = (wb: unknown): { written: boolean; reason?: string; backupWarning?: boolean } | null => {
  if (!wb || typeof wb !== 'object') return null;
  const rec = wb as { written?: unknown; reason?: unknown; backupWarning?: unknown };
  if (rec.written !== false && !rec.backupWarning) return null;
  return { written: rec.written !== false, reason: typeof rec.reason === 'string' ? rec.reason : undefined, backupWarning: Boolean(rec.backupWarning) };
};
const gitReason = (g: { reason?: string; message?: string }) => { const key = `finish.git.reason.${g.reason}` as MessageKey; return t(key) !== key ? t(key) : g.message ?? ''; };
const reducer = (m: Model, e: Event): Model => {
  if (e.type === 'reset') return { save: 'clean', finish: 'idle' };
  // Each keystroke reports an edit: once the text is unsaved it is the same model, and nothing is drawn again for it.
  if (e.type === 'edit') return m.save === 'dirty' && m.finish === 'idle' ? m : { save: 'dirty', finish: 'idle' };
  if (e.type === 'saving') return { ...m, save: 'saving' };
  if (e.type === 'saved') return { ...m, save: 'saved' };
  if (e.type === 'failed' || e.type === 'conflict' || e.type === 'backupFailed') return { ...m, save: e.type };
  if (e.type === 'finish') return { ...m, finish: 'finishing' };
  return { ...m, finish: e.type };
};
// How long typing pauses before the text is written out as Markdown (a save comes later still, at 800 ms).
const WRITE_PAUSE_MS = 300;
const STATUS_KEY: Record<Save, MessageKey | null> = { clean: 'save.saved', dirty: 'save.dirty', saving: 'save.saving', saved: 'save.saved', failed: 'save.failed', conflict: 'save.conflict', backupFailed: 'save.backupFailed' };
const statusText = (save: Save) => { const key = STATUS_KEY[save]; return key ? t(key) : ''; };
const searchQuote = (value: string) => value.replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/(\*\*|__|~~)(.+?)\1/g, '$2').replace(/(`+)(.+?)\1/g, '$2').replace(/(^|\s)([*_~])([^*_~]+)\2(?=$|\s)/g, '$1$3').replace(/^#{1,6}\s+|^>\s+/gm, '');
const blocks = (s: string) => s.split(/\n\s*\n/).map(x => x.replace(/^#{1,6}\s+|^>\s?|^[-*+]\s+|^\d+\.\s+/gm, '').replace(/[*_`\[\]()]/g, '').trim()).filter(Boolean);
class StaleInline extends Error {}
const parseSource = (text: string, session: SourceSession) => parseSourceEdit(text, { originalFront: session.committedFront, originalBody: session.committedBody, hadCrlf: session.hadCrlf, heldFront: session.heldFront });
type InlineMulti = { from: number; to: number; paragraphs: number; spans: { from: number; to: number; markdown: string; text: string }[] };
// `content` holds one replacement per span for a multi-paragraph answer; null removes that span. `texts` is the same answer as
// the agent's Markdown, which the writer can edit in the card before taking it.
type InlineResult = { kind: InlineAnswer; rows: { id: number; segments: { type: 'same' | 'del' | 'ins'; text: string }[] }[]; content: (JSONContent[] | null)[]; texts?: string[]; request: string; rationale: string };
type InlineRange = { from: number; to: number; quote: string; context_before: string; context_after: string; occurrence: number };
type InlineImage = Extract<RequestTarget, { kind: 'image' }>;
// An answer about an image: `update` and `remove` change the article when accepted, `keep` and `brief` only advise.
type ImageResult = { action: 'update' | 'remove' | 'keep' | 'brief'; alt?: string; title?: string | null; brief?: string; rationale: string; imageAttached: boolean; request: string };
const IMAGE_LABEL: Record<ImageResult['action'], MessageKey> = { update: 'inline.imageUpdateLabel', remove: 'inline.imageRemoveLabel', keep: 'inline.adviceLabel', brief: 'inline.imageBriefLabel' };
const reviewAnchorKey = new PluginKey<DecorationSet>('reviewAnchors');
const reviewAnchorMarker = Extension.create({
  name: 'reviewAnchorMarker',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: reviewAnchorKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (transaction, decorations) => transaction.getMeta(reviewAnchorKey) ?? (transaction.docChanged ? decorations.map(transaction.mapping, transaction.doc) : decorations),
      },
      props: { decorations: state => reviewAnchorKey.getState(state) ?? DecorationSet.empty },
    })];
  },
});
// The margin's write-a-reason button: a pen over a line, so it never reads as the text's own + (insert a block).
const NoteIcon = () => <svg className="note-icon" width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M11.6 3.2l3.2 3.2-7.3 7.3-3.9.7.7-3.9z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /><path d="M10.2 4.6l3.2 3.2" stroke="currentColor" strokeWidth="1.3" /><path d="M3 16.2h12" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" /></svg>;
const BubbleIcon = () => <svg className="review-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 3.5a1.5 1.5 0 0 1 1.5-1.5h8a1.5 1.5 0 0 1 1.5 1.5v6a1.5 1.5 0 0 1-1.5 1.5H7l-3 2.5V11h0A1.5 1.5 0 0 1 2.5 9.5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" /></svg>;
// Whether a click on a proposal's yellow words may open them for editing; the editor fills this in with its own state.
const proposalGate = { canOpen: () => false };
const suggestionExtension = Extension.create({ name: 'inlineSuggestions', addProseMirrorPlugins: () => [createSuggestionPlugin({ canOpen: () => proposalGate.canOpen() }), inlineTargetPlugin] });
// The blocks a section covers: from its heading (or the start, for text before the first heading) up to the next heading.
// Ask caps what it sends from a selection the way the server does: 50 passages, 4,000 characters each, 12,000 in all.
const MAX_ASK_SPANS = 50, MAX_ASK_SPAN = 4000, MAX_ASK_TEXT = 12_000;
type AskPick = { target: AskTarget; spans: { from: number; to: number }[]; anchor: number; image: RequestImage | null };
const plainHeading = (heading: string) => heading.replace(/^ {0,3}#{1,6}\s*/, '').replace(/\s*#*\s*$/, '').trim();
// The section a heading trigger stands for, matched the way the review matches it: by position, unless the text disagrees.
const askSection = (sections: { heading: string; section_id: string }[], ordinal: number, text: string) => {
  const headings = sections.filter(item => item.heading.startsWith('#'));
  const byText = headings.filter(item => plainHeading(item.heading) === text.trim());
  const preface = sections[0] && !sections[0].heading.startsWith('#') ? sections[0] : null;
  return ordinal < 0 ? preface : headings[ordinal] && (!byText.length || byText.includes(headings[ordinal])) ? headings[ordinal] : byText.length === 1 ? byText[0] : null;
};
const sectionBlocks = (doc: Editor['state']['doc'], view: Pick<ReviewView, 'sectionIndex' | 'heading' | 'hasPreface'>) => {
  const headings: number[] = [];
  doc.forEach((node, position) => { if (node.type.name === 'heading') headings.push(position); });
  const isHeading = view.heading.startsWith('#');
  const ordinal = view.sectionIndex - (view.hasPreface ? 1 : 0);
  if (isHeading && headings[ordinal] === undefined) return null;
  const start = isHeading ? headings[ordinal] : 0;
  const end = isHeading ? headings[ordinal + 1] ?? doc.content.size : view.hasPreface ? headings[0] ?? doc.content.size : doc.content.size;
  const blocks: { from: number; to: number }[] = [];
  doc.forEach((node, position) => { if (position >= start && position < end) blocks.push({ from: position, to: position + node.nodeSize }); });
  return { start, end, blocks };
};
// Where `quote` occurs in the text blocks between two positions, as document ranges.
const textMatches = (doc: Editor['state']['doc'], start: number, end: number, quote: string) => {
  const matches: { from: number; to: number }[] = [];
  doc.nodesBetween(start, end, (node, position) => {
    if (!node.isTextblock) return;
    let text = '';
    const positions: number[] = [];
    node.descendants((child, relative) => {
      if (child.isText) {
        for (let i = 0; i < child.text!.length; i++) { text += child.text![i]; positions.push(position + 1 + relative + i); }
      } else if (child.type.name === 'hardBreak') { text += '\n'; positions.push(position + 1 + relative); }
    });
    let from = 0;
    while ((from = text.indexOf(quote, from)) !== -1) {
      const last = from + quote.length - 1;
      if (positions[from] !== undefined && positions[last] !== undefined) matches.push({ from: positions[from], to: positions[last] + 1 });
      from += quote.length;
    }
  });
  return matches;
};
// The words an accepted proposal just put in the text carry a brief brass wash (motion.css `.review-settled`).
const settledKey = new PluginKey<DecorationSet>('reviewSettled');
const settledMarker = Extension.create({
  name: 'reviewSettledMarker',
  addProseMirrorPlugins() {
    return [new Plugin<DecorationSet>({
      key: settledKey,
      state: {
        init: () => DecorationSet.empty,
        apply: (transaction, decorations) => transaction.getMeta(settledKey) ?? (transaction.docChanged ? decorations.map(transaction.mapping, transaction.doc) : decorations),
      },
      props: { decorations: state => settledKey.getState(state) ?? DecorationSet.empty },
    })];
  },
});
const SETTLE_MS = 760;
const reviewAnchorDecorations = (doc: Editor['state']['doc'], anchors: ReviewAnchor[], view: ReviewView | null, wide: boolean, focusFinding: (id: string) => void) => {
  const decorations = [];
  // The section under review is tinted from its heading to its last paragraph while the agent works.
  const range = view ? sectionBlocks(doc, view) : null;
  if (view?.hold && range) range.blocks.forEach((block, index) => decorations.push(Decoration.node(block.from, block.to, { class: index < range.blocks.length - 1 ? 'review-section-hold has-gap' : 'review-section-hold' })));
  let host: { before: number; after: number } | null = null;
  for (const anchor of anchors) {
    if (!anchor.quote) continue;
    const section = sectionBlocks(doc, anchor);
    if (!section) continue;
    const matches = textMatches(doc, section.start, section.end, anchor.quote);
    if (matches.length !== 1) continue;
    const badge = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'][anchor.number - 1] ?? `#${anchor.number}`;
    const activate = (event: globalThis.Event) => {
      if (event.type === 'keydown' && (event as globalThis.KeyboardEvent).key !== 'Enter' && (event as globalThis.KeyboardEvent).key !== ' ') return;
      event.preventDefault();
      event.stopPropagation();
      focusFinding(anchor.findingId);
    };
    const isActive = anchor.pending && view?.activeFindingId === anchor.findingId;
    // The sentence the card is about: a soft wash and an accent underline (the card shows the change itself).
    if (isActive) {
      decorations.push(Decoration.inline(matches[0].from, matches[0].to, { class: 'review-target' }));
      const $from = doc.resolve(matches[0].from);
      host = { before: $from.before(1), after: $from.after(1) };
    }
    decorations.push(Decoration.widget(matches[0].to, () => {
      const element = document.createElement('span');
      element.className = 'review-anchor-widget';
      element.setAttribute('aria-label', t('review.finding', { n: anchor.number }));
      const label = document.createElement('span');
      label.className = anchor.pending ? 'review-anchor-badge is-open' : 'review-anchor-badge';
      label.textContent = badge;
      if (anchor.pending) {
        label.setAttribute('role', 'button');
        label.setAttribute('tabindex', '0');
        label.addEventListener('click', activate);
        label.addEventListener('keydown', activate);
      }
      element.append(label);
      return element;
    }, { side: 1, key: `review-anchor-${anchor.number}-${anchor.findingId}-${anchor.pending ? 'open' : 'done'}` }));
  }
  // Cards and the waiting card sit by the sentence they are about; with none, by the section's heading.
  if (view?.hostKey) {
    const at = host ?? (range?.blocks[0] ? { before: range.blocks[0].from, after: range.blocks[0].to } : null);
    if (at) decorations.push(Decoration.widget(wide ? at.before : at.after, () => reviewHost(view.hostKey!), { side: wide ? -1 : 1, key: `${view.hostKey}:${wide ? 'wide' : 'narrow'}`, stopEvent: () => true, ignoreSelection: true }));
  }
  return DecorationSet.create(doc, decorations);
};
const changedMarker = Extension.create({
  name: 'changedMarker',
  addGlobalAttributes() {
    return [{
      types: ['paragraph', 'heading', 'blockquote', 'bulletList', 'orderedList', 'taskList', 'listItem', 'codeBlock', 'table', 'horizontalRule', 'protectedBlock'],
      attributes: {
        changed: {
          default: false,
          parseHTML: element => element.getAttribute('data-changed') === 'true',
          renderHTML: attributes => attributes.changed ? { 'data-changed': 'true' } : {},
        },
      },
    }];
  },
});
// Each top-level block as Markdown: the source's once per source text, the editor's once per block node (an edit
// replaces only the nodes it touches, so the rest keep their entry).
const sourceCache: { source: string | null; blocks: string[] | null } = { source: null, blocks: null };
const blockText = new WeakMap<ProseMirrorNode, string>();
const blocksOf = (editor: Editor, source: string) => {
  const manager = editor.markdown!;
  if (sourceCache.source !== source) Object.assign(sourceCache, { source, blocks: sourceBlocks(manager, editor.schema, source) });
  const current: string[] = [];
  editor.state.doc.forEach(node => {
    let text = blockText.get(node);
    if (text === undefined) blockText.set(node, (text = blockMarkdown(manager, node.toJSON())));
    current.push(text);
  });
  return { source: sourceCache.blocks ?? current, current };
};
// How many blocks changed, read the way the margin marks are; a block that was deleted counts as well.
const changedCount = (editor: Editor | null, source: string) => {
  if (!editor?.markdown) return 0;
  const all = blocksOf(editor, source);
  const before = all.source.filter(Boolean), after = all.current.filter(Boolean);
  return Math.max(before.length, after.length) - (after.length - changedBlockIndices(before, after).size);
};
// A block is changed when its Markdown is not among the source's blocks in order (longest common subsequence). An
// empty paragraph (the one the editor keeps after a last code block, say) writes nothing, so it is never changed.
const markChanged = (editor: Editor, source: string) => {
  if (!editor.markdown) return;
  const blocks = blocksOf(editor, source);
  const changed = changedBlockIndices(blocks.source, blocks.current);
  const transaction = editor.state.tr;
  let index = 0;
  transaction.doc.forEach((node, position) => {
    const at = index++;
    const shouldMark = changed.has(at) && blocks.current[at] !== '';
    if ('changed' in node.attrs && node.attrs.changed !== shouldMark) transaction.setNodeMarkup(position, undefined, { ...node.attrs, changed: shouldMark });
  });
  transaction.setMeta('addToHistory', false);
  if (transaction.docChanged) editor.view.dispatch(transaction);
};
// Clear ProseMirror's undo stack at a document-load boundary so Cmd/Ctrl+Z never crosses into an empty or previous draft.
const resetHistory = (editor: Editor) => {
  if (editor.isDestroyed) return;
  const { doc, selection, plugins } = editor.state;
  editor.view.updateState(EditorState.create({ doc, selection, plugins }));
};


// A dialog drawn in the page: Tab stays inside it while `trap` is on, and focus goes back where it was when it closes.
function DialogSection({ trap = true, ...props }: ComponentProps<'section'> & { trap?: boolean }) {
  const ref = useRef<HTMLElement | null>(null);
  useFocusTrap(ref, trap);
  return <section ref={ref} {...props} />;
}

export default function App({ onBack, backLabel, backHref = '/', onOpen, onLedger, onExamples, onHome, onSettings, agentSettings, onHelp }: { onBack?: () => void; backLabel?: string; backHref?: string; onOpen?: (path: string, direction?: Direction, replace?: boolean) => void; onLedger?: () => void; onExamples?: () => void; onHome?: (hash: string) => void; onSettings?: () => void; agentSettings?: boolean; onHelp?: () => void } = {}) {
  // Fixed for this editor's lifetime: work still in flight after leaving must reach the run it started in.
  const [apiBase] = useState(routeApiBase);
  const [targets, setTargets] = useState<Target[]>([]);
  const targetsRef = useRef(targets); targetsRef.current = targets;
  // The first read of this run: the list of its articles and the first article. Until it settles the page says it is loading;
  // a read that fails says why and offers to read again, never an empty page.
  const [boot, setBoot] = useState<'loading' | 'ready' | LoadFailure>('loading');
  const [bootAttempt, setBootAttempt] = useState(0);
  // Finish asks first (what the finish will do and what is still open); a finish that failed says why.
  const [finishAsk, setFinishAsk] = useState(false);
  const [finishError, setFinishError] = useState('');
  // The conflict notice: the local text copied out of reach of the conflict, and a fork the server refused.
  const [conflictCopy, setConflictCopy] = useState<'' | 'copied' | 'failed'>('');
  const [forkError, setForkError] = useState('');
  const [forkBusy, setForkBusy] = useState(false);
  // Each conflict, and each load that settles one, is a new generation: an answer that comes back after it belongs to the old one.
  const conflictGen = useRef(0);
  const forkInFlight = useRef(false);
  const resetConflict = () => { conflictGen.current += 1; forkInFlight.current = false; setConflictCopy(''); setForkError(''); setForkBusy(false); };
  // ⌘S with nothing left to save: the status word confirms it once.
  const [savePulse, setSavePulse] = useState(0);
  const menuTriggerRef = useRef<HTMLButtonElement | null>(null);
  // The git side of a finish in a GitHub range: the article is confirmed either way, and this says whether it was committed.
  const [gitResult, setGitResult] = useState<{ committed: boolean; sha?: string | null; reason?: string; message?: string } | null>(null);
  // A GitHub range only: the commit message being typed (null elsewhere), and what the finish screen can send.
  const [commitNote, setCommitNote] = useState<string | null>(null);
  const [pushable, setPushable] = useState<PushState | null>(null);
  const [pushed, setPushed] = useState(false);
  // The server says when a finished text can be opened for editing again: a plain folder's latest version.
  const [reopenable, setReopenable] = useState(false);
  const [reopening, setReopening] = useState<'idle' | 'busy' | 'failed'>('idle');
  const reopeningRef = useRef(false);
  // Closing out an article with remaining unused targets on the completion screen (CMS mode).
  const [closingOut, setClosingOut] = useState<'idle' | 'busy' | 'failed'>('idle');
  const [closeoutError, setCloseoutError] = useState('');
  const closingOutRef = useRef(false);
  const [plainDraft, setPlainDraft] = useState<{ slug: string; origin: string; filename: string; folder: string } | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);
  const [draftActionBusy, setDraftActionBusy] = useState(false);
  const [draftActionError, setDraftActionError] = useState('');
  // The article's file changed outside Bragi (plain workspaces): the band, the 3-way panel, and what the last finish
  // reported about writing the file back.
  const [outsideConflict, setOutsideConflict] = useState<ConflictView | null>(null);
  const [conflictPanel, setConflictPanel] = useState(false);
  const [conflictBusy, setConflictBusy] = useState(false);
  const [conflictNotice, setConflictNotice] = useState('');
  const [conflictResolved, setConflictResolved] = useState(false);
  // Request review: what the last request came to, said quietly under the header. Cleared when another article opens.
  const [reviewRequest, setReviewRequest] = useState<{ state: 'sending' | 'sent' | 'noEndpoint' | 'error'; text: string } | null>(null);
  // The load generation whose request is on its way: another article opened meanwhile can ask at once.
  const reviewRequestBusy = useRef<number | null>(null);
  // Each conflict check is numbered: an answer to an older one (two focus events close together) never overwrites a newer one.
  const conflictCheckSeq = useRef(0);
  const [writeBackIssue, setWriteBackIssue] = useState<{ written: boolean; reason?: string; backupWarning?: boolean } | null>(null);
  const [writeBackWritten, setWriteBackWritten] = useState(false);
  const [ruleProposalCount, setRuleProposalCount] = useState<number | null>(null);
  // Store proposals (agent propose_patch) the writer took or left since the last save: sent once with the next save.
  const storeDecisions = useRef(new Map<string, StoreDecision>());
  const [storeDecisionFailed, setStoreDecisionFailed] = useState(false);
  const draftActionBusyRef = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [target, setTarget] = useState<Target>();
  const [source, setSource] = useState('');
  const [draft, setDraft] = useState<State>({ markdown: '', notes: [] });
  const [model, dispatch] = useReducer(reducer, { save: 'clean', finish: 'idle' });
  const finishedPassageCount = useMemo(() => (model.finish === 'finished' ? summarizeEdits(source, draft.markdown).total : 0), [model.finish, source, draft.markdown]);
  const shellRef = useRef<HTMLElement | null>(null);
  const frontmatterFlush = useRef<(() => Promise<boolean>) | null>(null);
  const frontRef = useRef('');
  const sourceFrontRef = useRef<string | null>(null);
  const frontRevRef = useRef('');
  const frontSyncedRef = useRef(false);
  const pendingFrontRef = useRef<string | null>(null);
  const [frontChanged, setFrontChanged] = useState(false);
  const [frontPending, setFrontPending] = useState(false);
  const updateFrontChanged = useCallback(() => {
    setFrontChanged(sourceFrontRef.current !== null && (pendingFrontRef.current ?? frontRef.current) !== sourceFrontRef.current);
  }, []);
  const [frontRefresh, setFrontRefresh] = useState(0);
  const [restoring, setRestoring] = useState(false);
  const [sourceSession, setSourceSession] = useState<SourceSession | null>(null);
  const sourceSessionRef = useRef<SourceSession | null>(null);
  sourceSessionRef.current = sourceSession;
  const sourceOpeningRef = useRef(false);
  const sourceOpenGenRef = useRef(0);
  const sourceComposing = useRef(false);
  const [sourceSchemaError, setSourceSchemaError] = useState(false);
  const hadDirtyBeforeSourceRef = useRef(false);
  const targetIdRef = useRef<string | undefined>(undefined);
  const [imageStatus, setImageStatus] = useState('');
  const draftGenRef = useRef(0);
  const shownGenRef = useRef(0); // draftGenRef of the article on screen; a load that fails does not move it
  // The load on screen, as state so that a new one remounts what belongs to the last.
  const [draftGen, setDraftGen] = useState(0);
  const uploadsRef = useRef(0);
  const imageErrorRef = useRef(false);
  const addImages = (e: Editor, files: File[], pos: number) => {
    const id = targetIdRef.current, generation = draftGenRef.current;
    if (!id) return;
    // Several batches can run at once; the notice clears only when the last one finishes, and errors stay up.
    uploadsRef.current += 1;
    // An error stays until the writer closes it or leaves the draft; progress and success from other batches don't replace it.
    const report = (message: string) => {
      if (draftGenRef.current !== generation || imageErrorRef.current) return;
      if (message && !message.startsWith(t('image.adding'))) { imageErrorRef.current = true; setImageStatus(message); return; }
      if (message || uploadsRef.current <= 1) setImageStatus(message);
    };
    void uploadAndInsert(e as never, files, pos, file => uploadImage(apiBase, id, file), report, () => draftGenRef.current === generation && !e.isDestroyed)
      .finally(() => { if (draftGenRef.current === generation) uploadsRef.current = Math.max(0, uploadsRef.current - 1); });
  };
  const [noteTops, setNoteTops] = useState<Record<string, number>>({});
  const [reviewAnchors, setReviewAnchors] = useState<ReviewAnchor[]>([]);
  const reviewFindingFocus = useRef<(id: string) => void>(() => {});
  const [suggestions, setSuggestions] = useState<ReturnType<typeof suggestionsFor>>([]);
  const [reviewApplyBusy, setReviewApplyBusy] = useState(false);
  const reviewApplyBusyRef = useRef(false);
  const reviewAnchorsRef = useRef(reviewAnchors);
  reviewAnchorsRef.current = reviewAnchors;
  const publishReviewAnchors = useCallback((anchors: ReviewAnchor[]) => setReviewAnchors(anchors), []);
  const setReviewFindingFocus = useCallback((focus: (id: string) => void) => { reviewFindingFocus.current = focus; }, []);
  const focusReviewAnchor = useCallback((id: string) => { const anchor = reviewAnchorsRef.current.find(item => item.findingId === id); if (!anchor) return; document.querySelector<HTMLElement>(`.review-anchor-widget[aria-label="${t('review.finding', { n: anchor.number })}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }, []);
  // What the review panel says about the selected section (where its cards go, whether it is waiting, how many are open).
  const [reviewView, setReviewView] = useState<ReviewView | null>(null);
  const publishReviewView = useCallback((view: ReviewView | null) => setReviewView(view), []);
  // The decisions in force for this article, and what the section in front did with them (waiting, cited by a proposal, or neither).
  const activeBrief = useActiveJudgments(apiBase, target?.id ?? '');
  const activeJudgments = activeBrief.decisions;
  const [railState, setRailState] = useState<RailState>(NO_RAIL_STATE);
  // The circled numbers under the pointer or focus, in the rail or on a card: the matching card and rail rows light up together.
  const [linked, setLinked] = useState<number[]>([]);
  const linkNumbers = useCallback((numbers: number[] | null) => setLinked(current => { const next = numbers ?? []; return current.join() === next.join() ? current : next; }), []);
  const settleTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(settleTimer.current), []);
  const publishRailState = useCallback((next: RailState) => setRailState(current => (JSON.stringify(current) === JSON.stringify(next) ? current : next)), []);
  useEffect(() => { setRailState(NO_RAIL_STATE); }, [target?.id]);
  // From 1200px the cards stand in the right margin beside their paragraph; narrower, the same cards open under it.
  const [wideReview, setWideReview] = useState(() => window.matchMedia('(min-width: 1200px)').matches);
  useEffect(() => { const query = window.matchMedia('(min-width: 1200px)'); const change = () => setWideReview(query.matches); query.addEventListener('change', change); return () => query.removeEventListener('change', change); }, []);
  // When the right inspector is open, margin review cards need 1560px so they stay aligned with review-cards.css.
  const [extraWideReview, setExtraWideReview] = useState(() => window.matchMedia('(min-width: 1560px)').matches);
  useEffect(() => { const query = window.matchMedia('(min-width: 1560px)'); const change = () => setExtraWideReview(query.matches); query.addEventListener('change', change); return () => query.removeEventListener('change', change); }, []);
  const [plusTops, setPlusTops] = useState<{ index: number; top: number }[]>([]);
  const [activeBlock, setActiveBlock] = useState(-1);
  const [inlineRange, setInlineRange] = useState<InlineRange>();
  const [inlineMulti, setInlineMulti] = useState<InlineMulti>();
  const [inlineResult, setInlineResult] = useState<InlineResult>();
  // The writer's edit of a multi-paragraph answer, one Markdown text per span. It belongs to one answer: a new one starts unedited.
  const [inlineEdit, setInlineEdit] = useState<{ result: InlineResult; texts: string[] } | null>(null);
  const inlineEdits = inlineEdit && inlineEdit.result === inlineResult ? inlineEdit.texts : null;
  const [inlineImage, setInlineImage] = useState<InlineImage>();
  const [imageResult, setImageResult] = useState<ImageResult>();
  const [briefCopy, setBriefCopy] = useState<'' | 'copied' | 'failed'>('');
  const [, setResizeTick] = useState(0);
  const inlineComposing = useRef(false);
  const [inlineRequestText, setInlineRequestText] = useState('');
  const [inlineError, setInlineError] = useState('');
  const [agentNotice, setAgentNotice] = useState<'inline' | 'ask' | null>(null);
  const [inlineBusy, setInlineBusy] = useState(false);
  const [inlineStreamPreview, setInlineStreamPreview] = useState('');
  const inlineBusyRef = useRef(false);
  const inlineAbort = useRef<AbortController | undefined>(undefined);
  // The ⌘K request the agent is working on, so a cancel stops it on the server as well.
  const inlinePending = useRef<{ id: string; target: string } | null>(null);
  const editUrl = (id: string, target: string) => `${apiBase}/api/edits/${id}?target=${encodeURIComponent(target)}`;
  const editStreamUrl = (id: string, target: string) => `${apiBase}/api/edits/${id}/stream?target=${encodeURIComponent(target)}`;
  const lookaheadRef = useRef(createLookaheadController());
  useEffect(() => () => lookaheadRef.current.dispose(), []);
  const stopInlineRun = () => {
    inlineGeneration.current++;
    inlineAbort.current?.abort();
    const pending = inlinePending.current;
    inlinePending.current = null;
    if (pending) cancelAgentRun(editUrl(pending.id, pending.target));
  };
  const inlineGeneration = useRef(0);
  const asker = useAsk(apiBase);
  const askRef = useRef(asker); askRef.current = asker;
  const [editsEnabled, setEditsEnabled] = useState<boolean | null>(null);
  const editsEnabledRef = useRef<boolean | null>(editsEnabled); editsEnabledRef.current = editsEnabled;
  const [askEnabledState, setAskEnabledState] = useState<boolean | null>(null);
  const askEnabled = askEnabledState === true;
  const askEnabledRef = useRef<boolean | null>(askEnabledState); askEnabledRef.current = askEnabledState;
  const [reviewEnabled, setReviewEnabled] = useState<boolean | null>(null);
  // A section question looks the section up before its card opens; anything the writer does meanwhile cancels that.
  const askOpening = useRef<{ generation: number; abort?: AbortController }>({ generation: 0 });
  const cancelAskOpening = () => { askOpening.current.generation++; askOpening.current.abort?.abort(); askOpening.current.abort = undefined; };
  useEffect(() => () => cancelAskOpening(), []);
  // Where an article-wide card stands (shell coordinates): under the masthead as the page was when it opened.
  const [inspectorOpen, toggleInspector, setInspectorOpen] = useInspectorOpen();
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const closeInspector = useCallback(() => {
    setInspectorOpen(false);
    requestAnimationFrame(() => inspectorToggleRef.current?.focus());
  }, [setInspectorOpen]);
  const [askTop, setAskTop] = useState(0);
  const [askSheet, setAskSheet] = useState(() => window.matchMedia('(max-width: 760px)').matches);
  useEffect(() => { const query = window.matchMedia('(max-width: 760px)'); const change = () => setAskSheet(query.matches); query.addEventListener('change', change); return () => query.removeEventListener('change', change); }, []);
  // From 1200px the right margin is a fixed column (the review cards use it); the Ask card stands there instead of over the text.
  const [askWide, setAskWide] = useState(() => window.matchMedia('(min-width: 1200px)').matches);
  useEffect(() => { const query = window.matchMedia('(min-width: 1200px)'); const change = () => setAskWide(query.matches); query.addEventListener('change', change); return () => query.removeEventListener('change', change); }, []);
  const [focusedSuggestion, setFocusedSuggestion] = useState('');
  const [readonly, setReadonly] = useState(false);
  const [protectedCount, setProtectedCount] = useState(0);
  const [switcher, setSwitcher] = useState(false);
  const [sheet, setSheet] = useState<'none' | 'review' | 'suggestions' | 'search' | 'menu' | 'headings'>('none');
  const sheetRef = useRef(sheet); sheetRef.current = sheet;
  const [expanded, setExpanded] = useState(false);
  const [diffLegendOpen, setDiffLegendOpen] = useState(false);
  const diffLegendTriggerRef = useRef<HTMLButtonElement | null>(null);
  const diffLegendPopoverRef = useRef<HTMLParagraphElement | null>(null);
  const headingOriginRef = useRef<JumpOrigin | null>(null);
  // Whether the writer has put the caret anywhere since this text loaded. Until then the caret sits wherever loading left
  // it (the end), so the heading list treats the writer as being at the top of the article.
  const placedRef = useRef(false);
  const lastJumpOriginRef = useRef<JumpOrigin | null>(null);
  const [canReturnToOrigin, setCanReturnToOrigin] = useState(false);
  const searchFocusIndex = useRef(-1);
  const suggestionFocusIndex = useRef(-1);
  const [headerHidden, setHeaderHidden] = useState(false);
  const lastScrollY = useRef(0);
  useEffect(() => {
    lastScrollY.current = window.scrollY;
    const onScroll = () => { const next = window.scrollY; setHeaderHidden(next > 72 && next > lastScrollY.current); if (next <= 72) setHeaderHidden(false); lastScrollY.current = next; };
    const onPointerMove = (event: PointerEvent) => { if (event.clientY <= 24) setHeaderHidden(false); };
    window.addEventListener('scroll', onScroll, { passive: true }); window.addEventListener('pointermove', onPointerMove, { passive: true });
    return () => { window.removeEventListener('scroll', onScroll); window.removeEventListener('pointermove', onPointerMove); };
  }, []);
  const [searchText, setSearchText] = useState('');
  const searchErrorId = useId();
  const [replaceText, setReplaceText] = useState('');
  const [bulkOptions, setBulkOptions] = useState({ caseSensitive: false, wordBoundary: false, regex: false, excludeCode: true });
  const [selectedHits, setSelectedHits] = useState<boolean[]>([]);
  const selectedHitsIdentity = useRef('');
  const [bulkResult, setBulkResult] = useState('');
  const base = useRef('source');
  const state = useRef(draft); state.current = draft;
  const currentTarget = useRef(target); currentTarget.current = target;
  // The tab names the article, so several open articles can be told apart.
  useEffect(() => { document.title = target ? t('app.pageTitle', { name: target.title }) : 'Bragi'; }, [target?.title, getLang()]);
  const status = useRef(model); status.current = model;
  // For an edit that has already set `state.current` (Source mode, a restored backup): save() and finish() read `status`,
  // and can run before React has drawn it. Editor updates keep to dispatch: locking the editor reports one too, and the
  // save a review accept makes first must not see it.
  const markEdited = useCallback(() => { status.current = reducer(status.current, { type: 'edit' }); dispatch({ type: 'edit' }); }, []);
  const readonlyRef = useRef(readonly); readonlyRef.current = readonly;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const composing = useRef(false);
  const savedStyle = useRef(fileStyle(''));
  const bulkUndo = useRef<string | undefined>(undefined);
  const bulkUndoApplied = useRef<string | undefined>(undefined);
  const loading = useRef(false);
  const readonlyReviewApplied = useRef(false);
  const runId = useRef('run');
  // The place this article belongs to: its unsaved copy is filed under it, so another place's article at the same address never opens it.
  const workspace = useRef('');
  const storageKey = (id: string) => backupKey(workspace.current, runId.current, id);
  const readEditorMarkdown = () => withFileStyle(editor?.markdown ? serializeMarkdown(editor.markdown, proposalFreeDoc(editor.state).toJSON()) : '', savedStyle.current);
  // Typing marks the text unsaved at once; its Markdown is written out when the writer pauses, and before anything
  // reads it (a save, a shortcut, a click outside the text).
  const writeMarkdown = () => { writer.current.flush(); };
  const writeOut = () => {
    const markdown = readEditorMarkdown();
    if (bulkUndo.current !== undefined && markdown !== bulkUndoApplied.current) bulkUndo.current = undefined;
    if (markdown === state.current.markdown) return;
    state.current = { ...state.current, markdown }; setDraft(state.current);
  };
  const writeRef = useRef(writeOut); writeRef.current = writeOut;
  const writer = useRef<IdleWriter>(null as unknown as IdleWriter);
  writer.current ??= idleWriter({ run: () => writeRef.current(), pause: WRITE_PAUSE_MS, ready: () => !composing.current && !editorRef.current?.view.composing });
  // The text was replaced as a whole (another article, a backup, an applied review): nothing typed is left to write.
  const forgetUnwritten = () => writer.current.forget();
  const editor = useEditor({
    extensions: [...markdownExtensions({ codeBlock: LanguageCodeBlockExtension, footnote: FootnoteRefExtension, protectedBlock: ProtectedBlockExtension, image: ImageExtension.configure({ resolveSrc: (src: string) => imageUrlFor(src, { apiBase, targetId: targetIdRef.current }) }) }), imageDropExtension((e, files, pos) => addImages(e as never, files, pos)), ShieldedMarkdown, boldFix(() => proposalGate.canOpen()), changedMarker, reviewAnchorMarker, settledMarker, ProposalQuote, ProposalAdopted, suggestionExtension, askTargetExtension],
    content: '',
    onTransaction: ({ editor: e, transaction }) => {
      setSuggestions(suggestionsFor(e));
      if (transaction.docChanged) setProtectedCount(countProtected(e.state.doc));
      if (!loading.current && transaction.docChanged) {
        if (headingOriginRef.current) {
          headingOriginRef.current = {
            ...headingOriginRef.current,
            bookmark: headingOriginRef.current.bookmark.map(transaction.mapping),
            docChanged: true,
          };
        }
        if (lastJumpOriginRef.current) {
          lastJumpOriginRef.current = {
            ...lastJumpOriginRef.current,
            bookmark: lastJumpOriginRef.current.bookmark.map(transaction.mapping),
            docChanged: true,
          };
        }
      }
      if (!loading.current && transaction.getMeta(suggestionKey) !== undefined && !isViewOnly(transaction)) { dispatch({ type: 'edit' }); planSave(); }
    },
    // Opening a proposal, or closing it again untouched, leaves the file as it was: nothing to mark or save.
    onUpdate: ({ editor: e, transaction, appendedTransactions }) => { const changes = [transaction, ...appendedTransactions].filter(tr => tr.docChanged); if (loading.current || e.view.composing || changes.length > 0 && changes.every(isViewOnly)) return; composing.current = false; writer.current.touch(); markChanged(e, source); dispatch({ type: 'edit' }); planSave(); },
  });
  const editorRef = useRef(editor); editorRef.current = editor;
  const reviewWide = wideReview && (!inspectorOpen || extraWideReview);
  useEffect(() => { if (!editor) return; editor.view.dispatch(editor.state.tr.setMeta(reviewAnchorKey, reviewAnchorDecorations(editor.state.doc, reviewAnchors, reviewView, reviewWide, id => reviewFindingFocus.current(id))).setMeta('addToHistory', false)); }, [editor, reviewAnchors, reviewView, reviewWide, draft.markdown]);
  useEffect(() => { setReviewAnchors([]); setReviewView(null); }, [target?.id]);
  useEffect(() => () => stopInlineRun(), []);
  // The card follows the page width, and an image that finishes loading (it grows from 0px) pushes the card under it.
  useEffect(() => { if (!inlineRange && !inlineMulti && !inlineImage && !inlineError && !agentNotice) return; const bump = () => setResizeTick(n => n + 1); window.addEventListener('resize', bump); document.addEventListener('load', bump, true); return () => { window.removeEventListener('resize', bump); document.removeEventListener('load', bump, true); }; }, [inlineRange, inlineMulti, inlineImage, inlineError, agentNotice]);
  const saveInFlight = useRef<Promise<boolean> | null>(null);
  const suggestionsForSave = useCallback((markdown: string) => {
    if (!editor) return [];
    const saved = serializeSuggestions(editor.state);
    if (!saved.length || !sourceSessionRef.current || markdown === sourceSessionRef.current.entryBody) return saved;
    let doc: ProseMirrorNode;
    try {
      doc = editor.schema.nodeFromJSON(editor.markdown!.parse(markdown));
      doc.check();
    } catch {
      return saved.map(({ current: _c, ...rest }) => ({ ...rest, status: 'invalid' as const }));
    }
    return saved.map(item => {
      if (item.status === 'invalid') return item;
      const words = item.status === 'adopted' && typeof item.current === 'string' ? item.current : typeof item.quote === 'string' ? item.quote : '';
      const occurrence = typeof item.occurrence === 'number' ? item.occurrence : undefined;
      const found = words ? (occurrence != null ? locateQuote(doc, words, occurrence) : locateQuote(doc, words)) : null;
      if (found) return item;
      const { current: _c, ...rest } = item;
      return { ...rest, status: 'invalid' as const };
    });
  }, [editor]);
  // Decided store proposals not on the page now; one an undo brought back waits (a redo sends it again).
  const pendingStoreDecisions = useCallback(() => pendingDecisionsFor(storeDecisions.current, editor ? suggestionsFor(editor).map(item => item.id) : []), [editor]);
  const save = useCallback(async () => {
    if (saveInFlight.current) return saveInFlight.current;
    const operation = (async () => {
      const t = currentTarget.current;
      if (readonlyRef.current && readonlyReviewApplied.current && status.current.save === 'dirty') { dispatch({ type: 'reset' }); return true; }
      if (!t || !editor || readonlyRef.current || !['dirty', 'failed', 'conflict'].includes(status.current.save)) return status.current.save === 'saved' || status.current.save === 'clean';
      if (composing.current || sourceComposing.current || editor.view.composing) return false;
      if (sourceSessionRef.current?.error) return false;
      writeMarkdown();
      const snapshot = structuredClone(state.current);
      // A margin note being retyped is empty for a moment; it stays on screen but is not written.
      const written = { ...snapshot, notes: snapshot.notes.filter(note => note.body.trim()) };
      const frontSnapshot = pendingFrontRef.current;
      const baseFrontRev = frontRevRef.current;
      const suggestionsSnapshot = suggestionsForSave(snapshot.markdown);
      const encodedSuggestions = JSON.stringify(suggestionsSnapshot);
      try { localStorage.setItem(storageKey(t.id), JSON.stringify({ state: written, ...(frontSnapshot !== null ? { front: frontSnapshot, ...(baseFrontRev ? { baseFrontRevision: baseFrontRev } : {}) } : {}), suggestions: suggestionsSnapshot, baseRevision: base.current, savedAt: new Date().toISOString() })); }
      catch { dispatch({ type: 'backupFailed' }); return false; }
      dispatch({ type: 'saving' });
      try {
        const decisionsSnapshot = pendingStoreDecisions();
        const payload = { state: written, suggestions: [...suggestionsSnapshot, ...decisionsSnapshot], baseRevision: base.current, ...(frontSnapshot !== null ? { front: frontSnapshot, ...(baseFrontRev ? { baseFrontRevision: baseFrontRev } : {}) } : {}) };
        const r = await fetch(`${apiBase}/api/drafts/${t.id}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
        if (r.status === 409) { if (status.current.save !== 'conflict') resetConflict(); dispatch({ type: 'conflict' }); return false; }
        if (!r.ok) throw new Error();
        const result = await r.json(); base.current = result.revision;
        // Only what the server settled is forgotten; a decision it could not record now (503) goes with the next save.
        // With nothing sent (an undo took the proposal back) there is nothing left to retry: the notice goes too.
        setStoreDecisionFailed(decisionsSnapshot.length > 0 && settleStoreDecisions(storeDecisions.current, decisionsSnapshot, result.proposals).failed.length > 0);
        if (frontSnapshot !== null) {
          frontRef.current = frontSnapshot;
          if (typeof result.frontRevision === 'string') frontRevRef.current = result.frontRevision;
          frontSyncedRef.current = true;
          if (pendingFrontRef.current === frontSnapshot) pendingFrontRef.current = null;
          updateFrontChanged();
          setFrontRefresh(n => n + 1);
        }
        if (sourceSessionRef.current) {
          const committedFront = frontSnapshot ?? sourceSessionRef.current.committedFront;
          const committedBody = snapshot.markdown;
          const committedDisplay = normalizeForTextarea(committedFront + committedBody);
          const nextSession = { ...sourceSessionRef.current, committedFront, heldFront: null, committedBody, committedDisplay };
          sourceSessionRef.current = nextSession;
          setSourceSession(nextSession);
          hadDirtyBeforeSourceRef.current = false;
          if (!nextSession.error && !sourceComposing.current) {
            const parsed = parseSource(nextSession.text, nextSession);
            if (parsed.ok) { pendingFrontRef.current = parsed.frontChanged ? parsed.front : null; updateFrontChanged(); }
          }
        }
        const session = sourceSessionRef.current;
        const unreadSource = Boolean(session && (session.error || sourceComposing.current && session.text !== session.committedDisplay));
        writeMarkdown();
        const latestSuggestions = JSON.stringify(suggestionsForSave(state.current.markdown));
        if (JSON.stringify(state.current) === JSON.stringify(snapshot) && latestSuggestions === encodedSuggestions && pendingFrontRef.current === null && !unreadSource) { localStorage.removeItem(storageKey(t.id)); dispatch({ type: 'reset' }); dispatch({ type: 'saved' }); return true; }
        dispatch({ type: 'edit' });
        planSave();
        return false;
      } catch { dispatch({ type: 'failed' }); return false; }
    })();
    saveInFlight.current = operation;
    try { return await operation; }
    finally { if (saveInFlight.current === operation) saveInFlight.current = null; }
  }, [apiBase, editor, suggestionsForSave, pendingStoreDecisions]);
  const saveNow = () => {
    // Mid-conversion, or with Source text that cannot be read, nothing can be saved: the pending save stays planned.
    if (composing.current || sourceComposing.current || editor?.view.composing || sourceSessionRef.current?.error) return;
    clearTimeout(timer.current);
    // During a conflict the same PUT would only meet the same 409: the conflict notice is the way out.
    if (['dirty', 'failed', 'backupFailed'].includes(status.current.save)) void save();
    else if (status.current.save === 'clean' || status.current.save === 'saved') setSavePulse(n => n + 1);
  };
  const planSave = useCallback(() => { clearTimeout(timer.current); timer.current = setTimeout(() => { if (!composing.current && !sourceComposing.current && !editor?.view.composing && !sourceSessionRef.current?.error) void save(); }, 800); }, [editor, save]);

  const load = useCallback(async (id: string, preserve = false) => {
    readonlyReviewApplied.current = false;
    draftGenRef.current += 1; uploadsRef.current = 0; imageErrorRef.current = false; setImageStatus(''); // in-flight image uploads belong to the draft being left
    const askedGen = draftGenRef.current;
    let r: Response, data;
    try { r = await fetch(`${apiBase}/api/drafts/${id}`); data = await r.json().catch(() => null); }
    catch (error) { return draftGenRef.current === askedGen ? loadFailure(error) : null; }
    if (!r.ok || !data?.target) return draftGenRef.current === askedGen ? { kind: 'server' as const, detail: `${r.status} ${typeof data?.error === 'string' ? data.error : ''}`.trim() } : null;
    if (draftGenRef.current !== askedGen) return null; // a later load was asked for meanwhile
    readonlyReviewApplied.current = false;
    resetConflict(); setFinishAsk(false); setFinishError('');
    const loadedWriteBack = data.finished ? data.writeBack : null;
    storeDecisions.current.clear(); setStoreDecisionFailed(false); setOutsideConflict(null); setConflictPanel(false); setConflictNotice(''); setConflictResolved(false); setWriteBackIssue(writeBackIssueOf(loadedWriteBack)); setWriteBackWritten(Boolean(loadedWriteBack?.written === true)); setRuleProposalCount(null);
    setReviewRequest(null);
    loading.current = true; setReviewApplyBusy(false); bulkUndo.current = undefined; bulkUndoApplied.current = undefined; selectedHitsIdentity.current = ''; setSelectedHits([]); setBulkResult(''); headingOriginRef.current = null; lastJumpOriginRef.current = null; setCanReturnToOrigin(false); setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setSwitcher(false); sourceOpenGenRef.current += 1; sourceSessionRef.current = null; setSourceSession(null); setSourceSchemaError(false); pendingFrontRef.current = null; sourceComposing.current = false; frontRef.current = ''; sourceFrontRef.current = null; frontRevRef.current = ''; frontSyncedRef.current = false; setFrontChanged(false); setFrontPending(false); inlineOpenGen.current += 1; setAgentNotice(null); setFrontRefresh(n => n + 1); base.current = data.revision; runId.current = r.headers.get('x-editor-run-id') ?? runId.current; workspace.current = r.headers.get('x-editor-workspace') ?? workspace.current;
    savedStyle.current = fileStyle(data.state.markdown);
    const loadedTarget = { ...data.target, finished: data.finished };
    targetIdRef.current = data.target.id; currentTarget.current = loadedTarget; draftGenRef.current += 1; const loadGen = draftGenRef.current; shownGenRef.current = loadGen; setDraftGen(loadGen); setImageStatus(''); setGitResult(null);
    setCommitNote(data.commitNote ? '' : null); setPushable(data.git ?? null); setPushed(false);
    setTarget(loadedTarget); setSource(data.sourceMarkdown); forgetUnwritten(); state.current = data.state; setDraft(data.state); dispatch({ type: 'reset' });
    if (data.finished) dispatch({ type: 'finished' });
    setReopenable(Boolean(data.reopenable)); setReopening('idle');
    setClosingOut('idle'); setCloseoutError('');
    setPlainDraft(data.plainDraft ?? null); setRenameOpen(false); setDraftActionError('');
    // The file is read once: the reading that tells whether it is editable is the document shown and the blocks marked.
    const read = editor?.markdown ? readSource(editor.markdown, editor.schema, data.sourceMarkdown) : null;
    if (read) Object.assign(sourceCache, { source: data.sourceMarkdown, blocks: read.blocks });
    const unsupported = !!read && !read.editable; setReadonly(unsupported); readonlyRef.current = unsupported;
    editor?.setEditable(!unsupported); editor?.commands.setContent(read?.doc && data.state.markdown === data.sourceMarkdown ? read.doc : data.state.markdown, { contentType: 'markdown' });
    if (editor) {
      resetHistory(editor);
      markChanged(editor, data.sourceMarkdown);
      setSuggestions(restoreSuggestions(editor, data.suggestions));
    }
    // Until the local backup is restored, an edit would be overwritten by it: nothing can be changed or opened as Source.
    readonlyRef.current = true; editor?.setEditable(false, false); setRestoring(true);
    const k = storageKey(id); const backupKey = preserve ? `${k}:conflict-${Date.now()}` : k;
    try {
      // A local backup is unsaved editing; a finished text takes none, so it stays where it is.
      const raw = data.finished ? null : takeBackup(localStorage, workspace.current, runId.current, id);
      if (raw) {
        const backup = JSON.parse(raw);
        const backupSuggestions = backup.suggestions ?? data.suggestions;
        if (typeof backup.front === 'string') {
          try {
            const fmRes = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(id)}/frontmatter`);
            if (shownGenRef.current !== loadGen) return;
            if (fmRes.ok) {
              const fm = await fmRes.json();
              if (shownGenRef.current !== loadGen) return;
              if (typeof fm.raw === 'string') {
                frontRef.current = fm.raw;
                frontRevRef.current = typeof fm.revision === 'string' ? fm.revision : '';
                frontSyncedRef.current = true;
              }
            }
          } catch { /* fall back to omitting baseFrontRevision if server frontmatter read failed */ }
        }
        if (shownGenRef.current !== loadGen) return;
        const backupFrontChanged = typeof backup.front === 'string' && (!frontSyncedRef.current || backup.front !== frontRef.current);
        if (JSON.stringify(backup.state) !== JSON.stringify(data.state) || JSON.stringify(backupSuggestions) !== JSON.stringify(data.suggestions) || backupFrontChanged) {
          if (preserve) localStorage.setItem(backupKey, raw);
          if (backupFrontChanged) {
            pendingFrontRef.current = backup.front;
            if (typeof backup.baseFrontRevision === 'string' && backup.baseFrontRevision) frontRevRef.current = backup.baseFrontRevision;
          }
          forgetUnwritten(); state.current = backup.state;
          setDraft(backup.state);
          base.current = backup.baseRevision;
          editor?.commands.setContent(backup.state.markdown, { contentType: 'markdown' });
          if (editor) {
            resetHistory(editor);
            markChanged(editor, data.sourceMarkdown);
            setSuggestions(restoreSuggestions(editor, backupSuggestions));
          }
          markEdited();
          if (!unsupported) setTimeout(() => void save(), 0);
        }
      }
    } catch { /* an unreadable backup is left where it is */ }
    finally {
      // A newer article on screen holds its own lock; a newer load that never arrived does not.
      if (shownGenRef.current === loadGen) {
        readonlyRef.current = unsupported; editor?.setEditable(!unsupported, false); loading.current = false; setRestoring(false);
      }
    }
    return null;
  }, [apiBase, editor, save]);
  useEffect(() => {
    let live = true;
    setBoot('loading');
    getJson<Target[]>(`${apiBase}/api/targets`, body => Array.isArray(body))
      .then(async items => { if (!live) return; setTargets(items); const initial = pickInitialTarget(items); const failed = initial ? await load(initial.id) : null; if (live) setBoot(failed ?? 'ready'); })
      .catch(error => { if (live) setBoot(failureOf(error)); });
    return () => { live = false; };
  }, [apiBase, load, bootAttempt]);
  useEffect(() => { if (!editor || new URLSearchParams(location.search).get('__test') !== '1') return; const testWindow = window as Window & { __bragiInjectSuggestion?: (quote: string, replacement: string, occurrence?: number) => boolean }; const inject = (quote: string, replacement: string, occurrence?: number) => { const range = locateQuote(editor.state.doc, quote, occurrence); if (!range) return false; addSuggestion(editor, { id: randomUUID(), origin: 'inline', request: 'test injection', base_revision: base.current, ...range, quote, replacement, rationale: '', author: 'test-agent', status: 'pending', created_at: new Date().toISOString() }); return true; }; testWindow.__bragiInjectSuggestion = inject; (window as Window & { __bragiProposals?: () => unknown }).__bragiProposals = () => ({ selection: { from: editor.state.selection.from, to: editor.state.selection.to }, items: suggestionsFor(editor).map(({ id, status, from, to, ...rest }) => ({ id, status, from, to, current: 'current' in rest ? rest.current : undefined, touched: 'touched' in rest ? rest.touched : undefined })), undo: editor.can().undo(), redo: editor.can().redo() }); (window as Window & { __bragiSetSelection?: (from: number, to?: number) => void }).__bragiSetSelection = (from, to = from) => { editor.view.focus(); editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, from, to))); }; (window as Window & { __bragiUndoDepth?: () => number }).__bragiUndoDepth = () => undoDepth(editor.state); }, [editor]);
  useEffect(() => {
    const viewport = window.visualViewport;
    const syncViewport = () => {
      const keyboardInset = viewport ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      document.documentElement.style.setProperty('--writer-keyboard-inset', `${keyboardInset}px`);
    };
    syncViewport();
    viewport?.addEventListener('resize', syncViewport);
    viewport?.addEventListener('scroll', syncViewport);
    window.addEventListener('resize', syncViewport);
    return () => {
      viewport?.removeEventListener('resize', syncViewport);
      viewport?.removeEventListener('scroll', syncViewport);
      window.removeEventListener('resize', syncViewport);
      document.documentElement.style.removeProperty('--writer-keyboard-inset');
    };
  }, []);
  useEffect(() => { if (!editor) return; const dom = editor.view.dom; const start = () => { composing.current = true; clearTimeout(timer.current); if (!readonlyRef.current) dispatch({ type: 'edit' }); }; const end = () => { composing.current = false; if (readonlyRef.current) return; const before = state.current.markdown; writer.current.touch(); writeMarkdown(); if (state.current.markdown !== before) dispatch({ type: 'edit' }); planSave(); }; dom.addEventListener('compositionstart', start); dom.addEventListener('compositionend', end); return () => { dom.removeEventListener('compositionstart', start); dom.removeEventListener('compositionend', end); }; }, [editor, planSave]);
  // Whatever the writer does besides typing in the text may read it: it is written out first. A shortcut, Tab, Enter
  // or Escape, a press anywhere outside the text (Save, Finish, a review, a proposal, a link away), or leaving the page.
  useEffect(() => {
    const write = () => writeMarkdown();
    const onKey = (e: KeyboardEvent) => { if (e.metaKey || e.ctrlKey || e.altKey || ['Tab', 'Enter', 'Escape'].includes(e.key)) write(); };
    const onPointer = (e: PointerEvent) => { if (!(e.target instanceof Node && editor?.view.dom.contains(e.target))) write(); };
    document.addEventListener('keydown', onKey, true); document.addEventListener('pointerdown', onPointer, true);
    window.addEventListener('beforeunload', write); window.addEventListener('pagehide', write);
    return () => { document.removeEventListener('keydown', onKey, true); document.removeEventListener('pointerdown', onPointer, true); window.removeEventListener('beforeunload', write); window.removeEventListener('pagehide', write); };
  }, [editor]);
  useEffect(() => { const fn = (e: BeforeUnloadEvent) => { if (['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(model.save)) { e.preventDefault(); e.returnValue = ''; } }; window.addEventListener('beforeunload', fn); return () => window.removeEventListener('beforeunload', fn); }, [model.save]);
  const toggleSourceRef = useRef<() => void>(() => {});
  useEffect(() => {
    const fn = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || sourceComposing.current || e.defaultPrevented || renameOpen) return;
      const target = e.target as HTMLElement | null;
      const inField = target?.matches('input, textarea, [contenteditable="true"]') && !target.closest('.ProseMirror');
      const inSource = Boolean(target?.closest('.source-textarea'));
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        // The browser would offer to save the page; here ⌘S writes the text now instead of after the pause.
        e.preventDefault();
        saveNow();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'm') {
        if (inField && !inSource) return;
        e.preventDefault();
        toggleSourceRef.current();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault();
        if (e.shiftKey) { if (!sourceSessionRef.current) openHeadings(); return; }
        if (targetsRef.current.length <= 1) return;
        headingOriginRef.current = null; cancelInlineRequest(); setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setSwitcher(true); return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        if (!sourceSessionRef.current && !readonlyRef.current && currentTarget.current && status.current.finish !== 'finished') {
          headingOriginRef.current = null; cancelInlineRequest(); setDiffLegendOpen(false);
          setSwitcher(false); setSheet('search'); setExpanded(true);
        }
        return;
      }
      if (e.key === 'Escape' && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
        if (inlineRange || inlineMulti || inlineImage || inlineError || agentNotice || inlineBusy) { if (e.isComposing || e.keyCode === 229) return; e.preventDefault(); cancelInlineRequest(); return; }
        // An Escape that ends an IME conversion never gets here: the guard at the top of this handler returns first.
        if (askRef.current.session || askOpening.current.abort) { e.preventDefault(); closeAsk(); return; }
        if (switcher) { e.preventDefault(); setSwitcher(false); return; }
        if (sheet === 'headings') { e.preventDefault(); cancelHeadings(); return; }
        if (sheet === 'search') { e.preventDefault(); setSheet('none'); setExpanded(false); return; }
        if (sheet !== 'none') { e.preventDefault(); const fromMenu = sheet === 'menu'; setSheet('none'); setExpanded(false); if (fromMenu) menuTriggerRef.current?.focus(); return; }
        if (diffLegendOpen) { e.preventDefault(); setDiffLegendOpen(false); return; }
      }
      if (inField) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault(); openInlineRequest(); return;
      }
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault(); void openAsk('auto'); return;
      }
      // ⌘Enter, or Tab in the text, accepts the proposal the caret is editing, else the one ⌘K just brought.
      const inText = Boolean(target?.closest('.ProseMirror'));
      const decided = (inText && editor ? adoptedAtSelection(editor.state)?.id : undefined) ?? (suggestions.some(item => item.id === focusedSuggestion && (item.status === 'pending' || item.status === 'adopted')) ? focusedSuggestion : '');
      if (!decided) return;
      if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' || e.key === 'Tab' && !e.shiftKey && inText) {
        e.preventDefault(); acceptSuggestionFromPanel(decided);
      }
    };
    window.addEventListener('keydown', fn);
    return () => window.removeEventListener('keydown', fn);
  }, [editor, inlineRange, inlineMulti, inlineImage, inlineError, agentNotice, inlineBusy, focusedSuggestion, suggestions, switcher, sheet, reviewApplyBusy, diffLegendOpen, renameOpen]);
  // Inside an opened proposal, ⌘Enter and Tab accept it before the editor's own keys (a line break, a list indent) see them.
  const acceptInText = useRef<(id: string) => void>(() => {});
  useEffect(() => {
    if (!editor) return;
    const fn = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229 || e.altKey || !((e.metaKey || e.ctrlKey) && e.key === 'Enter' || e.key === 'Tab' && !e.shiftKey && !e.metaKey && !e.ctrlKey)) return;
      if (!(e.target as Element | null)?.closest?.('.ProseMirror')) return;
      const opened = adoptedAtSelection(editor.state);
      if (!opened) return;
      e.preventDefault(); e.stopPropagation(); acceptInText.current(opened.id);
    };
    window.addEventListener('keydown', fn, true);
    return () => window.removeEventListener('keydown', fn, true);
  }, [editor]);
  useEffect(() => {
    if (!editor) return;
    const fn = (e: KeyboardEvent) => {
      const shortcut = e.key.toLowerCase();
      if (!e.isComposing && e.keyCode !== 229 && !e.defaultPrevented && (e.ctrlKey || e.metaKey) && !e.altKey && (shortcut === 'k' || (!e.shiftKey && shortcut === 'b'))) {
        const selection = window.getSelection();
        const root = editor.view.dom;
        if (selection?.anchorNode && selection.focusNode && root.contains(selection.anchorNode) && root.contains(selection.focusNode)) {
          const anchor = editor.view.posAtDOM(selection.anchorNode, selection.anchorOffset);
          const head = editor.view.posAtDOM(selection.focusNode, selection.focusOffset);
          // A selected image is a node selection; the DOM selection on or around it must not turn it back into text.
          const current = editor.state.selection;
          const onNode = current instanceof NodeSelection && [anchor, head].every(pos => pos >= current.from && pos <= current.to);
          if (!onNode && (anchor !== current.anchor || head !== current.head)) {
            editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, anchor, head)));
          }
        }
      }
      if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'z' || e.defaultPrevented || e.altKey) return;
      // A box in a card drawn inside the text (a review card is a widget) undoes its own typing, never the article.
      if ((e.target as HTMLElement | null)?.closest?.('textarea, input')) return;
      if (e.isComposing || e.keyCode === 229 || readonlyRef.current || !editor.isEditable) {
        e.stopImmediatePropagation();
        return;
      }
      e.preventDefault();
      if (e.shiftKey) editor.commands.redo(); else editor.commands.undo();
    };
    editor.view.dom.addEventListener('keydown', fn, true);
    return () => editor.view.dom.removeEventListener('keydown', fn, true);
  }, [editor]);

  const editsProbeRef = useRef<{ gen: number; abort?: AbortController; pending?: Promise<boolean | null> }>({ gen: 0 });
  const askProbeRef = useRef<{ gen: number; abort?: AbortController; pending?: Promise<boolean | null> }>({ gen: 0 });
  const inlineOpenGen = useRef(0);
  const probeEditsEnabled = useCallback((): Promise<boolean | null> => {
    editsProbeRef.current.abort?.abort();
    const gen = ++editsProbeRef.current.gen;
    const controller = new AbortController();
    editsProbeRef.current.abort = controller;
    const promise: Promise<boolean | null> = probeAgentEnabled(`${apiBase}/api/edits/enabled`, controller.signal).then(state => {
      if (!mounted.current) return null;
      if (editsProbeRef.current.gen !== gen) return editsProbeRef.current.pending ?? editsEnabledRef.current;
      editsProbeRef.current.abort = undefined;
      editsProbeRef.current.pending = undefined;
      setEditsEnabled(state);
      editsEnabledRef.current = state;
      return state;
    });
    editsProbeRef.current.pending = promise;
    return promise;
  }, [apiBase]);
  const probeAskEnabled = useCallback((): Promise<boolean | null> => {
    askProbeRef.current.abort?.abort();
    const gen = ++askProbeRef.current.gen;
    const controller = new AbortController();
    askProbeRef.current.abort = controller;
    const promise: Promise<boolean | null> = probeAgentEnabled(`${apiBase}/api/asks/enabled`, controller.signal).then(state => {
      if (!mounted.current) return null;
      if (askProbeRef.current.gen !== gen) return askProbeRef.current.pending ?? askEnabledRef.current;
      askProbeRef.current.abort = undefined;
      askProbeRef.current.pending = undefined;
      setAskEnabledState(state);
      askEnabledRef.current = state;
      return state;
    });
    askProbeRef.current.pending = promise;
    return promise;
  }, [apiBase]);

  const selectionSnapshotOf = (ed: Editor, sel: Selection = ed.state.selection) => ({
    doc: ed.state.doc,
    from: sel.from,
    to: sel.to,
    isNode: sel instanceof NodeSelection,
  });

  // Local, $0 server prewarm (judgmentBrief + reviewSections + articleWindow); never calls any LLM API.
  const warmLocalContext = (kind: 'edit' | 'ask', draftId: string, revision: string, focusText = '') => {
    if (!draftId || !revision) return;
    const focus = safeFocusSnippet(focusText, 80);
    const key = `${kind}:${draftId}:${revision}:${focus}`;
    const route = kind === 'ask'
      ? `${apiBase}/api/asks/prefetch?target=${encodeURIComponent(draftId)}&revision=${encodeURIComponent(revision)}${focus ? `&focus=${encodeURIComponent(focus)}` : ''}`
      : `${apiBase}/api/edits/prefetch?target=${encodeURIComponent(draftId)}&revision=${encodeURIComponent(revision)}`;
    lookaheadRef.current.warmNow(key, signal => fetch(route, { signal }).then(() => {}));
  };

  const openInlineRequestNow = (prefill = '') => {
    if (!editor || editor.isDestroyed || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing || inlineBusyRef.current || sourceSessionRef.current) return;
    setAgentNotice(null);
    const selected = lookaheadRef.current.getInlineTarget(selectionSnapshotOf(editor), () => requestTarget(editor.state, serializeSpan));
    setInlineResult(undefined); setImageResult(undefined); setBriefCopy(''); setInlineStreamPreview('');
    setInlineRange(selected.kind === 'text' ? selected : undefined);
    setInlineMulti(selected.kind === 'multi' ? selected : undefined);
    setInlineImage(selected.kind === 'image' ? selected : undefined);
    setInlineError(selected.kind === 'error' ? selected.message : '');
    // A highlight from an earlier ⌘K must not outlive it, or the notice would anchor under the old selection.
    if (selected.kind === 'error') clearInlineTarget();
    else {
      editor.view.dispatch(editor.state.tr.setMeta(inlineTargetKey, { spans: selected.kind === 'multi' ? selected.spans.map(({ from, to }) => ({ from, to })) : selected.kind === 'image' ? [{ from: selected.pos, to: selected.pos + 1 }] : [{ from: selected.from, to: selected.to }] }));
      if (currentTarget.current && base.current) warmLocalContext('edit', currentTarget.current.id, base.current);
    }
    setInlineRequestText(typeof prefill === 'string' ? prefill : '');
  };
  const openInlineRequest = (prefill = '') => {
    cancelAskOpening();
    if (!editor || readonlyRef.current || reviewApplyBusy || composing.current || editor.view.composing || inlineBusyRef.current) return;
    closeAsk(false);
    const myOpenGen = ++inlineOpenGen.current;
    const waitProbe = editsEnabledRef.current === false ? probeEditsEnabled() : editsEnabledRef.current === null ? editsProbeRef.current.pending : undefined;
    if (waitProbe) {
      const openedTarget = currentTarget.current?.id;
      void waitProbe.then(next => {
        if (!mounted.current || inlineOpenGen.current !== myOpenGen || currentTarget.current?.id !== openedTarget || !editor || editor.isDestroyed || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing || inlineBusyRef.current || sourceSessionRef.current) return;
        if (next === false) {
          setInlineResult(undefined); setImageResult(undefined); setBriefCopy('');
          setInlineRange(undefined); setInlineMulti(undefined); setInlineImage(undefined);
          setInlineError(''); setInlineRequestText(''); setAgentNotice('inline');
          clearInlineTarget();
          return;
        }
        openInlineRequestNow(prefill);
      });
      return;
    }
    openInlineRequestNow(prefill);
  };
  const clearInlineTarget = () => { if (editor && !editor.isDestroyed && inlineTargetSpans(editor.state)) editor.view.dispatch(editor.state.tr.setMeta(inlineTargetKey, { clear: true })); };
  // The text under a request was edited: nothing about it may be sent or applied again, so only the notice stays.
  const dropStaleInline = () => { setInlineMulti(undefined); setInlineRange(undefined); setInlineImage(undefined); setInlineResult(undefined); setImageResult(undefined); setInlineRequestText(''); clearInlineTarget(); };
  // The image a request is about, at its mapped position, only while it is still exactly the image that was asked about.
  const liveImagePos = (requested: InlineImage) => { const span = editor ? inlineTargetSpans(editor.state)?.[0] : undefined; return editor && span && span.to === span.from + 1 && liveImageAt(editor.state.doc, span.from, requested.image) ? span.from : null; };
  function serializeSpan(content: JSONContent[]) { return serializeMarkdown(editor!.markdown!, { type: 'doc', content: [{ type: 'paragraph', content: stripProposalMarks(content) }] }).trim(); }
  const liveSpans = () => { const mapped = editor ? inlineTargetSpans(editor.state) : null; return inlineMulti && mapped && mapped.length === inlineMulti.spans.length ? inlineMulti.spans.map((span, index) => ({ ...span, from: mapped[index].from, to: mapped[index].to })) : null; };
  const cancelInlineRequest = () => {
    inlineOpenGen.current += 1;
    const refocusEditor = Boolean(agentNotice && document.activeElement?.closest('.inline-request'));
    stopInlineRun();
    inlineAbort.current = undefined;
    inlineBusyRef.current = false;
    setInlineBusy(false);
    setInlineStreamPreview('');
    setInlineRange(undefined);
    setInlineMulti(undefined);
    setInlineImage(undefined);
    setInlineResult(undefined);
    setImageResult(undefined);
    setBriefCopy('');
    setInlineError('');
    setAgentNotice(null);
    setInlineRequestText('');
    clearInlineTarget();
    if (refocusEditor && editor && !editor.isDestroyed && editor.isEditable) editor.view.focus();
  };
  // ---- Ask ----------------------------------------------------------------------------------------------------
  const clearAskTarget = () => { if (editor && !editor.isDestroyed && askTargetMark(editor.state)) editor.view.dispatch(editor.state.tr.setMeta(askTargetKey, { clear: true }).setMeta('addToHistory', false)); };
  // Focus goes back to the text only from the card itself (or from nowhere), never out of a control the writer chose.
  // At once, not a frame later: a delayed focus would land in a card opened right after this one closed.
  const closeAsk = (refocus = true) => {
    cancelAskOpening();
    if (!askRef.current.session) return;
    const card = document.querySelector('.ask-card'), active = document.activeElement;
    const fromCard = !active || active === document.body || Boolean(card?.contains(active));
    askRef.current.close(); clearAskTarget();
    if (refocus && fromCard && editor && !editor.isDestroyed && editor.isEditable && status.current.finish !== 'finished') editor.view.focus();
  };
  // A read-only text is selected on the page without the editor taking focus, so its selection is read from the page.
  const pageSelection = (): Selection | null => {
    if (!editor || editor.view.hasFocus()) return null;
    const selection = window.getSelection(), root = editor.view.dom;
    if (!selection || selection.isCollapsed || !selection.anchorNode || !selection.focusNode || !root.contains(selection.anchorNode) || !root.contains(selection.focusNode)) return null;
    try { const anchor = editor.view.posAtDOM(selection.anchorNode, selection.anchorOffset), head = editor.view.posAtDOM(selection.focusNode, selection.focusOffset); return anchor === head ? null : TextSelection.create(editor.state.doc, anchor, head); } catch { return null; }
  };
  // An image, or the text of each block the selection crosses (any block: a heading, a list, a table cell); null for none.
  const askPick = (selection: Selection): AskPick | null => {
    if (!editor) return null;
    const { doc } = editor.state;
    const image = imageRequestTarget({ doc, selection });
    if (image?.kind === 'image') return { target: { scope: { kind: 'image', image: image.image, occurrence: image.occurrence }, quote: '', heading: '' }, spans: [{ from: image.pos, to: image.pos + 1 }], anchor: image.pos + 1, image: image.image };
    if (selection.empty) return null;
    const spans: { from: number; to: number }[] = [], texts: string[] = [];
    let total = 0;
    doc.nodesBetween(selection.from, selection.to, (node, pos) => {
      if (!node.isTextblock) return spans.length < MAX_ASK_SPANS;
      const from = Math.max(selection.from, pos + 1), to = Math.min(selection.to, pos + 1 + node.content.size);
      const text = to > from ? doc.textBetween(from, to, '\n', ' ').trim().slice(0, MAX_ASK_SPAN) : '';
      if (text && spans.length < MAX_ASK_SPANS && total + text.length <= MAX_ASK_TEXT) { spans.push({ from, to }); texts.push(text); total += text.length; }
      return false;
    });
    if (!texts.length) return null;
    return { target: { scope: { kind: 'selection', spans: texts }, quote: texts.join(' / '), heading: '' }, spans, anchor: spans.at(-1)!.to, image: null };
  };
  const openAsk = async (mode: 'auto' | 'article' | { ordinal: number; heading: string; el: HTMLElement }) => {
    const draft = currentTarget.current;
    if (!editor || editor.isDestroyed || !draft || composing.current || editor.view.composing) return;
    const waitProbe = askEnabledRef.current === false ? probeAskEnabled() : askEnabledRef.current === null ? askProbeRef.current.pending : undefined;
    if (waitProbe) {
      cancelAskOpening();
      const mine = askOpening.current.generation;
      const next = await waitProbe;
      if (!mounted.current || askOpening.current.generation !== mine || currentTarget.current?.id !== draft.id || editor.isDestroyed || composing.current || editor.view.composing) return;
      if (next === false) {
        if ((status.current.finish as string) === 'finished' || sourceSessionRef.current) return;
        cancelInlineRequest();
        setAgentNotice('ask');
        return;
      }
    }
    cancelAskOpening();
    const mine = askOpening.current.generation;
    // The finished screen shows no text, so a selection left from before Finish is never what is asked about.
    const finished = status.current.finish === 'finished';
    let pick: AskPick | null = null;
    if (mode === 'auto') {
      const sel = pageSelection() ?? editor.state.selection;
      pick = finished ? null : lookaheadRef.current.getAskTarget(selectionSnapshotOf(editor, sel), () => askPick(sel));
    } else if (mode !== 'article') {
      const controller = new AbortController();
      askOpening.current.abort = controller;
      const listed = await fetch(`${apiBase}/api/reviews/sections?target=${encodeURIComponent(draft.id)}`, { signal: controller.signal }).then(r => (r.ok ? r.json() : null)).catch(() => null);
      if (askOpening.current.generation !== mine) return;
      askOpening.current.abort = undefined;
      if (currentTarget.current?.id !== draft.id || editor.isDestroyed || status.current.finish === 'finished') return;
      const section = askSection(listed?.sections ?? [], mode.ordinal, mode.heading);
      if (!section) return;
      let anchor = 0;
      try { anchor = editor.view.posAtDOM(mode.el, 0); } catch { /* the heading left the page: the card stands at the top */ }
      pick = { target: { scope: { kind: 'section', section_id: section.section_id }, quote: '', heading: plainHeading(section.heading) || mode.heading }, spans: [], anchor, image: null };
    }
    pick ??= { target: { scope: { kind: 'article' }, quote: '', heading: '' }, spans: [], anchor: 0, image: null };
    cancelInlineRequest();
    editor.view.dispatch(editor.state.tr.setMeta(askTargetKey, { spans: pick.spans, anchor: pick.anchor, image: pick.image }).setMeta('addToHistory', false));
    const shell = shellRef.current?.getBoundingClientRect(), header = document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0;
    setAskTop(shell ? Math.max(0, Math.max(header, 0) + 16 - shell.top) : 0);
    if (base.current) warmLocalContext('ask', draft.id, base.current, pick.target.quote);
    askRef.current.open(draft.id, pick.target);
  };
  // Turn into a request: ⌘K takes over, its target made afresh from the text the question was about, the question in its box, unsent.
  const askToRequest = () => {
    const session = askRef.current.session;
    if (!editor || editor.isDestroyed || !session || readonlyRef.current || status.current.finish === 'finished') return;
    const question = session.turns.at(-1)?.question ?? session.input;
    const mark = askTargetMark(editor.state);
    closeAsk(false);
    if (mark && !mark.gone && mark.spans.length) {
      const first = mark.spans[0], last = mark.spans.at(-1)!;
      const selection = mark.image && liveImageAt(editor.state.doc, first.from, mark.image) ? NodeSelection.create(editor.state.doc, first.from) : TextSelection.create(editor.state.doc, first.from, last.to);
      editor.view.dispatch(editor.state.tr.setSelection(selection).setMeta('addToHistory', false));
    }
    openInlineRequest(question);
  };
  useEffect(() => {
    const reprobe = () => { void probeEditsEnabled(); void probeAskEnabled(); };
    const onVis = () => { if (document.visibilityState === 'visible') reprobe(); };
    reprobe();
    window.addEventListener('focus', reprobe);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', reprobe);
      document.removeEventListener('visibilitychange', onVis);
      editsProbeRef.current.gen += 1; editsProbeRef.current.abort?.abort(); editsProbeRef.current.pending = undefined;
      askProbeRef.current.gen += 1; askProbeRef.current.abort?.abort(); askProbeRef.current.pending = undefined;
      inlineOpenGen.current += 1;
    };
  }, [probeEditsEnabled, probeAskEnabled]);
  // Another draft, or a fresh load of this one: the card and its answer belong to the text it was asked about.
  useEffect(() => { closeAsk(false); lookaheadRef.current.dispose(); }, [target?.id]);
  useEffect(() => { if (!asker.session) return; const bump = () => setResizeTick(n => n + 1); window.addEventListener('resize', bump); document.addEventListener('load', bump, true); return () => { window.removeEventListener('resize', bump); document.removeEventListener('load', bump, true); }; }, [asker.session !== null]);
  const openHeadings = () => {
    if (!editor || editor.isDestroyed || !currentTarget.current || status.current.finish === 'finished' || composing.current || editor.view.composing) return;
    if (sheetRef.current !== 'headings') {
      headingOriginRef.current = {
        scrollY: window.scrollY,
        bookmark: editor.state.selection.getBookmark(),
        docChanged: false,
      };
    }
    cancelInlineRequest();
    setSwitcher(false);
    setDiffLegendOpen(false);
    setSheet('headings');
    setExpanded(false);
  };
  const selectionTop = (selection: Selection): number | null => {
    if (!editor || editor.isDestroyed) return null;
    const pos = Math.min(Math.max(0, selection.from), editor.state.doc.content.size);
    if (selection instanceof NodeSelection) {
      const domNode = editor.view.nodeDOM(pos);
      if (domNode instanceof HTMLElement) return domNode.getBoundingClientRect().top;
    }
    try {
      return editor.view.coordsAtPos(pos).top;
    } catch {
      const at = editor.view.domAtPos(pos).node;
      const el = at instanceof HTMLElement ? at : at.parentElement;
      return el?.getBoundingClientRect().top ?? null;
    }
  };
  const scrollToSelection = (selection: Selection) => {
    const top = selectionTop(selection);
    if (top === null) return;
    const header = document.querySelector<HTMLElement>('.top');
    const headerOffset = header ? Math.max(header.getBoundingClientRect().bottom, header.offsetHeight) : 0;
    window.scrollTo({ top: Math.max(0, window.scrollY + top - headerOffset - 16), behavior: 'instant' });
  };
  const restoreJumpOrigin = (origin: JumpOrigin, ensureSelectionVisible = false) => {
    if (!editor || editor.isDestroyed) return;
    editor.view.dom.focus({ preventScroll: true });
    let selection: Selection;
    try {
      selection = origin.bookmark.resolve(editor.state.doc);
    } catch {
      selection = TextSelection.near(editor.state.doc.resolve(0));
    }
    editor.view.dispatch(editor.state.tr.setSelection(selection).setMeta('addToHistory', false));
    if (origin.docChanged) {
      scrollToSelection(selection);
      return;
    }
    window.scrollTo({ top: origin.scrollY, behavior: 'instant' });
    if (ensureSelectionVisible) {
      const header = document.querySelector<HTMLElement>('.top');
      const headerOffset = header ? Math.max(header.getBoundingClientRect().bottom, header.offsetHeight) : 0;
      const top = selectionTop(selection);
      if (top !== null && (top < headerOffset || top > window.innerHeight - 16)) {
        scrollToSelection(selection);
      }
    }
  };
  const cancelHeadings = () => {
    const origin = headingOriginRef.current;
    headingOriginRef.current = null;
    setSheet('none');
    setExpanded(false);
    if (origin) restoreJumpOrigin(origin, false);
  };
  const selectHeading = (item: HeadingItem) => {
    if (!editor || editor.isDestroyed) return;
    const origin = headingOriginRef.current;
    headingOriginRef.current = null;
    if (origin) {
      lastJumpOriginRef.current = origin;
      setCanReturnToOrigin(true);
    }
    setSheet('none');
    setExpanded(false);
    const max = editor.state.doc.content.size;
    const targetPos = Math.min(item.pos + 1, max);
    const sel = TextSelection.near(editor.state.doc.resolve(targetPos));
    editor.view.dom.focus({ preventScroll: true });
    editor.view.dispatch(editor.state.tr.setSelection(sel).setMeta('addToHistory', false));
    // The caret is placed now, so the next heading jump marks this heading rather than the article's start.
    placedRef.current = true;
    const domNode = editor.view.nodeDOM(item.pos);
    const headingEl = domNode instanceof HTMLElement
      ? domNode
      : (() => {
          const at = editor.view.domAtPos(targetPos).node;
          const el = at instanceof HTMLElement ? at : at.parentElement;
          return el?.closest<HTMLElement>('h1,h2,h3,h4,h5,h6') ?? el;
        })();
    if (headingEl) {
      const header = document.querySelector<HTMLElement>('.top');
      const headerOffset = header ? Math.max(header.getBoundingClientRect().bottom, header.offsetHeight) : 0;
      const desiredTop = Math.max(0, window.scrollY + headingEl.getBoundingClientRect().top - headerOffset - 16);
      window.scrollTo({ top: desiredTop, behavior: 'instant' });
    }
  };
  const returnToJumpOrigin = () => {
    const origin = lastJumpOriginRef.current;
    headingOriginRef.current = null;
    lastJumpOriginRef.current = null;
    setCanReturnToOrigin(false);
    setSheet('none');
    setExpanded(false);
    if (origin) restoreJumpOrigin(origin, true);
  };
  const sendInlineRequest = async () => {
    if (inlineImage) return sendImageRequest();
    if (inlineMulti) return sendMultiRequest();
    if (!editor || editor.isDestroyed || !target || !inlineRange || !inlineRequestText.trim() || inlineBusyRef.current || composing.current || editor.view.composing || reviewApplyBusyRef.current) return;
    inlineBusyRef.current = true;
    const generation = ++inlineGeneration.current;
    const controller = new AbortController();
    inlineAbort.current = controller;
    const requestTarget = target.id;
    const requestedRange = inlineRange;
    const requestText = inlineRequestText.trim();
    const revision = base.current;
    setInlineBusy(true);
    setInlineStreamPreview('');
    setInlineError('');
    try {
      const begun = await startAgentRun(`${apiBase}/api/edits`, { target: requestTarget, revision, quote: requestedRange.quote, occurrence: requestedRange.occurrence, context_before: requestedRange.context_before, context_after: requestedRange.context_after, request: requestText }, () => generation === inlineGeneration.current, id => editUrl(id, requestTarget));
      if (!begun) return;
      const { response: started, opened: session } = begun;
      if (started.status === 409) throw new Error(t('inline.textChanged'));
      if (!started.ok) throw new Error(agentErrorText(session, t('inline.sendFailed'), { hasSettings: Boolean(agentSettings) }));
      inlinePending.current = { id: session.id, target: requestTarget };
      const outcome = await awaitAgentRun({
        streamUrl: editStreamUrl(session.id, requestTarget),
        pollUrl: editUrl(session.id, requestTarget),
        streaming: session.streaming === true,
        signal: controller.signal,
        stillMine: () => generation === inlineGeneration.current,
        pollMs: 700,
        maxPolls: 60,
        onChunk: chunk => {
          if (generation === inlineGeneration.current && typeof chunk.preview === 'string' && chunk.preview) setInlineStreamPreview(chunk.preview);
        },
      });
      if (!outcome || generation !== inlineGeneration.current) return;
      if (outcome.timedOut) throw new Error(t('inline.timedOut'));
      if (!outcome.ok) throw new Error(agentErrorText(outcome.result, t('inline.resultFailed'), { hasSettings: Boolean(agentSettings) }));
      const result = outcome.result;
      if (result.status === 'failed' || result.status === 'invalid' || result.status === 'stale') throw new Error(agentErrorText(result, t('inline.failed'), { hasSettings: Boolean(agentSettings) }));
      if (result.status !== 'completed') throw new Error(t('inline.failed'));
      const ready = await waitWhileComposing(() => composing.current || editor.view.composing, controller.signal);
      if (!ready || generation !== inlineGeneration.current || editor.isDestroyed || currentTarget.current?.id !== requestTarget) return;
      if (readonlyRef.current || reviewApplyBusyRef.current) throw new Error(t('inline.cannotWhileEditing'));
      const range = locateInlineQuote(editor.state.doc, requestedRange.quote, requestedRange.occurrence, requestedRange.context_before, requestedRange.context_after);
      if (!range || editor.state.doc.textBetween(range.from, range.to, '') !== requestedRange.quote) throw new StaleInline(t('inline.sentenceEdited'));
      const kind = inlineAnswer([requestedRange.quote], [result.replacement]);
      if (kind !== 'rewrite') {
        setInlineResult({ kind, request: requestText, rationale: result.rationale, content: [], rows: kind === 'delete' ? [{ id: 0, segments: [{ type: 'del', text: requestedRange.quote }] }] : [] });
        return;
      }
      const id = randomUUID();
      addSuggestion(editor, { id, origin: 'inline', request: requestText, base_revision: base.current, ...range, quote: requestedRange.quote, replacement: result.replacement, rationale: result.rationale, author: 'Agent', status: 'pending', created_at: new Date().toISOString(), ...(session.judgments > 0 ? { judgments: session.judgments } : {}) });
      setFocusedSuggestion(id);
      setInlineRange(undefined);
      setInlineRequestText('');
      setInlineError('');
      editor.view.dispatch(collapseOver(editor.state.tr, range.from, range.to).setMeta(inlineTargetKey, { clear: true }));
      editor.commands.focus();
      return;
    } catch (error) {
      if (generation === inlineGeneration.current && error instanceof StaleInline) dropStaleInline();
      if (generation === inlineGeneration.current && !(error instanceof DOMException && error.name === 'AbortError')) setInlineError(error instanceof Error ? error.message : t('inline.failed'));
    } finally {
      if (generation === inlineGeneration.current) {
        inlineAbort.current = undefined;
        inlinePending.current = null;
        inlineBusyRef.current = false;
        setInlineBusy(false);
        setInlineStreamPreview('');
      }
    }
  };
  const sendMultiRequest = async () => {
    if (!editor || editor.isDestroyed || !target || !inlineMulti || !inlineRequestText.trim() || inlineBusyRef.current || composing.current || editor.view.composing || reviewApplyBusyRef.current) return;
    inlineBusyRef.current = true;
    const generation = ++inlineGeneration.current;
    const controller = new AbortController();
    inlineAbort.current = controller;
    const requestTarget = target.id;
    const requested = inlineMulti;
    const requestText = inlineRequestText.trim();
    const revision = base.current;
    setInlineBusy(true);
    setInlineStreamPreview('');
    setInlineError('');
    try {
      const begun = await startAgentRun(`${apiBase}/api/edits`, { target: requestTarget, revision, spans: requested.spans.map(span => span.markdown), request: requestText }, () => generation === inlineGeneration.current, id => editUrl(id, requestTarget));
      if (!begun) return;
      const { response: started, opened: session } = begun;
      if (started.status === 409) throw new Error(t('inline.textChanged'));
      if (!started.ok) throw new Error(agentErrorText(session, t('inline.sendFailed'), { hasSettings: Boolean(agentSettings) }));
      inlinePending.current = { id: session.id, target: requestTarget };
      const outcome = await awaitAgentRun({
        streamUrl: editStreamUrl(session.id, requestTarget),
        pollUrl: editUrl(session.id, requestTarget),
        streaming: session.streaming === true,
        signal: controller.signal,
        stillMine: () => generation === inlineGeneration.current,
        pollMs: 700,
        maxPolls: 60,
        onChunk: chunk => {
          if (generation === inlineGeneration.current && typeof chunk.preview === 'string' && chunk.preview) setInlineStreamPreview(chunk.preview);
        },
      });
      if (!outcome || generation !== inlineGeneration.current) return;
      if (outcome.timedOut) throw new Error(t('inline.timedOut'));
      if (!outcome.ok) throw new Error(agentErrorText(outcome.result, t('inline.resultFailed'), { hasSettings: Boolean(agentSettings) }));
      const result = outcome.result;
      if (result.status === 'failed' || result.status === 'invalid' || result.status === 'stale') throw new Error(agentErrorText(result, t('inline.failed'), { hasSettings: Boolean(agentSettings) }));
      if (result.status !== 'completed') throw new Error(t('inline.failed'));
      const ready = await waitWhileComposing(() => composing.current || editor.view.composing, controller.signal);
      if (!ready || generation !== inlineGeneration.current || editor.isDestroyed || currentTarget.current?.id !== requestTarget) return;
      if (readonlyRef.current || reviewApplyBusyRef.current) throw new Error(t('inline.cannotWhileEditing'));
      const texts: string[] = Array.isArray(result.spans) && result.spans.length === requested.spans.length ? result.spans.map((item: { replacement: string }) => item.replacement) : [];
      const replacements = texts.map(text => text === '' ? null : parseReplacementContent(editor.markdown!, editor.schema, text));
      if (!texts.length || replacements.some((content, index) => !content && texts[index] !== '')) throw new Error(t('inline.multiInvalid'));
      const live = liveSpans();
      if (!live || 'error' in buildMultiTransaction(editor.state, live, replacements, serializeSpan)) throw new StaleInline(t('inline.sentenceEdited'));
      const kind = inlineAnswer(requested.spans.map(span => span.markdown), texts);
      setInlineResult({ kind, request: requestText, rationale: result.rationale, content: replacements, texts, rows: kind === 'advice' ? [] : requested.spans.map((span, id) => ({ id, segments: compactSegments(charDiff(span.markdown, texts[id])) })) });
      return;
    } catch (error) {
      if (generation === inlineGeneration.current && error instanceof StaleInline) dropStaleInline();
      if (generation === inlineGeneration.current && !(error instanceof DOMException && error.name === 'AbortError')) setInlineError(error instanceof Error ? error.message : t('inline.failed'));
    } finally {
      if (generation === inlineGeneration.current) {
        inlineAbort.current = undefined;
        inlinePending.current = null;
        inlineBusyRef.current = false;
        setInlineBusy(false);
        setInlineStreamPreview('');
      }
    }
  };
  const sendImageRequest = async () => {
    if (!editor || editor.isDestroyed || !target || !inlineImage || !inlineRequestText.trim() || inlineBusyRef.current || composing.current || editor.view.composing || reviewApplyBusyRef.current) return;
    inlineBusyRef.current = true;
    const generation = ++inlineGeneration.current;
    const controller = new AbortController();
    inlineAbort.current = controller;
    const requestTarget = target.id;
    const requested = inlineImage;
    const requestText = inlineRequestText.trim();
    setInlineBusy(true);
    setInlineStreamPreview('');
    setInlineError('');
    try {
      if (liveImagePos(requested) === null) throw new StaleInline(t('inline.imageChanged'));
      // The server finds the image in the saved draft, so edits not yet saved are saved first.
      if (saveInFlight.current) await saveInFlight.current;
      if (['dirty', 'failed'].includes(status.current.save)) await save();
      if (generation !== inlineGeneration.current) return;
      const { image, occurrence, context_before, context_after } = requested;
      const begun = await startAgentRun(`${apiBase}/api/edits`, { target: requestTarget, revision: base.current, image, occurrence, context_before, context_after, request: requestText }, () => generation === inlineGeneration.current, id => editUrl(id, requestTarget));
      if (!begun) return;
      const { response: started, opened: session } = begun;
      if (started.status === 409) throw new Error(t('inline.textChanged'));
      if (!started.ok) throw new Error(agentErrorText(session, t('inline.sendFailed'), { hasSettings: Boolean(agentSettings) }));
      inlinePending.current = { id: session.id, target: requestTarget };
      const outcome = await awaitAgentRun({
        streamUrl: editStreamUrl(session.id, requestTarget),
        pollUrl: editUrl(session.id, requestTarget),
        streaming: session.streaming === true,
        signal: controller.signal,
        stillMine: () => generation === inlineGeneration.current,
        pollMs: 700,
        maxPolls: 60,
        onChunk: chunk => {
          if (generation === inlineGeneration.current && typeof chunk.preview === 'string' && chunk.preview) setInlineStreamPreview(chunk.preview);
        },
      });
      if (!outcome || generation !== inlineGeneration.current) return;
      if (outcome.timedOut) throw new Error(t('inline.timedOut'));
      if (!outcome.ok) throw new Error(agentErrorText(outcome.result, t('inline.resultFailed'), { hasSettings: Boolean(agentSettings) }));
      const result = outcome.result;
      if (result.status === 'failed' || result.status === 'invalid' || result.status === 'stale') throw new Error(agentErrorText(result, t('inline.failed'), { hasSettings: Boolean(agentSettings) }));
      if (result.status !== 'completed') throw new Error(t('inline.failed'));
      const ready = await waitWhileComposing(() => composing.current || editor.view.composing, controller.signal);
      if (!ready || generation !== inlineGeneration.current || editor.isDestroyed || currentTarget.current?.id !== requestTarget) return;
      if (readonlyRef.current || reviewApplyBusyRef.current) throw new Error(t('inline.cannotWhileEditing'));
      if ((result.action === 'update' || result.action === 'remove') && liveImagePos(requested) === null) throw new StaleInline(t('inline.imageChanged'));
      setImageResult({ action: result.action, alt: result.alt, title: result.title, brief: result.brief, rationale: result.rationale ?? '', imageAttached: result.imageAttached === true, request: requestText });
      return;
    } catch (error) {
      if (generation === inlineGeneration.current && error instanceof StaleInline) dropStaleInline();
      if (generation === inlineGeneration.current && !(error instanceof DOMException && error.name === 'AbortError')) setInlineError(error instanceof Error ? error.message : t('inline.failed'));
    } finally {
      if (generation === inlineGeneration.current) {
        inlineAbort.current = undefined;
        inlinePending.current = null;
        inlineBusyRef.current = false;
        setInlineBusy(false);
        setInlineStreamPreview('');
      }
    }
  };
  // An answer has landed on this text: a selection still lying over it would leave the formatting toolbar standing there.
  const collapseOver = (tr: Transaction, from: number, to: number) => {
    const { selection } = tr;
    return !selection.empty && selection.from < to && selection.to > from ? tr.setSelection(TextSelection.near(tr.doc.resolve(selection.to), -1)) : tr;
  };
  // One undo step: the change is kept out of the edits typed just before and after it.
  const acceptImageResult = () => {
    if (!editor || editor.isDestroyed || !inlineImage || !imageResult || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing) return;
    if (imageResult.action !== 'update' && imageResult.action !== 'remove') return;
    const pos = liveImagePos(inlineImage);
    const tr = pos === null ? { error: 'stale' as const } : buildImageTransaction(editor.state, pos, inlineImage.image, imageResult.action === 'update' ? { action: 'update', alt: imageResult.alt ?? inlineImage.image.alt, title: imageResult.title ?? null } : { action: 'remove' });
    if ('error' in tr) { dropStaleInline(); setInlineError(t('inline.imageChanged')); return; }
    editor.view.dispatch(collapseOver(closeHistory(tr), pos!, pos! + 1).setMeta(inlineTargetKey, { clear: true }));
    editor.view.dispatch(closeHistory(editor.state.tr));
    setInlineImage(undefined); setImageResult(undefined); setInlineError(''); setInlineRequestText('');
    editor.commands.focus();
  };
  const copyBrief = (brief: string) => { navigator.clipboard.writeText(brief).then(() => setBriefCopy('copied'), () => setBriefCopy('failed')); };
  // The quote a single-paragraph removal was asked for, at its mapped position, removed; stale if it no longer reads the same.
  const singleDeletion = () => {
    const span = editor && inlineRange ? inlineTargetSpans(editor.state)?.[0] : undefined;
    if (!editor || !inlineRange || !span || editor.state.doc.textBetween(span.from, span.to, '') !== inlineRange.quote) return { error: 'stale' as const };
    return deleteInlineRange(editor.state.tr, span.from, span.to);
  };
  const acceptInlineResult = () => {
    if (!editor || editor.isDestroyed || !inlineResult || readonlyRef.current || reviewApplyBusyRef.current || composing.current || editor.view.composing) return;
    // Edited rows are read like the agent's answer; one that is not a paragraph of inline Markdown stops here, before the text changes.
    const edited = inlineMulti && inlineEdits ? editedReplacements(editor.markdown!, editor.schema, inlineEdits) : null;
    if (edited && 'invalid' in edited) { setInlineError(t('inline.editInvalid', { n: edited.invalid[0] + 1 })); return; }
    const live = inlineMulti ? liveSpans() : null;
    const tr = !inlineMulti ? singleDeletion() : live ? buildMultiTransaction(editor.state, live, edited?.content ?? inlineResult.content, serializeSpan) : { error: 'stale' as const };
    if ('error' in tr) { dropStaleInline(); setInlineError(t('inline.sentenceEdited')); return; }
    if (live) collapseOver(tr, tr.mapping.map(live[0].from, -1), tr.mapping.map(live.at(-1)!.to, 1));
    tr.setMeta(inlineTargetKey, { clear: true });
    editor.view.dispatch(tr);
    setInlineMulti(undefined); setInlineRange(undefined); setInlineResult(undefined); setInlineError(''); setInlineRequestText('');
    editor.commands.focus();
  };
  // Not while ⌘K waits either: its answer is placed by the text it was asked about.
  const canDecide = () => Boolean(editor) && !editor!.isDestroyed && !readonlyRef.current && status.current.finish !== 'finished' && !reviewApplyBusyRef.current && !inlineBusyRef.current && !composing.current && !editor!.view.composing;
  proposalGate.canOpen = canDecide;
  const noteStoreDecision = (id: string, status: 'accepted' | 'rejected') => {
    const item = suggestionsFor(editor!).find(entry => entry.id === id);
    return item?.source === 'store_proposal' ? () => storeDecisions.current.set(id, { quote: item.quote, replacement: item.replacement, status }) : () => {};
  };
  const acceptSuggestionFromPanel = (id: string) => {
    if (!canDecide()) return;
    const note = noteStoreDecision(id, 'accepted');
    if (acceptSuggestion(editor!, id)) note();
    setFocusedSuggestion('');
  };
  acceptInText.current = acceptSuggestionFromPanel;
  const rejectSuggestionFromPanel = (id: string) => {
    if (!canDecide()) return;
    const note = noteStoreDecision(id, 'rejected');
    if (rejectSuggestion(editor!, id)) note();
    if (focusedSuggestion === id) setFocusedSuggestion('');
  };
  const resetSuggestionFromPanel = (id: string) => { if (canDecide() && resetSuggestion(editor!, id)) editor!.view.focus(); };
  const editSuggestionFromPanel = (id: string) => { if (proposalGate.canOpen() && openSuggestion(editor!, id)) editor!.view.focus(); };
  const setNotes = (notes: Note[]) => { readonlyReviewApplied.current = false; state.current = { ...state.current, notes }; setDraft(s => ({ ...s, notes })); dispatch({ type: 'edit' }); planSave(); };
  // Clearing a note to retype it keeps the box (and the caret); an empty note goes when focus leaves it.
  const updateNote = (id: string, body: string) => setNotes(state.current.notes.map(n => n.id === id ? { ...n, body } : n));
  const pruneNote = (id: string) => { if (state.current.notes.some(n => n.id === id && !n.body.trim())) setNotes(state.current.notes.filter(n => n.id !== id)); };
  const removeNote = (id: string) => setNotes(state.current.notes.filter(n => n.id !== id));
  const addNote = (index: number) => { readonlyReviewApplied.current = false; writeMarkdown(); const list = blocks(state.current.markdown); const note = { id: randomUUID(), anchor: { blockIndex: index, text: list[index] ?? '' }, body: '' }; setDraft(s => ({ ...s, notes: [...s.notes, note] })); dispatch({ type: 'edit' }); planSave(); setTimeout(() => document.querySelector<HTMLElement>(`[data-note="${note.id}"]`)?.focus(), 0); };
  // The save state is read from the last render, so a save just awaited needs one more turn to show there.
  const afterSave = async () => { if (saveInFlight.current) { await saveInFlight.current; await new Promise(resolve => setTimeout(resolve, 0)); } };
  const switchTo = async (id: string) => {
    sourceOpenGenRef.current += 1;
    cancelInlineRequest(); closeAsk(false);
    await afterSave();
    // Broken Source text cannot be saved: stay, with its error in sight.
    if (sourceSessionRef.current?.error) { setSwitcher(false); return; }
    if (!reviewApplyBusy && ['dirty', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !await save()) return;
    setSwitcher(false);
    if (await load(id)) setDraftActionError(t('editor.loadFailed'));
  };
  // Unsaved changes: ask in Bragi's own dialog, and carry on with the navigation only when the writer chooses to leave.
  const [leaveAsk, setLeaveAsk] = useState<(() => void) | null>(null);
  const canLeave = useCallback((proceed: () => void) => {
    if (!['dirty', 'saving', 'failed', 'conflict', 'backupFailed'].includes(status.current.save) && !sourceSessionRef.current?.error) return true;
    setLeaveAsk(() => proceed);
    return false;
  }, []);
  useEffect(() => { setConfirmLeave(canLeave); return () => setConfirmLeave(undefined); }, [canLeave]);
  const syncFront = useCallback((raw: string, revision: string, sourceRaw?: string) => {
    frontRef.current = raw;
    if (typeof sourceRaw === 'string') sourceFrontRef.current = sourceRaw;
    if (pendingFrontRef.current === null || !frontRevRef.current) frontRevRef.current = revision;
    frontSyncedRef.current = true;
    updateFrontChanged();
  }, [updateFrontChanged]);
  // Writes front matter still held here. Resolves to the server's front matter revision, or null while it cannot be written.
  const settleFront = useCallback(async (): Promise<string | null> => {
    for (let attempt = 0; attempt < 3 && pendingFrontRef.current !== null; attempt++) {
      if (await save()) break;
      // The next attempt reads the save state, which is current only after a render.
      await new Promise(resolve => setTimeout(resolve, 0));
      if (['failed', 'conflict', 'backupFailed'].includes(status.current.save)) break;
    }
    return pendingFrontRef.current === null ? frontRevRef.current : null;
  }, [save]);
  const openSource = async () => {
    const activeTarget = currentTarget.current;
    if (sourceOpeningRef.current || sourceSessionRef.current || !editor || editor.isDestroyed || !activeTarget || status.current.finish === 'finishing' || status.current.finish === 'finished' || composing.current || editor.view.composing || reviewApplyBusyRef.current || loading.current) return;
    sourceOpeningRef.current = true;
    const openGen = ++sourceOpenGenRef.current;
    const gen = draftGenRef.current;
    const stillValid = () => draftGenRef.current === gen && sourceOpenGenRef.current === openGen && currentTarget.current?.id === activeTarget.id && !reviewApplyBusyRef.current && status.current.finish !== 'finishing' && status.current.finish !== 'finished' && !editor.isDestroyed && !composing.current && !editor.view.composing;
    try {
      if (frontmatterFlush.current && !await frontmatterFlush.current()) return;
      if (!stillValid()) return;
      if (!frontSyncedRef.current) {
        try {
          const res = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(activeTarget.id)}/frontmatter`);
          if (!stillValid()) return;
          if (res.ok) {
            const fm = await res.json();
            if (!stillValid()) return;
            if (typeof fm.raw === 'string') syncFront(fm.raw, fm.revision ?? '', fm.sourceRaw);
          }
        } catch { /* still unread: refused below */ }
      }
      if (!stillValid()) return;
      // Unread front matter would show as none, and saving over that would carry no revision to catch the conflict.
      if (!frontSyncedRef.current) { setDraftActionError(t('source.err.front_unavailable')); return; }
      setDraftActionError('');
      cancelInlineRequest(); closeAsk(false); headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setSwitcher(false); setSourceSchemaError(false);
      hadDirtyBeforeSourceRef.current = ['dirty', 'failed', 'conflict', 'backupFailed'].includes(status.current.save);
      writeMarkdown();
      const session = createSourceSession(frontRef.current, state.current.markdown, pendingFrontRef.current);
      sourceSessionRef.current = session;
      setSourceSession(session);
    } finally {
      sourceOpeningRef.current = false;
    }
  };
  const settleSourceStatus = () => {
    clearTimeout(timer.current);
    if (hadDirtyBeforeSourceRef.current) planSave();
    else if (status.current.save === 'dirty' && !saveInFlight.current) dispatch({ type: 'reset' });
  };
  const applySourceChange = (nextText: string, isComposingNow = false) => {
    const current = sourceSessionRef.current;
    if (!current || readonlyRef.current) return;
    setSourceSchemaError(false);
    if (isComposingNow || sourceComposing.current) {
      const next = { ...current, text: nextText };
      sourceSessionRef.current = next;
      setSourceSession(next);
      clearTimeout(timer.current);
      if (nextText !== current.committedDisplay) markEdited();
      return;
    }
    const parsed = parseSource(nextText, current);
    if (!parsed.ok) {
      clearTimeout(timer.current);
      const next = { ...current, text: nextText, error: parsed.error };
      sourceSessionRef.current = next;
      setSourceSession(next);
      markEdited();
      return;
    }
    const next = { ...current, text: nextText, error: null };
    sourceSessionRef.current = next;
    setSourceSession(next);
    if (!parsed.changed) {
      pendingFrontRef.current = null;
      if (state.current.markdown !== current.committedBody) {
        state.current = { ...state.current, markdown: current.committedBody };
        setDraft(state.current);
      }
      settleSourceStatus();
      return;
    }
    state.current = { ...state.current, markdown: parsed.body };
    setDraft(state.current);
    pendingFrontRef.current = parsed.frontChanged ? parsed.front : null;
    updateFrontChanged();
    markEdited();
    planSave();
  };
  const revertSource = () => {
    const current = sourceSessionRef.current;
    if (!current || readonlyRef.current) return;
    setSourceSchemaError(false);
    pendingFrontRef.current = current.heldFront;
    updateFrontChanged();
    if (state.current.markdown !== current.committedBody) {
      state.current = { ...state.current, markdown: current.committedBody };
      setDraft(state.current);
    }
    const next = { ...current, text: current.committedDisplay, error: null };
    sourceSessionRef.current = next;
    setSourceSession(next);
    settleSourceStatus();
  };
  const exitSource = (): boolean => {
    const current = sourceSessionRef.current;
    if (!current) return true;
    if (sourceComposing.current) return false;
    if (readonlyRef.current || !editor || editor.isDestroyed) {
      sourceSessionRef.current = null; setSourceSession(null); setSourceSchemaError(false);
      return true;
    }
    const parsed = parseSource(current.text, current);
    if (!parsed.ok) {
      const next = { ...current, error: parsed.error };
      sourceSessionRef.current = next;
      setSourceSession(next);
      return false;
    }
    const nextBody = parsed.body;
    const bodyDiffersFromEditor = nextBody !== current.entryBody;
    if (bodyDiffersFromEditor) {
      try {
        const doc = editor.schema.nodeFromJSON(editor.markdown!.parse(nextBody));
        doc.check();
      } catch {
        setSourceSchemaError(true);
        return false;
      }
      const proposals = serializeSuggestions(editor.state);
      savedStyle.current = fileStyle(nextBody);
      editor.view.dispatch(closeHistory(editor.state.tr));
      editor.commands.setContent(nextBody, { contentType: 'markdown', emitUpdate: false });
      editor.view.dispatch(closeHistory(editor.state.tr));
      restoreSuggestions(editor, proposals, { keep: true });
      markChanged(editor, source);
      forgetUnwritten(); state.current = { ...state.current, markdown: nextBody };
      setDraft(state.current);
    }
    if (parsed.changed) {
      pendingFrontRef.current = parsed.frontChanged ? parsed.front : null;
      updateFrontChanged();
      markEdited();
      if (parsed.frontChanged) { clearTimeout(timer.current); void save(); }
      else planSave();
    }
    sourceSessionRef.current = null;
    setSourceSession(null);
    setSourceSchemaError(false);
    requestAnimationFrame(() => { if (!editor.isDestroyed && editor.isEditable) editor.view.focus(); });
    return true;
  };
  toggleSourceRef.current = () => {
    if (sourceSessionRef.current) exitSource();
    else void openSource();
  };
  const goBack = () => {
    const leave = () => { cancelInlineRequest(); closeAsk(false); if (onBack) onBack(); else location.assign('/'); };
    if (canLeave(leave)) leave();
  };
  const finish = async () => {
    if (inlineBusyRef.current || loading.current) return;
    if (sourceSessionRef.current && !exitSource()) return;
    cancelInlineRequest(); closeAsk(false);
    const id = target!.id;
    const gen = draftGenRef.current;
    await afterSave();
    if (['dirty', 'failed'].includes(status.current.save) && !await save()) return;
    if (await settleFront() === null) return;
    // An article-info edit still settling is written before the finish reads the draft; one that cannot be written stops it.
    if (frontmatterFlush.current && !await frontmatterFlush.current()) return;
    // Another article or a fresh reload of this one may have opened while the save was on its way.
    if (targetIdRef.current !== id || draftGenRef.current !== gen) return;
    // A file changed outside Bragi is settled in the 3-way panel first: finishing would not write it back.
    // It opens on its own, so a writer at the end of a long article sees why nothing was finished.
    if (plainDraft) { const outside = (await checkOutsideConflict()).conflict; if (outside && !outside.externalDeleted) { if (targetIdRef.current === id && draftGenRef.current === gen) setConflictPanel(true); return; } }
    if (targetIdRef.current !== id || draftGenRef.current !== gen) return;
    // The previous article's commit result is not this one's; and an answer is only read by the article it was asked for.
    setGitResult(null); setPushable(null); setPushed(false); setFinishError(''); dispatch({ type: 'finish' });
    try {
      const r = await fetch(`${apiBase}/api/drafts/${id}/finish`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: base.current, ...(commitNote?.trim() && { commitMessage: commitNote }) }) })
        .catch(() => { throw new Error(t('finish.reason.offline')); });
      if (!r.ok) { const body = await r.json().catch(() => null); throw new Error(t(r.status === 409 ? 'finish.reason.conflict' : 'finish.reason.server', { status: r.status, message: typeof body?.error === 'string' ? body.error : '' }).trim()); }
      const result = await r.json();
      setTargets(xs => xs.map(x => x.id === id ? { ...x, finished: true } : x));
      // Never silent: a file left as it was (or a backup that could not be kept) is said on the finish screen.
      const wb = result.writeBack;
      if (targetIdRef.current === id && draftGenRef.current === gen) {
        setWriteBackWritten(wb?.written === true);
        setWriteBackIssue(writeBackIssueOf(wb));
        if (wb?.written === false && wb.reason === 'changed') void checkOutsideConflict();
      }
      if (targetIdRef.current !== id || draftGenRef.current !== gen) return;
      runViewTransition(() => {
        // The transition draws a frame later; another article may have opened in between.
        if (targetIdRef.current !== id || draftGenRef.current !== gen) return;
        (state.current as State & { changedBlocks?: number }).changedBlocks = result.changedBlocks;
        const git = result.writeBack?.git; setPushable(git && 'canPush' in git ? git : null);
        setGitResult(git ?? null); setReopenable(Boolean(result.reopenable)); setReopening('idle'); setClosingOut('idle'); setCloseoutError(''); dispatch({ type: 'finished' }); }, 'forward');
    } catch (error) { if (targetIdRef.current === id && draftGenRef.current === gen) { setFinishError(error instanceof Error ? error.message : ''); dispatch({ type: 'finishFailed' }); } }
  };
  // Whether the article's file changed outside Bragi since this draft was taken from it (plain workspaces only).
  // `ok: false` is a question that went unanswered: the band and panel on screen stay as they are.
  const checkOutsideConflict = useCallback(async (): Promise<{ ok: boolean; conflict: ConflictView | null }> => {
    const id = targetIdRef.current, gen = draftGenRef.current, seq = ++conflictCheckSeq.current;
    if (!id) return { ok: false, conflict: null };
    const r = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(id)}/conflict`).catch(() => null);
    const data = r?.ok ? await r.json().catch(() => null) : null;
    if (!mounted.current || targetIdRef.current !== id || draftGenRef.current !== gen) return { ok: false, conflict: null };
    const read = readConflictResponse(r?.status ?? 0, data);
    if (!read.ok || seq !== conflictCheckSeq.current) return read;
    setOutsideConflict(read.conflict);
    // A new change from outside: the note that the last one was settled no longer holds.
    if (read.conflict) setConflictResolved(false);
    else setConflictPanel(false);
    return read;
  }, [apiBase]);
  // Asked when the article opens and whenever the window comes back to the front (the file is often edited elsewhere).
  const plainOrigin = plainDraft?.origin ?? null;
  useEffect(() => {
    if (!plainOrigin) return;
    if (status.current.finish !== 'finished') void checkOutsideConflict();
    const onFocus = () => { if (status.current.finish !== 'finished' && !conflictPanelRef.current) void checkOutsideConflict(); };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [plainOrigin, draftGen, checkOutsideConflict]);
  const conflictPanelRef = useRef(false); conflictPanelRef.current = conflictPanel;
  // Waits for the text on its way (a save in flight, or edits not sent yet) to land. False when it cannot.
  const settleSave = async () => {
    for (let round = 0; round < 3; round++) {
      if (!['dirty', 'failed', 'saving'].includes(status.current.save)) break;
      await save();
      // The save state is read from the last render: give the one the save asked for a turn to land.
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    return !['dirty', 'failed', 'saving', 'conflict', 'backupFailed'].includes(status.current.save);
  };
  // Saves what is still on its way, then asks for a review of that version. The answer belongs to the article it was asked for.
  const requestReview = async () => {
    const id = targetIdRef.current, gen = draftGenRef.current;
    const here = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    if (!id || reviewRequestBusy.current === gen) return;
    reviewRequestBusy.current = gen;
    setReviewRequest({ state: 'sending', text: t('review.request.sending') });
    try {
      const settled = await settleSave();
      if (!here()) return;
      if (!settled) { setReviewRequest({ state: 'error', text: t('save.failed') }); return; }
      const r = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(id)}/request-review`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ baseRevision: base.current }) }).catch(() => null);
      const data = r?.ok ? await r.json().catch(() => null) : null;
      if (!here()) return;
      if (r?.ok && data) setReviewRequest(data.activeEndpoints > 0 ? { state: 'sent', text: t('review.request.sent', { n: data.activeEndpoints }) } : { state: 'noEndpoint', text: t('review.request.noEndpoint') });
      else setReviewRequest({ state: 'error', text: r?.status === 409 ? t('review.request.stale') : r?.status === 503 ? t('review.request.noStore') : t('review.request.failed', { status: r?.status ?? 0 }) });
    } finally { if (reviewRequestBusy.current === gen) reviewRequestBusy.current = null; }
  };
  const openConflictPanel = async () => {
    const id = targetIdRef.current, gen = draftGenRef.current;
    const here = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    setConflictNotice('');
    // The panel shows the saved draft as "your version": what is still on its way is written first.
    if (!await settleSave() || !here()) return;
    const read = await checkOutsideConflict();
    if (!here()) return;
    if (read.conflict) setConflictPanel(true);
    else if (!read.ok) setDraftActionError(t('conflict.failed', { status: 0 }));
  };
  const resolveOutsideConflict = async (resolution: ConflictResolution, mergedMarkdown?: string) => {
    const id = targetIdRef.current, gen = draftGenRef.current;
    const here = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    if (!id || conflictBusy) return;
    setConflictBusy(true); setConflictNotice('');
    try {
      const settled = await settleSave();
      if (!here()) return;
      if (!settled) { setConflictNotice(t('save.failed')); return; }
      const body = resolveConflictBody(outsideConflict, resolution, base.current, mergedMarkdown);
      if (!body) { setConflictNotice(t('conflict.deleted')); return; }
      const r = await fetch(`${apiBase}/api/drafts/${encodeURIComponent(id)}/resolve-conflict`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }).catch(() => null);
      if (!here()) return;
      // Refused because the file (or the draft) moved on: show the latest differences and let the writer choose again.
      // If even that cannot be read, the panel stays open with what it had and says so.
      if (r?.status === 409) {
        const read = await checkOutsideConflict();
        if (!here()) return;
        if (read.conflict) setConflictNotice(t('conflict.retry'));
        else if (!read.ok) setConflictNotice(t('conflict.failed', { status: 409 }));
        return;
      }
      if (!r?.ok) { setConflictNotice(t('conflict.failed', { status: r?.status ?? 0 })); return; }
      setConflictPanel(false); setOutsideConflict(null);
      // load() moves the generation twice (its request and its showing): the resolved note belongs to that load only.
      const loadStart = draftGenRef.current;
      const failure = await load(id);
      if (failure === null && mounted.current && targetIdRef.current === id && draftGenRef.current === loadStart + 2 && shownGenRef.current === loadStart + 2) setConflictResolved(true);
    } finally { if (mounted.current) setConflictBusy(false); }
  };
  const reopen = async () => {
    if (reopeningRef.current) return;
    reopeningRef.current = true;
    const id = target!.id, gen = draftGenRef.current;
    const stillHere = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    setReopening('busy');
    try {
      const r = await fetch(`${apiBase}/api/drafts/${id}/reopen`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      if (!r.ok) throw new Error();
      const href = `/r/${(await r.json()).key}/`;
      if (!stillHere()) return;
      if (onOpen) onOpen(href, 'back'); else location.assign(href);
    } catch { if (stillHere()) setReopening('failed'); }
    finally { reopeningRef.current = false; }
  };
  const closeoutSlug = slugFromApiBase(apiBase);
  const closeOut = async () => {
    if (closingOutRef.current || !closeoutSlug || !target) return;
    closingOutRef.current = true;
    const id = target.id, gen = draftGenRef.current;
    const stillHere = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    setClosingOut('busy');
    setCloseoutError('');
    setDraftActionError('');
    try {
      const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug: closeoutSlug, archived: true }) });
      if (!r.ok) {
        const body = await r.json().catch(() => null);
        const detail = typeof body?.error === 'string' && body.error.trim() ? body.error.trim() : '';
        throw new Error(detail);
      }
      if (!stillHere()) return;
      setClosingOut('idle');
      goBack();
    } catch (error) {
      if (stillHere()) {
        const msg = error instanceof Error && error.message.trim() ? t('completion.closeoutError', { error: error.message.trim() }) : t('completion.closeoutFailed');
        setClosingOut('failed');
        setCloseoutError(msg);
        if (model.finish !== 'finished') setDraftActionError(msg);
      }
    } finally {
      closingOutRef.current = false;
    }
  };
  const detachReviewRef = useRef<(() => void) | null>(null);
  const setDetachReview = useCallback((detach: (() => void) | null) => { detachReviewRef.current = detach; }, []);
  const flushBeforeDraftAction = async () => {
    if (composing.current || editor?.view.composing || reviewApplyBusyRef.current) return false;
    if (saveInFlight.current) await saveInFlight.current;
    if (['conflict', 'backupFailed'].includes(status.current.save)) return false;
    if (['dirty', 'failed'].includes(status.current.save)) {
      clearTimeout(timer.current);
      return await save();
    }
    return true;
  };
  const duplicateDraftInEditor = async () => {
    if (!plainDraft || draftActionBusyRef.current) return;
    draftActionBusyRef.current = true;
    setDraftActionBusy(true);
    setDraftActionError('');
    const id = target?.id, gen = draftGenRef.current;
    const stillHere = () => mounted.current && targetIdRef.current === id && draftGenRef.current === gen;
    try {
      const ready = await flushBeforeDraftAction();
      if (!ready) {
        if (stillHere()) setDraftActionError(t('draft.err.saveFirst'));
        return;
      }
      const created = await postDuplicateDraft(plainDraft.slug);
      if (!stillHere()) return;
      if (onOpen) onOpen(created.url, 'forward'); else location.assign(created.url);
    } catch (err) {
      if (stillHere()) setDraftActionError(localizedDraftError(err, 'draft.err.duplicate'));
    } finally {
      draftActionBusyRef.current = false;
      if (mounted.current) setDraftActionBusy(false);
    }
  };
  const openServerVersion = async (saveBackup: boolean) => { resetConflict(); cancelInlineRequest(); closeAsk(false); const key = storageKey(target!.id); try { const b = localStorage.getItem(key); if (b && saveBackup) localStorage.setItem(`${key}:conflict-${Date.now()}`, b); localStorage.removeItem(key); } catch {} if (await load(target!.id)) setDraftActionError(t('editor.loadFailed')); };
  const forkMine = async () => {
    if (forkInFlight.current) return;
    forkInFlight.current = true; setForkBusy(true); setForkError('');
    const gen = conflictGen.current, id = target!.id;
    const current = () => conflictGen.current === gen && targetIdRef.current === id && status.current.save === 'conflict';
    const r = await fetch(`${apiBase}/api/drafts/${id}/fork`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ state: { ...state.current, notes: state.current.notes.filter(note => note.body.trim()) } }) }).catch(() => null);
    // The writer may have loaded the server version (or met a new conflict) meanwhile: this answer is for a conflict that is gone.
    if (!current()) return;
    if (r?.ok) { await openServerVersion(false); return; }
    const body = r ? await r.json().catch(() => null) : null;
    if (!current()) return;
    forkInFlight.current = false; setForkBusy(false);
    setForkError(t('save.forkFailed', { reason: r ? `${r.status}${typeof body?.error === 'string' ? ` ${body.error}` : ''}` : t('finish.reason.offline') }));
  };
  const copyConflicted = () => { const gen = conflictGen.current; writeMarkdown(); void copyTextToClipboard(state.current.markdown).then(ok => { if (conflictGen.current === gen) setConflictCopy(ok ? 'copied' : 'failed'); }); };

  const measureNotesRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    let live = true;
    void document.fonts?.ready.then(() => { if (live) measureNotesRef.current?.(); });
    return () => { live = false; };
  }, []);

  // Align each note to the real top of its anchored block; stack downward so notes never overlap.
  // Also auto-size note textareas (native field-sizing: content plus scrollHeight fallback) before reading offsetHeight.
  useLayoutEffect(() => {
    const shell = shellRef.current;
    if (!editor || !shell) return;
    const syncNoteHeights = () => {
      const supportsFieldSizing = typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('field-sizing', 'content');
      for (const ta of shell.querySelectorAll<HTMLTextAreaElement>('textarea[data-note]')) {
        if (!supportsFieldSizing) {
          ta.style.height = 'auto';
          const borderY = ta.offsetHeight - ta.clientHeight;
          ta.style.height = `${Math.max(24, ta.scrollHeight + borderY)}px`;
        } else {
          ta.style.height = '';
          const borderY = ta.offsetHeight - ta.clientHeight;
          if (ta.scrollHeight > ta.clientHeight + 1) ta.style.height = `${ta.scrollHeight + borderY}px`;
        }
      }
    };
    const measure = () => {
      syncNoteHeights();
      const list = blocks(state.current.markdown);
      const children = (Array.from(editor.view.dom.children) as HTMLElement[]).filter(el => !el.classList.contains('review-slot'));
      const shellTop = shell.getBoundingClientRect().top;
      const next: Record<string, number> = {};
      let floor = 0;
      for (const note of draft.notes) {
        let idx = list.indexOf(note.anchor.text);
        if (idx < 0) idx = note.anchor.blockIndex;
        const el = children[Math.min(Math.max(idx, 0), children.length - 1)];
        const top = Math.max(el ? el.getBoundingClientRect().top - shellTop : 0, floor);
        next[note.id] = Math.round(top);
        const label = shell.querySelector<HTMLElement>(`[data-note="${note.id}"]`)?.parentElement;
        floor = top + (label?.offsetHeight ?? 44) + 12;
      }
      setNoteTops(prev => JSON.stringify(prev) === JSON.stringify(next) ? prev : next);
      const noted = new Set(draft.notes.map(n => { const i = list.indexOf(n.anchor.text); return i < 0 ? n.anchor.blockIndex : i; }));
      const plus = children.flatMap((el, index) => el.dataset.changed === 'true' && !noted.has(index) ? [{ index, top: Math.round(el.getBoundingClientRect().top - shellTop) }] : []);
      setPlusTops(prev => JSON.stringify(prev) === JSON.stringify(plus) ? prev : plus);
    };
    measureNotesRef.current = measure;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(editor.view.dom);
    for (const noteEl of shell.querySelectorAll<HTMLElement>('.note')) ro.observe(noteEl);
    return () => { ro.disconnect(); };
  });

  // The plus button lives in the right margin, outside the paragraph box, so track the row band (column + both margins) rather than CSS :hover.
  useEffect(() => {
    if (!editor) return;
    const rowAt = (y: number) => (Array.from(editor.view.dom.children) as HTMLElement[]).filter(el => !el.classList.contains('review-slot')).findIndex(el => { const r = el.getBoundingClientRect(); return y >= r.top - 15 && y <= r.bottom + 15; });
    const onMove = (e: MouseEvent) => {
      const shell = shellRef.current; if (!shell) return;
      const r = shell.getBoundingClientRect();
      setActiveBlock(e.clientX >= r.left - 60 && e.clientX <= r.right + 90 ? rowAt(e.clientY) : -1);
    };
    window.addEventListener('mousemove', onMove);
    return () => window.removeEventListener('mousemove', onMove);
  }, [editor]);
  // Cards and the waiting card change how tall the text is, which moves the headings the triggers hang from.
  const [, setLayoutTick] = useState(0);
  useEffect(() => { if (!editor || editor.isDestroyed) return; const observer = new ResizeObserver(() => setLayoutTick(tick => tick + 1)); observer.observe(editor.view.dom); return () => observer.disconnect(); }, [editor]);
  const [, setFocusTick] = useState(0);
  useEffect(() => {
    if (!editor) return;
    const dom = editor.view.dom, placed = () => { placedRef.current = true; };
    dom.addEventListener('pointerdown', placed); dom.addEventListener('keydown', placed);
    return () => { dom.removeEventListener('pointerdown', placed); dom.removeEventListener('keydown', placed); };
  }, [editor]);
  useEffect(() => { placedRef.current = false; }, [draftGen]);
  useEffect(() => {
    if (!editor) return;
    const f = () => setFocusTick(t => t + 1);
    const onDocUpdate = () => { lookaheadRef.current.invalidate({ docChanged: true }); };
    const onSelectionUpdate = () => {
      f();
      const draftId = currentTarget.current?.id;
      const revision = base.current;
      if (!draftId || !revision || !editor.isFocused || composing.current || editor.view.composing || readonlyRef.current || status.current.finish === 'finished') {
        lookaheadRef.current.invalidate();
        return;
      }
      const canEdit = editsEnabledRef.current === true;
      const canAsk = askEnabledRef.current === true;
      if (!canEdit && !canAsk) return;
      const snapshot = selectionSnapshotOf(editor);
      const { from, to } = editor.state.selection;
      const focus = to > from ? safeFocusSnippet(editor.state.doc.textBetween(from, Math.min(to, from + 160), ' ', ' '), 80) : '';
      const kind = canAsk ? 'ask' : 'edit';
      const warmKey = `${kind}:${draftId}:${revision}:${focus}`;
      const route = kind === 'ask'
        ? `${apiBase}/api/asks/prefetch?target=${encodeURIComponent(draftId)}&revision=${encodeURIComponent(revision)}${focus ? `&focus=${encodeURIComponent(focus)}` : ''}`
        : `${apiBase}/api/edits/prefetch?target=${encodeURIComponent(draftId)}&revision=${encodeURIComponent(revision)}`;
      lookaheadRef.current.scheduleSelection(snapshot, {
        computeInline: canEdit ? () => requestTarget(editor.state, serializeSpan) : undefined,
        computeAsk: canAsk ? () => askPick(editor.state.selection) : undefined,
        warmKey,
        warm: signal => fetch(route, { signal }).then(() => {}),
      });
    };
    editor.on('focus', f);
    editor.on('blur', f);
    editor.on('selectionUpdate', onSelectionUpdate);
    editor.on('update', onDocUpdate);
    return () => {
      editor.off('focus', f);
      editor.off('blur', f);
      editor.off('selectionUpdate', onSelectionUpdate);
      editor.off('update', onDocUpdate);
      lookaheadRef.current.invalidate();
    };
  }, [editor, apiBase]);
  const caretBlock = editor && !editor.isDestroyed && editor.isFocused ? editor.state.selection.$from.index(0) : -1;

  useEffect(() => { const onResize = () => { if (window.innerWidth > 900 && sheet !== 'none' && sheet !== 'search' && sheet !== 'headings') { setSheet('none'); setExpanded(false); } }; window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize); }, [sheet]);
  useEffect(() => {
    if (!diffLegendOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const node = event.target as Node | null;
      if (!node) return;
      if (diffLegendTriggerRef.current?.contains(node) || diffLegendPopoverRef.current?.contains(node)) return;
      setDiffLegendOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [diffLegendOpen]);
  useEffect(() => {
    if (changedCount(editor, source) === 0) setDiffLegendOpen(false);
  }, [source, draft.markdown]);
  const search = sheet === 'search' ? findReplacements(draft.markdown, searchText, { ...bulkOptions, replacement: replaceText }) : { matches: [], error: '' };
  const hitIdentity = JSON.stringify([target?.id ?? '', search.matches.map(({ start, end, text }) => [start, end, text])]);
  useEffect(() => { searchFocusIndex.current = -1; }, [hitIdentity]);
  useEffect(() => { if (selectedHitsIdentity.current === hitIdentity) return; selectedHitsIdentity.current = hitIdentity; setSelectedHits(search.matches.map(() => true)); }, [hitIdentity]);
  const checkedHits = selectedHitsIdentity.current === hitIdentity && selectedHits.length === search.matches.length ? selectedHits : search.matches.map(() => true);
  // Close any open sheet once the text is finished; nothing it acts on is on screen any more.
  useEffect(() => { if (model.finish === 'finished') { headingOriginRef.current = null; lastJumpOriginRef.current = null; setCanReturnToOrigin(false); setDiffLegendOpen(false); setSheet('none'); setExpanded(false); } }, [model.finish]);
  // Section review (spec): hovering or putting the caret in a heading shows the "review this section" trigger in the left margin.
  const [reviewStart, setReviewStartState] = useState<((ordinal: number, text: string) => void) | null>(null);
  const setReviewStart = useCallback((start: ((ordinal: number, text: string) => void) | null) => setReviewStartState(() => start), []);
  const [hoverHeading, setHoverHeading] = useState<{ ordinal: number; top: number } | null>(null);
  const [triggerFocused, setTriggerFocused] = useState<{ ordinal: number; top: number } | null>(null);
  const startElementsRef = useRef<() => { el: HTMLElement; index: number; ordinal: number }[]>(() => []);
  const headingElements = () => editor && !editor.isDestroyed ? [...editor.view.dom.querySelectorAll<HTMLElement>(':scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6')] : [];
  // Where a section starts: each heading, plus the first block when there is text before the first heading.
  const startElements = () => {
    const heads = headingElements().map(el => ({ ordinal: -2, el }));
    const first = editor && !editor.isDestroyed ? [...editor.view.dom.children].find(el => !el.classList.contains('review-slot')) as HTMLElement | undefined : undefined;
    const preface = reviewView?.hasPreface && first && !/^H[1-6]$/.test(first.tagName) ? [{ ordinal: -1, el: first }] : [];
    return [...preface, ...heads].map((entry, index) => ({ ...entry, index, ordinal: entry.ordinal === -1 ? -1 : index - preface.length }));
  };
  startElementsRef.current = startElements;
  // Track the pointer on the whole page, not just the text column, so it can cross the margin to the trigger.
  // The band around a heading reaches left into the margin and up over the spot where narrow layouts put the trigger.
  useEffect(() => {
    if (!reviewStart || !editor) { setHoverHeading(null); return; }
    const track = (event: MouseEvent) => {
      const shell = shellRef.current;
      if (!shell) return;
      const box = shell.getBoundingClientRect();
      const inBand = event.clientX >= box.left - 160 && event.clientX <= box.right;
      const found = inBand ? startElementsRef.current().map(({ el, index: ordinal }) => ({ ordinal, rect: el.getBoundingClientRect() })).find(({ rect }) => event.clientY >= rect.top - 36 && event.clientY <= rect.bottom + 6) : undefined;
      setHoverHeading(current => {
        if (!found) return current ? null : current;
        const top = found.rect.top - box.top;
        return current && current.ordinal === found.ordinal && Math.abs(current.top - top) < 1 ? current : { ordinal: found.ordinal, top };
      });
    };
    const clear = () => setHoverHeading(null);
    window.addEventListener('mousemove', track);
    window.addEventListener('scroll', clear, true); window.addEventListener('resize', clear);
    editor.on('update', clear);
    return () => { window.removeEventListener('mousemove', track); window.removeEventListener('scroll', clear, true); window.removeEventListener('resize', clear); editor.off('update', clear); };
  }, [reviewStart, editor]);
  // A new draft or a new review panel: nothing from the old one may linger.
  useEffect(() => { setHoverHeading(null); setTriggerFocused(null); }, [target?.id, reviewStart]);
  // After finishing: the next unfinished version in this run, or else the next draft on the author's turn in the list.
  const [nextDraft, setNextDraft] = useState<{ title: string; href: string } | null>(null);
  const nextTarget = targets.find(x => !x.finished && x.id !== target?.id);
  useEffect(() => {
    if (model.finish !== 'finished' || nextTarget || !apiBase) { setNextDraft(null); return; }
    let live = true;
    fetch('/api/dashboard', { headers: COMPACT_HEADERS }).then(r => (r.ok ? r.json() : Promise.reject())).then((scan: { drafts: Parameters<typeof pickNextDraft>[0] }) => {
      if (live) setNextDraft(pickNextDraft(scan.drafts.map(d => expandRow(d)), apiBase));
    }).catch(() => { if (live) setNextDraft(null); });
    return () => { live = false; };
  }, [model.finish, nextTarget, apiBase]);
  // Loading, failed and empty editors still show the masthead, so the way back to the list never disappears.
  // The one-press way back to the view the article was opened from (an arrow and that view's name), which keeps that view's search, order and scroll.
  const backLink = backLabel && <a className="masthead-back" href={backHref} aria-label={t('editor.backTo', { view: backLabel })} onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); goBack(); }}><span aria-hidden="true">←</span> <span className="masthead-back-label">{backLabel}</span></a>;
  const bareMasthead = <header className="top titlebar is-lead"><div className="masthead-left"><BrandHome go={onHome} back />{backLink}</div></header>;
  if (!target && typeof boot === 'object') return <>{bareMasthead}<main className="app editor-load"><LoadError what={t('editor.what')} failure={boot} onRetry={() => setBootAttempt(n => n + 1)} /></main></>;
  if (boot === 'ready' && targets.length === 0) return <>{bareMasthead}<main className="empty"><header>{t('app.title')}</header><p>{t('app.noTargets')}</p></main></>;
  if (!target || !editor) return <>{bareMasthead}<main className="app editor-load" aria-busy="true"><Loading /></main></>;
  const applyBulk = () => {
    if (readonlyRef.current) return;
    const count = checkedHits.filter(Boolean).length;
    if (!count) return;
    // The matches shown were found in the text as last written out; text typed since shows them again first.
    writeMarkdown();
    if (state.current.markdown !== draft.markdown) return;
    const previous = state.current.markdown;
    const previousUndo = bulkUndo.current;
    const previousUndoApplied = bulkUndoApplied.current;
    const next = replaceSelected(previous, search.matches, checkedHits, replaceText);
    if (next === previous) { setBulkResult(''); return; }
    bulkUndo.current = previous;
    const proposals = serializeSuggestions(editor.state);
    editor.commands.setContent(next, { contentType: 'markdown', emitUpdate: false });
    restoreSuggestions(editor, proposals, { keep: true });
    const serialized = readEditorMarkdown();
    if (serialized === previous) { bulkUndo.current = previousUndo; bulkUndoApplied.current = previousUndoApplied; setBulkResult(''); return; }
    bulkUndoApplied.current = serialized;
    markChanged(editor, source);
    setDraft(s => ({ ...s, markdown: serialized }));
    dispatch({ type: 'edit' }); planSave();
    setBulkResult(t('search.replaced', { n: count }));
    setSelectedHits([]);
  };
  const undoBulk = () => {
    writeMarkdown();
    if (readonlyRef.current || bulkUndo.current === undefined) return;
    const previous = bulkUndo.current;
    bulkUndo.current = undefined;
    bulkUndoApplied.current = undefined;
    const proposals = serializeSuggestions(editor.state);
    editor.commands.setContent(previous, { contentType: 'markdown', emitUpdate: true });
    restoreSuggestions(editor, proposals, { keep: true });
    setBulkResult(t('search.undone'));
  };
  const scrollEditorTo = (pos: number) => {
    if (pos < 0 || pos > editor.state.doc.content.size) return;
    const node = editor.view.domAtPos(pos).node;
    const anchor = node instanceof HTMLElement ? node : node.parentElement;
    const block = anchor?.closest('p,h1,h2,h3,li,blockquote') ?? anchor;
    if (!block) return;
    const target = block.getBoundingClientRect();
    const top = document.querySelector('.top')?.getBoundingClientRect().bottom ?? 0;
    const sheetElement = sheetRef.current === 'search' ? document.querySelector('.search-replace') : sheetRef.current === 'suggestions' ? document.querySelector('.suggestion-list') : sheetRef.current === 'review' ? document.querySelector('.review-sheet') : null;
    const sheetTop = sheetElement?.getBoundingClientRect().top ?? window.innerHeight;
    const delta = target.top < top ? target.top - top - 12 : target.bottom > sheetTop ? target.bottom - sheetTop + 12 : 0;
    if (delta !== 0) window.scrollBy({ top: delta, behavior: 'smooth' });
  };
  const focusNextSearchHit = () => {
    if (!search.matches.length) return;
    searchFocusIndex.current = (searchFocusIndex.current + 1) % search.matches.length;
    const hit = search.matches[searchFocusIndex.current];
    const editorQuote = searchQuote(hit.text);
    const occurrence = search.matches.slice(0, searchFocusIndex.current).filter(match => searchQuote(match.text) === editorQuote).length + 1;
    setSheet('search'); setExpanded(true);
    // A hit inside the words a proposal strikes out is not in the live text; the proposal standing in its place is.
    requestAnimationFrame(() => { const range = locateQuote(editor.state.doc, editorQuote, occurrence) ?? suggestionsFor(editor).find(item => item.quote.includes(editorQuote)); if (range) scrollEditorTo(range.from); });
  };
  // Show (search.show): the dialog steps aside and the hit is selected in the text, so it can be read in place before anything is replaced.
  const showSearchHit = (index: number) => {
    const hit = search.matches[index];
    if (!hit || !editor || editor.isDestroyed) return;
    const quote = searchQuote(hit.text);
    const occurrence = search.matches.slice(0, index).filter(match => searchQuote(match.text) === quote).length + 1;
    const range = locateQuote(editor.state.doc, quote, occurrence) ?? suggestionsFor(editor).find(item => item.quote.includes(quote));
    // Focus moves into the text before the sheet unmounts, so its focus trap finds nothing to hand back to ⋯.
    editor.view.dom.focus({ preventScroll: true });
    setSheet('none'); setExpanded(false);
    if (!range) return;
    const selection = TextSelection.create(editor.state.doc, range.from, range.to);
    editor.view.dispatch(editor.state.tr.setSelection(selection).setMeta('addToHistory', false));
    // Scroll once the sheet and its bottom padding are gone, measured against the page as it will stay.
    requestAnimationFrame(() => { if (!editor.isDestroyed) scrollToSelection(selection); });
  };
  const focusNextSuggestion = () => {
    const pending = suggestions.filter(item => item.status === 'pending' || item.status === 'adopted');
    if (!pending.length) return;
    suggestionFocusIndex.current = (suggestionFocusIndex.current + 1) % pending.length;
    const next = pending[suggestionFocusIndex.current];
    setSheet('suggestions'); setExpanded(true);
    requestAnimationFrame(() => { const live = suggestionsFor(editor).find(item => item.id === next.id); if (live) scrollEditorTo(live.from); });
  };
  const count = changedCount(editor, source);
  // The prompt and its result sit 10px under the last line of what is being rewritten (or under the image), as wide as the text column.
  const inlineAnchor = (() => {
    if (!(inlineRange || inlineMulti || inlineImage || inlineError || agentNotice) || !shellRef.current) return null;
    const lastSpan = inlineTargetSpans(editor.state)?.at(-1);
    const at = Math.min(editor.state.doc.content.size, Math.max(0, lastSpan?.to ?? inlineMulti?.to ?? inlineRange?.to ?? editor.state.selection.to));
    const caret = editor.view.coordsAtPos(at, -1), shell = shellRef.current.getBoundingClientRect(), column = editor.view.dom.getBoundingClientRect();
    // An image is taller than its line: sit under any picture in what was asked about (or selected), not on top of it.
    // The node view's outer span is inline (one line tall); its first child is the block that holds the picture.
    let bottom = caret.bottom;
    editor.state.doc.nodesBetween(Math.min(at, lastSpan?.from ?? editor.state.selection.from), at, (node, pos) => {
      if (node.type.name !== 'image') return;
      const view = editor.view.nodeDOM(pos), picture = view instanceof HTMLElement ? view.firstElementChild ?? view : null;
      if (picture) bottom = Math.max(bottom, picture.getBoundingClientRect().bottom);
    });
    return { left: column.left - shell.left, top: bottom - shell.top + 10, width: column.width };
  })();
  // The Ask card stands 10px under what it is about (a picture's bottom edge, a section's first block), as wide as the text column.
  const askMark = askTargetMark(editor.state);
  const askScope = asker.session?.target.scope.kind;
  // Beside the text where the margin has room and no review card is using it; under what was asked about everywhere else.
  // Room is measured, not assumed from the window width: a window that leaves the margin under 280px keeps the card under the text.
  const askRoom = asker.session && editor && !editor.isDestroyed && shellRef.current ? document.documentElement.clientWidth - editor.view.dom.getBoundingClientRect().right - 40 - 24 : 0;
  const askBeside = askWide && !askSheet && !reviewView?.hostKey && askRoom >= 280;
  const askLayout = model.finish === 'finished' ? 'static' : askSheet ? 'sheet' : askBeside ? 'side' : 'anchored';
  const askStyle = (() => {
    if (!asker.session || (askLayout !== 'anchored' && askLayout !== 'side') || !shellRef.current) return undefined;
    const shell = shellRef.current.getBoundingClientRect(), column = editor.view.dom.getBoundingClientRect();
    const beside = askLayout === 'side';
    const sideLeft = column.right - shell.left + 40;
    // The side card is level with the top of what was asked about; the anchored card hangs 10px under the bottom of it.
    const place = (edge: { top: number; bottom: number }) => beside
      ? { left: sideLeft, top: edge.top - shell.top, width: Math.min(336, askRoom) }
      : { left: column.left - shell.left, top: edge.bottom - shell.top + 10, width: column.width };
    const fallback = askTop + shell.top - 10;
    if (!askMark || askScope === 'article') return place(beside ? { top: askTop + shell.top, bottom: fallback } : { top: fallback, bottom: fallback });
    const size = editor.state.doc.content.size, at = Math.min(size, Math.max(0, askMark.spans.at(-1)?.to ?? askMark.anchor));
    try {
      if (askScope === 'section') {
        let block: Node | null = editor.view.domAtPos(at).node;
        while (block && block.parentNode !== editor.view.dom) block = block.parentNode;
        if (!(block instanceof HTMLElement)) return place({ top: askTop + shell.top, bottom: fallback });
        const box = block.getBoundingClientRect();
        return place({ top: box.top, bottom: box.bottom });
      }
      const first = askMark.spans[0]?.from ?? at;
      const caret = editor.view.coordsAtPos(at, -1);
      let bottom = caret.bottom, top = beside ? editor.view.coordsAtPos(Math.min(first, size), 1).top : caret.top;
      editor.state.doc.nodesBetween(Math.min(at, first), at, (node, pos) => {
        if (node.type.name !== 'image') return;
        const view = editor.view.nodeDOM(pos), picture = view instanceof HTMLElement ? view.firstElementChild ?? view : null;
        if (!picture) return;
        const box = picture.getBoundingClientRect();
        bottom = Math.max(bottom, box.bottom); top = Math.min(top, box.top);
      });
      return place({ top, bottom });
    } catch { return place({ top: askTop + shell.top, bottom: fallback }); }
  })();
  const askCard = asker.session && <AskCard session={asker.session} apiBase={apiBase} layout={askLayout} style={askStyle}
    targetChanged={(askScope === 'selection' || askScope === 'image') && Boolean(askMark?.gone)}
    canRequest={!readonly && model.finish !== 'finished' && !reviewApplyBusy}
    onSend={question => void asker.send(question, base.current)} onInput={asker.setInput} onStop={asker.stop} onRetry={() => asker.retry(base.current)}
    onClose={() => closeAsk()} onToRequest={askToRequest} />;
  const next: { title: string; targetId?: string; href?: string } | null = nextTarget ? { title: nextTarget.title, targetId: nextTarget.id } : nextDraft;
  // ⋯ menu: review the section the caret is in (the text before the first heading counts as one).
  const startReviewAtCaret = () => {
    if (!reviewStart || !editor || editor.isDestroyed) return;
    let ordinal = -1;
    const at = editor.state.selection.$from.index(0);
    for (let i = 0; i <= at && i < editor.state.doc.childCount; i++) if (editor.state.doc.child(i).type.name === 'heading') ordinal++;
    const list = startElements();
    const entry = list.find(item => item.ordinal === ordinal) ?? list[0];
    if (entry) reviewStart(entry.ordinal, entry.el.textContent ?? '');
  };
  const entries = reviewStart ? startElements() : [];
  // Where a section's pill goes: on the heading's own last line, right-aligned in the column, when that line leaves room for it;
  // otherwise in the space above the heading (never on the paragraph before). Wide screens without the rail use the left margin.
  const pillWidth = askEnabled ? 236 : 160;
  const headingPlace = (el: HTMLElement) => {
    const shellBox = shellRef.current?.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const range = document.createRange(); range.selectNodeContents(el);
    const lines = [...range.getClientRects()].filter(r => r.width > 0 && r.height > 0);
    const firstLine = lines[0] ?? box, lastLine = lines.at(-1) ?? box;
    const top = shellBox?.top ?? 0;
    // A wrapped heading's last line takes the pill only when the pill is no taller than that line; a phone's 44px pill would
    // otherwise rise into the line above it (shell.css grows the pill under the same query).
    const pillHeight = typeof matchMedia === 'function' && matchMedia('(max-width: 760px), (hover: none), (pointer: coarse)').matches ? 44 : 28;
    const wrapped = lastLine.top > firstLine.top + 1;
    const fits = !shellBox || (lastLine.right + pillWidth + 16 <= shellBox.right && (!wrapped || pillHeight <= lastLine.height));
    const style = { '--head-top': `${Math.round(box.top - top)}px`, '--first-mid': `${Math.round(firstLine.top - top + firstLine.height / 2)}px`, '--line-mid': `${Math.round(lastLine.top - top + lastLine.height / 2)}px` } as CSSProperties;
    return { fits, style };
  };
  // A hint's click puts the caret at the end of its heading, which brings up that section's pill.
  const revealSection = (el: HTMLElement) => {
    if (!editor || editor.isDestroyed) return;
    try { editor.chain().focus().setTextSelection(editor.view.posAtDOM(el, el.childNodes.length)).run(); placedRef.current = true; } catch { /* the heading moved meanwhile */ }
  };
  const shellTop = shellRef.current?.getBoundingClientRect().top ?? 0;
  const entryTop = (entry?: { el: HTMLElement }) => entry ? Math.round(entry.el.getBoundingClientRect().top - shellTop) : 0;
  const caretHeading = (() => {
    if (!reviewStart || caretBlock < 0 || !shellRef.current) return null;
    const isHeading = editor.state.doc.maybeChild(caretBlock)?.type.name === 'heading';
    let index = -1;
    if (isHeading) {
      let ordinal = 0;
      for (let i = 0; i < caretBlock; i++) if (editor.state.doc.child(i).type.name === 'heading') ordinal++;
      index = entries.findIndex(entry => entry.ordinal === ordinal);
    } else if (caretBlock === 0) index = entries.findIndex(entry => entry.ordinal === -1);
    return index >= 0 ? { ordinal: index, top: entryTop(entries[index]) } : null;
  })();
  const sectionTrigger = reviewStart && model.finish !== 'finished' ? hoverHeading ?? caretHeading ?? triggerFocused : null;
  // The selected section keeps its trigger on screen once it has open proposals or is being reviewed.
  const reviewEntryIndex = reviewStart && reviewView && (reviewView.count > 0 || reviewView.waiting) && model.finish !== 'finished' ? entries.findIndex(entry => entry.ordinal === (reviewView.heading.startsWith('#') ? reviewView.sectionIndex - (reviewView.hasPreface ? 1 : 0) : -1)) : -1;
  const triggers: { index: number; kind: 'start' | 'count' | 'waiting' }[] = [];
  if (reviewEntryIndex >= 0) triggers.push({ index: reviewEntryIndex, kind: reviewView!.waiting ? 'waiting' : 'count' });
  if (sectionTrigger && sectionTrigger.ordinal !== reviewEntryIndex && entries[sectionTrigger.ordinal]) triggers.push({ index: sectionTrigger.ordinal, kind: 'start' });
  // One rule for every finish button: the masthead and the ⋯ menu (the end-of-text duplicate is gone).
  // A draft that is not safely saved cannot be finished (spec D-15): retry or resolve the conflict first.
  const sourceBlocked = restoring || reviewApplyBusy || model.finish === 'finishing'; // the masthead and the ⋯ menu
  const finishBlocked = restoring || readonly || inlineBusy || Boolean(sourceSession?.error) || model.finish === 'finishing' || model.finish === 'finished' || ['failed', 'conflict', 'backupFailed'].includes(model.save);
  const settleAccepted = (finding: { finding_id: string; proposal: string }) => {
    const doc = editor.state.doc;
    const anchor = reviewAnchorsRef.current.find(item => item.findingId === finding.finding_id);
    const section = anchor ? sectionBlocks(doc, anchor) : null;
    const words = finding.proposal.trim();
    const plain = words.replace(/[*_`~#>[\]]/g, '').split('\n')[0].trim();
    const found = [words, plain].filter(Boolean).map(text => textMatches(doc, section?.start ?? 0, section?.end ?? doc.content.size, text)).find(list => list.length > 0);
    clearTimeout(settleTimer.current);
    if (!found) return;
    editor.view.dispatch(editor.state.tr.setMeta(settledKey, DecorationSet.create(doc, [Decoration.inline(found[0].from, found[0].to, { class: 'review-settled' })])).setMeta('addToHistory', false));
    settleTimer.current = setTimeout(() => { if (!editor.isDestroyed) editor.view.dispatch(editor.state.tr.setMeta(settledKey, DecorationSet.empty).setMeta('addToHistory', false)); }, SETTLE_MS);
  };
  const finishedChanges = (state.current as State & { changedBlocks?: number }).changedBlocks ?? count;
  // What Finish asks about first: the slots still to fill, the proposals not yet decided, the review cards still open.
  const finishRisks = finishAsk ? {
    placeholders: findPlaceholders(draft.markdown),
    pending: suggestions.filter(item => item.status === 'pending' || item.status === 'adopted').length,
    review: reviewView?.count ?? 0,
  } : null;
  const inspectorTotal = activeJudgments.length + count;
  const inspectorHasData = activeJudgments.length > 0 || activeBrief.examples.length > 0 || count > 0;
  const askFinish = () => { if (!finishBlocked) { setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setFinishAsk(true); } };
  return <div className={`app${expanded ? ' has-expanded-mobile-sheet' : ''}`}>
    <header className={`top titlebar is-lead${headerHidden ? ' is-hidden' : ''}${model.finish === 'finished' ? ' is-finished' : ''}`}><div className="masthead-left">{!backLink && <BrandHome go={onHome} back />}{backLink}{backLink && <span className="masthead-divider" aria-hidden="true" />}{targets.length > 1 ? <button className="doc-title has-versions" aria-haspopup="dialog" aria-label={t('doc.label', { title: target.title, medium: mediumLabel(target.medium), version: target.version })} title={t('doc.label', { title: target.title, medium: mediumLabel(target.medium), version: target.version })} onClick={() => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setSwitcher(true); }}><span className="doc-title-text">{target.title}</span></button> : <span className="doc-title" title={t('doc.label', { title: target.title, medium: mediumLabel(target.medium), version: target.version })}><span className="doc-title-text">{target.title}</span></span>}</div>{protectedCount > 0 && !sourceSession && <span className="protected-notice" title={t('protected.notice', { n: protectedCount })}><ProtectedLock /><span className="protected-notice-text">{t('protected.notice', { n: protectedCount })}</span></span>}<div className="masthead-right">{model.finish !== 'finished' && <span role="status" data-save-state={model.save} key={`save-${savePulse}`} className={`save-state ${model.save}${savePulse ? ' is-confirmed' : ''}`} title={t('save.shortcut')}>{statusText(model.save)}</span>}{model.finish !== 'finished' && sourceSession && <button type="button" className="source-toggle" data-testid="source-toggle" disabled={sourceBlocked} aria-pressed="true" title={t('source.back')} onClick={() => exitSource()}><BragiIcon name="editor-source" size={14} className="top-btn-icon" />{t('source.back')}</button>}{model.finish !== 'finished' && !sourceSession && <button type="button" ref={inspectorToggleRef} className="inspector-toggle" data-testid="inspector-toggle" aria-expanded={inspectorOpen} onClick={toggleInspector}>{inspectorHasData && <span className="inspector-dot" aria-hidden="true" />}<span>{inspectorTotal > 0 ? t('inspector.toggleCount', { n: inspectorTotal }) : t('inspector.toggle')}</span></button>}<button type="button" ref={menuTriggerRef} className="mobile-menu-trigger" aria-label={t('menu.aria')} aria-haspopup="menu" aria-expanded={sheet === 'menu'} onClick={() => { setDiffLegendOpen(false); setSheet(sheet === 'menu' ? 'none' : 'menu'); setExpanded(false); }}>⋯</button>{model.finish === 'finished' ? <span className="finished-mark" role="status"><span className="finished-check" aria-hidden="true" />{t('finish.done')}</span> : <button type="button" className="btn-primary finish-primary" aria-haspopup="dialog" disabled={finishBlocked} onClick={askFinish}><BragiIcon name="editor-done" size={14} className="top-btn-icon" />{t('finish.button')}</button>}</div>{sheet === 'menu' && <EditorMenu switchable={targets.length > 1} version={t('doc.version', { medium: mediumLabel(target.medium), version: target.version })} readonly={readonly} finished={model.finish === 'finished'} sourceMode={Boolean(sourceSession)} sourceDisabled={sourceBlocked} pendingSuggestions={suggestions.length > 0 ? suggestions.filter(item => item.status !== 'invalid').length : null} showList={Boolean(apiBase)}
      onDismiss={refocus => { setSheet('none'); setExpanded(false); if (refocus) menuTriggerRef.current?.focus(); }}
      onSwitch={() => { headingOriginRef.current = null; setDiffLegendOpen(false); menuTriggerRef.current?.focus(); setSheet('none'); setExpanded(false); setSwitcher(true); }}
      onToggleSource={() => { setSheet('none'); setExpanded(false); if (sourceSession) exitSource(); else void openSource(); }}
      onHeadings={() => { openHeadings(); }}
      onSearch={() => { headingOriginRef.current = null; setDiffLegendOpen(false); searchFocusIndex.current = -1; menuTriggerRef.current?.focus(); setSheet('search'); setExpanded(true); }}
      onReview={() => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); startReviewAtCaret(); }}
      reviewUnconfigured={reviewEnabled === false}
      onSuggestions={() => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('suggestions'); setExpanded(false); }}
      onRequestReview={() => { headingOriginRef.current = null; setDiffLegendOpen(false); menuTriggerRef.current?.focus(); setSheet('none'); setExpanded(false); void requestReview(); }} requestReviewBusy={reviewRequest?.state === 'sending'}
      onAsk={askEnabled ? () => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); void openAsk('article'); } : undefined}
      onRename={plainDraft ? () => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); setDraftActionError(''); setRenameOpen(true); } : undefined}
      onDuplicate={plainDraft ? () => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); void duplicateDraftInEditor(); } : undefined}
      onArchive={closeoutSlug ? () => { headingOriginRef.current = null; setDiffLegendOpen(false); setSheet('none'); setExpanded(false); void closeOut(); } : undefined}
      draftActionBusy={draftActionBusy || closingOut === 'busy'}
      onHelp={onHelp ? () => { setSheet('none'); setExpanded(false); menuTriggerRef.current?.focus(); onHelp(); } : undefined}
      onList={() => { setSheet('none'); goBack(); }} />}
    {model.save === 'failed' && <aside className="error save-notice" role="alert" aria-label={t('save.failed')}><strong>{t('save.failed')}</strong><p>{t('save.keptHere')}</p><button onClick={() => void save()}>{t('action.retry')}</button></aside>}
    {model.save === 'backupFailed' && <aside className="error save-notice" role="alert" aria-label={t('save.backupFailed')}><strong>{t('save.backupFailed')}</strong><p>{t('save.keepOpen')}</p></aside>}
    {model.save === 'conflict' && <aside className="error save-notice is-conflict" role="alert" aria-label={t('save.conflict')}><strong>{t('save.conflict')}</strong><p>{t('save.conflictKept')}</p><button type="button" onClick={copyConflicted}>{t('save.copyMine')}</button>{conflictCopy && <span className="save-notice-status" role="status">{t(conflictCopy === 'copied' ? 'save.copied' : 'save.copyFailed')}</span>}<button type="button" disabled={forkBusy} onClick={() => void forkMine()}>{t('save.forkMine')}</button><button type="button" onClick={() => void openServerVersion(true)}>{t('save.loadServer')}</button>{forkError && <p className="save-notice-error" role="alert">{forkError}</p>}</aside>}
    </header>
    {/* The bar stays out of the main landmark; .app still holds both, which the editor's caret keys depend on. */}
    <main className="app-main">
    {outsideConflict && model.finish !== 'finished' && <ConflictBand deleted={outsideConflict.externalDeleted} onReview={() => void openConflictPanel()} />}
    {conflictResolved && !outsideConflict && model.finish !== 'finished' && <aside className="conflict-band is-resolved" role="status" data-testid="conflict-resolved"><span>{t('conflict.resolved')}</span><button type="button" className="conflict-close" aria-label={t('action.close')} onClick={() => setConflictResolved(false)}><CloseIcon /></button></aside>}
    {conflictPanel && outsideConflict && model.finish !== 'finished' && <ConflictPanel conflict={outsideConflict} busy={conflictBusy} notice={conflictNotice} onResolve={(resolution, merged) => void resolveOutsideConflict(resolution, merged)} onClose={() => { setConflictPanel(false); setConflictNotice(''); }} />}
    {protectedCount > 0 && !sourceSession && <p className="protected-strip" role="status"><ProtectedLock />{t('protected.notice', { n: protectedCount })}</p>}
    {readonly && <p className="unsupported">{t('doc.unsupported')}</p>}
    {model.finish === 'finished' && gitResult && (!pushed || !gitResult.committed) && <aside className="git-result" role="status" data-committed={gitResult.committed}>{gitResult.committed ? t('finish.git.done', { sha: gitResult.sha ?? '' }) : t('finish.git.failed', { reason: gitReason(gitResult) })}</aside>}
    {model.finish === 'finishFailed' && <aside className="error finish-failed" role="alert"><strong>{t('finish.failed')}</strong>{finishError && <p>{finishError}</p>}<button type="button" onClick={() => void finish()}>{t('action.retry')}</button></aside>}
    {storeDecisionFailed && <aside className="editor-draft-notice" role="alert" data-testid="store-decision-failed"><span>{t('suggestion.storeRetry')}</span><button type="button" className="conflict-retry" onClick={() => { dispatch({ type: 'edit' }); planSave(); }}>{t('action.retry')}</button></aside>}
    {reviewRequest && model.finish !== 'finished' && <aside className={`editor-draft-notice${reviewRequest.state === 'error' ? '' : ' is-status'}`} role={reviewRequest.state === 'error' ? 'alert' : 'status'} data-testid="review-request" data-state={reviewRequest.state}><span>{reviewRequest.text}{reviewRequest.state === 'noEndpoint' && <> <a href="/#/connect">{t('review.request.toSettings')}</a></>}</span>{reviewRequest.state !== 'sending' && <button type="button" aria-label={t('action.close')} onClick={() => setReviewRequest(null)}><CloseIcon /></button>}</aside>}
    {draftActionError && <aside className="editor-draft-notice" role="alert"><span>{draftActionError}</span><button type="button" aria-label={t('action.close')} onClick={() => setDraftActionError('')}><CloseIcon /></button></aside>}
    {model.finish === 'finished' ? <section className="completion" aria-label={t('completion.title')}>
      <div className="completion-column">
        {askCard}
        <header className="completion-head">
          <div className="completion-banner" data-testid="completion-banner">
            <span className="completion-seal" aria-hidden="true"><BragiIcon name="editor-done" size={16} /></span>
            <div className="completion-banner-text">
              <h1>{t('completion.title')}</h1>
              <p className="completion-meta" title={!(writeBackIssue && !writeBackIssue.written) ? t(writeBackWritten ? 'completion.written' : 'completion.saved') : undefined}>
                <span>{finishedPassageCount === 0 ? t('completion.meta.unchanged') : t('completion.meta.edited', { n: finishedPassageCount })}</span>
                {ruleProposalCount !== null && ruleProposalCount > 0 && <span>{t('completion.meta.rules', { n: ruleProposalCount })}</span>}
                {!(writeBackIssue && !writeBackIssue.written) && <span data-testid="completion-save-status">{t(writeBackWritten ? 'completion.meta.written' : 'completion.meta.saved')}</span>}
              </p>
            </div>
            <div className="completion-actions completion-banner-actions">
              {reopenable && <button type="button" className="btn-quiet reopen-draft" disabled={reopening === 'busy'} onClick={() => void reopen()}>{t('completion.reopen')}</button>}
              {next && apiBase && <a className="btn-quiet to-list" href="/" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); goBack(); }}>{t('nav.toList')}</a>}
              {Boolean(closeoutSlug) && <button type="button" className="btn-secondary completion-closeout" data-testid="completion-closeout" disabled={closingOut === 'busy'} aria-busy={closingOut === 'busy'} onClick={() => void closeOut()}>{t(closingOut === 'busy' ? 'completion.closeoutBusy' : 'completion.closeout')}</button>}
              {next ? (next.targetId
                ? <button type="button" className="btn-primary" title={t('completion.next.hint', { title: next.title })} onClick={() => void switchTo(next.targetId!)}>{t('completion.next.try')}</button>
                : <a className="btn-primary" href={next.href} title={t('completion.next.hint', { title: next.title })} onClick={e => { if (!onOpen || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); onOpen(next.href!, 'forward'); }}>{t('completion.next.try')}</a>)
                : apiBase && <a className="btn-primary" href="/" onClick={e => { if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return; e.preventDefault(); goBack(); }}>{t('completion.toDrafts')}</a>}
            </div>
          </div>
          {writeBackIssue && <p className="writeback-notice" role={writeBackIssue.written ? 'status' : 'alert'} data-testid="writeback-notice" data-reason={writeBackIssue.reason ?? (writeBackIssue.backupWarning ? 'backup' : undefined)}>{t(writeBackIssue.written ? 'writeBack.backupWarning' : writeBackKey(writeBackIssue.reason), { reason: writeBackIssue.reason ?? '' })}</p>}
          {closeoutError && <p className="closeout-failed" role="alert" data-testid="closeout-error">{closeoutError}</p>}
          {reopening === 'failed' && <p className="reopen-failed" role="alert">{t('completion.reopenFailed')}</p>}
          {/* In the header, which spans both columns of a wide finish screen. */}
          {pushable && <FinishPush key={`push-${target.id}-${draftGen}-${workspace.current}`} initial={pushable} workspace={workspace.current} onSent={() => { if (targetIdRef.current === target.id && draftGenRef.current === draftGen) setPushed(true); }} />}
        </header>
        <FrontmatterDrawer key={`fm-done-${target.id}`} apiBase={apiBase} targetId={target.id} readonly />
        <FinishDiff key={`diff-${target.id}`} before={source} after={draft.markdown} examples={activeBrief.draft ? { draft: activeBrief.draft, medium: target.medium || null, mediumLabel: mediumLabel(target.medium), title: target.title } : null} />
        <FinishJudgments key={`judgments-${target.id}`} apiBase={apiBase} targetId={target.id} medium={target.medium} edited={finishedChanges > 0} canSuggestRules={Boolean(activeBrief.draft)} hasAgentSettings={agentSettings} onSettings={onSettings} onCount={setRuleProposalCount} />
      </div></section> : <>
      <div className={`editor-workspace${!sourceSession && inspectorOpen ? ' is-inspector-open' : ''}`}>
      <div className="editor-workspace-main">
      <div className={`review-layout${!sourceSession && reviewView?.hostKey ? ' is-reviewing' : ''}`}><div className="review-editor"><section className="editor-shell" ref={shellRef}>
      {!sourceSession && suggestions.length > 0 && sheet !== 'search' && sheet !== 'menu' && sheet !== 'headings' && <div className={`suggestion-list${sheet === 'suggestions' && expanded ? ' is-open' : ''}`} aria-label={t('suggestion.aria')}><div className="suggestion-sheet-peek"><span>{t('suggestion.count', { n: suggestions.filter(item => item.status !== 'invalid').length })}</span><button type="button" disabled={!suggestions.some(item => item.status !== 'invalid')} onClick={focusNextSuggestion}>{t('action.next')}</button><button type="button" aria-label={t(sheet === 'suggestions' && expanded ? 'suggestion.close' : 'suggestion.open')} onClick={() => { setSheet(sheet === 'suggestions' && expanded ? 'none' : 'suggestions'); setExpanded(!(sheet === 'suggestions' && expanded)); }}>{t(sheet === 'suggestions' && expanded ? 'action.close' : 'action.open')}</button></div>{suggestions.map(suggestion => <article className={`suggestion-item ${suggestion.status}`} key={suggestion.id} data-suggestion-id={suggestion.id}><p>{suggestion.source === 'store_proposal' && <small className="suggestion-source" data-testid="store-proposal">{t('suggestion.fromAgent', { name: suggestion.author_agent ?? suggestion.author ?? '' })}</small>}{suggestion.status === 'adopted' && <span className="suggestion-state">{t('suggestion.editing')}</span>}<del>{suggestion.quote}</del><ins>{suggestion.status === 'adopted' ? suggestion.current : suggestion.replacement}</ins>{suggestion.status === 'invalid' && <strong>{t('suggestion.quoteChanged')}</strong>}{(suggestion.judgments ?? 0) > 0 && <small className="suggestion-judgments" data-testid="inline-judgments">{t('review.judgments', { n: suggestion.judgments ?? 0 })}</small>}</p><div className="suggestion-actions"><button type="button" className="btn-secondary" disabled={reviewApplyBusy || inlineBusy || suggestion.status === 'invalid' || readonly} onClick={() => acceptSuggestionFromPanel(suggestion.id)}>{t('action.accept')}</button><button type="button" className="btn-quiet" onClick={() => rejectSuggestionFromPanel(suggestion.id)} disabled={reviewApplyBusy || inlineBusy || readonly}>{t('action.reject')}</button>{suggestion.status === 'pending' && !suggestion.formatted && suggestion.replacement !== '' && <button type="button" className="btn-quiet" disabled={reviewApplyBusy || readonly || inlineBusy} onClick={() => editSuggestionFromPanel(suggestion.id)}>{t('suggestion.edit')}</button>}{suggestion.status === 'adopted' && <button type="button" className="btn-quiet" disabled={reviewApplyBusy || inlineBusy || readonly || !suggestion.touched} onClick={() => resetSuggestionFromPanel(suggestion.id)}>{t('suggestion.reset')}</button>}</div></article>)}</div>}
      {sourceSession && <SourceView
        value={sourceSession.text}
        readonly={readonly || reviewApplyBusy}
        error={sourceSession.error}
        schemaError={sourceSchemaError}
        canRevert={sourceSession.text !== sourceSession.committedDisplay}
        onChange={applySourceChange}
        onCompositionChange={(isComp, val) => {
          sourceComposing.current = isComp;
          if (!isComp) applySourceChange(val, false);
        }}
        onBack={() => { exitSource(); }}
        onRevert={revertSource}
        onSaveNow={() => { clearTimeout(timer.current); void save(); }}
      />}
      <div hidden={Boolean(sourceSession)}>
        <div className="editor-meta-line">
          {target.medium && <span className="doc-medium"><BragiIcon name={channelIconFor(target.medium)} size={13} className="doc-medium-icon" />{mediumLabel(target.medium)}</span>}
          {!sourceSession && count > 0 && <span className="diff-legend"><button type="button" ref={diffLegendTriggerRef} className="diff-legend-trigger" aria-expanded={diffLegendOpen} aria-controls={diffLegendOpen ? 'diff-legend-popover' : undefined} onClick={() => setDiffLegendOpen(open => !open)}>{t('diff.changed', { n: count })}</button>{diffLegendOpen && <p id="diff-legend-popover" ref={diffLegendPopoverRef} className="diff-legend-popover">{t('diff.legend')}</p>}</span>}
        </div>
        <FrontmatterDrawer key={`fm-${target.id}`} apiBase={apiBase} targetId={target.id} readonly={readonly || restoring} flushRef={frontmatterFlush} beforeWrite={settleFront} onFrontSync={(raw, revision, sourceRaw) => { if (currentTarget.current?.id === target.id) syncFront(raw, revision, sourceRaw); /* a late answer for an article since left */ }} onDirtyChange={dirty => { if (currentTarget.current?.id === target.id) setFrontPending(dirty); }} refreshKey={frontRefresh} />
        <EditorContent editor={editor} />
        {commitNote !== null && !readonly && <CommitNote key={`note-${target.id}-${draftGen}`} value={commitNote} onChange={setCommitNote} />}
        <WriterToolbar editor={editor} targetKey={target.id} suspended={reviewApplyBusy || (Boolean(inlineImage) && editor.state.selection instanceof NodeSelection)} onInlineRequest={openInlineRequest} onAsk={askEnabled ? () => void openAsk('auto') : undefined} onImageFiles={(files, pos) => addImages(editor, files, pos)} />{imageStatus && <p className="writer-image-status" role="status">{imageStatus}<button type="button" aria-label={t('action.close')} onClick={() => { imageErrorRef.current = false; setImageStatus(''); }}><CloseIcon /></button></p>}
      </div>
      {(inlineRange || inlineMulti || inlineImage || inlineError || agentNotice) && inlineAnchor && <form className={`inline-request${inlineResult || imageResult ? ' has-result' : ''}`} role="dialog" aria-label={t(agentNotice === 'ask' ? 'ask.heading' : 'inline.aria')} data-multi={inlineMulti ? 'true' : undefined} data-image={inlineImage ? 'true' : undefined} data-image-action={imageResult?.action} style={{ left: inlineAnchor.left, top: inlineAnchor.top, width: inlineAnchor.width }} onSubmit={event => { event.preventDefault(); if (!agentNotice && !inlineResult && !imageResult && !inlineComposing.current) void sendInlineRequest(); }}>
        <header><kbd className="inline-keycap">{agentNotice === 'ask' ? '⌘⇧K' : t('inline.keycap')}</kbd>{inlineResult || imageResult ? <strong className="inline-asked">{(inlineResult ?? imageResult)!.request}</strong> : <strong>{t(agentNotice === 'ask' ? 'ask.heading' : inlineImage ? 'inline.imageHeading' : 'inline.heading')}</strong>}{inlineMulti && inlineMulti.paragraphs > 1 && <span className="inline-scope">{t('inline.scope', { n: inlineMulti.paragraphs })}</span>}<button type="button" className="inline-close" autoFocus={Boolean(agentNotice)} aria-label={t('action.close')} onClick={cancelInlineRequest}><CloseIcon /></button></header>
        {agentNotice && <p className="inline-request-notice" role="status">{agentSettings
          ? <T k="agent.unconfigured.settingsRich" parts={{ link: <a href="/#/settings" className="inline-settings-link" onClick={e => { if (onSettings && e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) { e.preventDefault(); cancelInlineRequest(); onSettings(); } }}>{t('shell.tab.settings')}</a> }} />
          : t('agent.unconfigured.cli')}</p>}
        {inlineRange && inlineResult?.kind !== 'delete' && <p className="inline-quote"><q>{inlineRange.quote}</q></p>}
        {inlineImage && <div className="inline-image-target" data-testid="inline-image-target">
          {imageUrlFor(inlineImage.image.src, { apiBase, targetId: target.id }) ? <img src={imageUrlFor(inlineImage.image.src, { apiBase, targetId: target.id })} alt="" /> : <span className="inline-image-thumb-missing" aria-hidden="true" />}
          <dl><dt>{t('inline.imageAlt')}</dt><dd>{inlineImage.image.alt || t('inline.imageNoAlt')}</dd>{inlineImage.image.title && <><dt>{t('inline.imageTitle')}</dt><dd>{inlineImage.image.title}</dd></>}</dl>
        </div>}
        {imageResult && inlineImage ? <>
          <p className="inline-answer-label" data-testid="inline-answer-label">{t(IMAGE_LABEL[imageResult.action])}</p>
          {imageResult.action === 'update' && <div className="inline-diff" role="group" aria-label={t('inline.imageDiffAria')}>
            {([['inline.imageAlt', inlineImage.image.alt, imageResult.alt ?? inlineImage.image.alt], ['inline.imageTitle', inlineImage.image.title ?? '', imageResult.title ?? '']] as const).filter(([, before, after]) => before !== after).map(([label, before, after]) => <p key={label} className="inline-diff-row" data-testid="inline-diff-row"><span className="inline-image-field">{t(label)}</span>{before && <del>{before}</del>}{after && <ins>{after}</ins>}</p>)}
          </div>}
          {imageResult.action === 'remove' && <div className="inline-diff is-removal" role="group" aria-label={t('inline.imageDiffAria')}><p className="inline-diff-row" data-testid="inline-diff-row"><del>{inlineImage.image.alt || inlineImage.image.src}</del></p></div>}
          {imageResult.action === 'brief' && imageResult.brief && <pre className="inline-image-brief" data-testid="inline-image-brief">{imageResult.brief}</pre>}
          {imageResult.rationale.trim() && <p className="inline-rationale" data-testid="inline-rationale">{imageResult.rationale}</p>}
          {!imageResult.imageAttached && <p className="inline-image-unseen" data-testid="inline-image-unseen">{t('inline.imageUnseen')}</p>}
        </> : inlineResult ? <>{inlineResult.kind !== 'rewrite' && <p className="inline-answer-label" data-testid="inline-answer-label">{t(inlineResult.kind === 'delete' ? 'inline.deleteLabel' : 'inline.adviceLabel')}</p>}
          {inlineResult.kind !== 'advice' && <div className={`inline-diff${inlineResult.kind === 'delete' ? ' is-removal' : ''}`} role="group" aria-label={t('inline.diffAria')}>{inlineResult.rows.map(row => inlineEdits ? <textarea key={row.id} className="inline-edit-row" data-testid="inline-edit-row" aria-label={t('inline.editRowAria', { n: row.id + 1 })} autoFocus={row.id === 0} value={inlineEdits[row.id]} onChange={event => { const texts = [...inlineEdits]; texts[row.id] = event.target.value; setInlineEdit({ result: inlineResult, texts }); setInlineError(''); }} onKeyDown={event => { const action = cardEditKey(event.nativeEvent); if (!action) return; event.preventDefault(); if (action === 'accept') acceptInlineResult(); else { setInlineEdit(null); setInlineError(''); } }} /> : <p key={row.id} className="inline-diff-row" data-testid="inline-diff-row">{row.segments.map((seg, i) => seg.type === 'del' ? <del key={i}>{seg.text}</del> : seg.type === 'ins' ? <ins key={i}>{seg.text}</ins> : <span key={i}>{seg.text}</span>)}</p>)}</div>}
          {inlineResult.rationale.trim() && <p className="inline-rationale" data-testid="inline-rationale">{inlineResult.rationale}</p>}</>
          : (inlineRange || inlineMulti || inlineImage) && <label>{t('inline.label')}<input autoFocus value={inlineRequestText} onChange={event => setInlineRequestText(event.target.value)} onCompositionStart={() => { inlineComposing.current = true; }} onCompositionEnd={() => { setTimeout(() => { inlineComposing.current = false; }, 50); }} onKeyDown={event => { if (event.key === 'Enter' && (inlineComposing.current || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault(); }} placeholder={t(inlineImage ? 'inline.imagePlaceholder' : 'inline.placeholder')} disabled={inlineBusy} /></label>}
        {inlineError && <p className="inline-request-error" role="alert">{inlineError}</p>}
        {inlineBusy && <>
          {inlineStreamPreview && <p className="inline-stream-preview" data-testid="inline-stream-preview" aria-live="polite">{inlineStreamPreview}</p>}
          <p role="status" className="inline-busy"><ThreeStrings animated height={12} />{t('inline.busy')}</p>
        </>}
        {imageResult ? <div className="inline-actions">{imageResult.action === 'update' || imageResult.action === 'remove'
            ? <><button type="button" className="btn-secondary" onClick={acceptImageResult}>{t(imageResult.action === 'remove' ? 'inline.imageAcceptRemove' : 'action.accept')}</button><button type="button" className="btn-quiet" onClick={cancelInlineRequest}>{t('inline.skip')}</button></>
            : <>{imageResult.action === 'brief' && imageResult.brief && <button type="button" className="btn-secondary" onClick={() => copyBrief(imageResult.brief!)}>{t('inline.imageCopyBrief')}</button>}<button type="button" className={imageResult.action === 'brief' && imageResult.brief ? 'btn-quiet' : 'btn-secondary'} onClick={cancelInlineRequest}>{t('action.close')}</button></>}
          <button type="button" className="btn-quiet inline-retry" onClick={() => { setImageResult(undefined); setBriefCopy(''); }}>{t('inline.retry')}</button>
          {briefCopy && <span className="inline-copy-status" role="status">{t(briefCopy === 'copied' ? 'inline.imageCopied' : 'inline.imageCopyFailed')}</span>}</div>
          : inlineResult ? <div className="inline-actions">{inlineResult.kind === 'advice'
            ? <button type="button" className="btn-secondary" onClick={cancelInlineRequest}>{t('action.close')}</button>
            : <><button type="button" className="btn-secondary" onClick={acceptInlineResult}>{t(inlineResult.kind === 'delete' ? 'inline.acceptDelete' : 'action.accept')}</button>{inlineMulti && inlineResult.kind === 'rewrite' && inlineResult.texts && <button type="button" className="btn-quiet inline-edit-toggle" aria-pressed={Boolean(inlineEdits)} onClick={() => { setInlineEdit(inlineEdits ? null : { result: inlineResult, texts: [...inlineResult.texts!] }); setInlineError(''); }}>{t(inlineEdits ? 'inline.editRevert' : 'inline.edit')}</button>}<button type="button" className="btn-quiet" onClick={cancelInlineRequest}>{t('inline.skip')}</button></>}
          <button type="button" className="btn-quiet inline-retry" onClick={() => setInlineResult(undefined)}>{t('inline.retry')}</button></div>
          : (inlineRange || inlineMulti || inlineImage) && <button type="submit" className="btn-secondary" disabled={inlineBusy || !inlineRequestText.trim()}>{t('action.send')}</button>}
      </form>}
      {askCard}
      {!sourceSession && triggers.map(({ index, kind }) => { const entry = entries[index]; const label = entry.el.textContent ?? ''; const place = headingPlace(entry.el); return <div key={`${kind}-${index}`} className={`section-pill is-${kind}`} data-place={place.fits ? 'line' : 'above'} style={place.style}><button type="button" className={`section-review-trigger is-${kind}`} data-section-trigger={kind} aria-label={kind === 'start' ? t('review.sectionAria', { heading: label }) : kind === 'waiting' ? t('review.waitingAria', { heading: label }) : t('review.countAria', { heading: label, n: reviewView!.count })} onMouseDown={e => e.preventDefault()} onFocus={() => kind === 'start' ? setTriggerFocused({ ordinal: index, top: entryTop(entry) }) : undefined} onBlur={() => setTriggerFocused(null)} onClick={() => { reviewStart!(entry.ordinal, label); setTriggerFocused(null); setHoverHeading(null); }}>{kind === 'start' ? <><BubbleIcon />{t('review.start')}</> : <><BubbleIcon />{kind === 'count' && <span className="section-review-count figures">{reviewView!.count}</span>}</>}</button>
        {kind === 'start' && askEnabled && <button type="button" className="section-ask-trigger" data-section-ask="" aria-label={t('ask.sectionAria', { heading: label })} onMouseDown={e => e.preventDefault()} onFocus={() => setTriggerFocused({ ordinal: index, top: entryTop(entry) })} onBlur={() => setTriggerFocused(null)} onClick={() => { void openAsk({ ordinal: entry.ordinal, heading: label, el: entry.el }); setTriggerFocused(null); setHoverHeading(null); }}>{t('ask.sectionShort')}</button>}</div>; })}
      {/* At rest every section start carries a faint mark at the end of its line: a pointer to the pill, which the caret or a hover brings up. */}
      {!sourceSession && reviewStart && entries.map((entry, index) => { if (triggers.some(x => x.index === index)) return null; const place = headingPlace(entry.el); return place.fits ? <span key={`hint-${index}`} className="section-hint" aria-hidden="true" style={place.style} onMouseDown={e => e.preventDefault()} onClick={() => revealSection(entry.el)}><BubbleIcon /></span> : null; })}
      {!sourceSession && <div className="plus-layer">{!readonly && plusTops.map(p => <button key={p.index} type="button" className={`add-note${p.index === activeBlock || p.index === caretBlock ? ' visible' : ''}`} style={{ top: p.top }} aria-label={t('note.add')} title={t('note.add')} onMouseDown={e => e.preventDefault()} onClick={() => addNote(p.index)}><NoteIcon /></button>)}</div>}
      {!sourceSession && <div className="notes-layer">{draft.notes.map(note => <div className="note" key={note.id} style={{ top: noteTops[note.id] ?? 0 }}><textarea rows={1} data-note={note.id} aria-label={t('note.label')} disabled={reviewApplyBusy} value={note.body} onChange={e => updateNote(note.id, e.target.value)} onBlur={e => { if (!e.target.value.trim() && !e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) pruneNote(note.id); }} /><button type="button" className="note-remove" aria-label={t('note.remove')} disabled={reviewApplyBusy || readonly} onClick={() => removeNote(note.id)} onBlur={e => { if (!e.currentTarget.parentElement?.contains(e.relatedTarget as Node | null)) pruneNote(note.id); }}><CloseIcon /></button></div>)}</div>}</section>
      </div>
      <ReviewPanel key={target.id} judgments={activeJudgments} apiBase={apiBase} targetId={target.id} revision={base.current} markdown={draft.markdown} save={save} onAnchorFocus={focusReviewAnchor} onAnchors={publishReviewAnchors} onView={publishReviewView} onJudgmentState={publishRailState} onFocusFindingReady={setReviewFindingFocus} onSectionStartReady={setReviewStart} onEnabledChange={setReviewEnabled} hasAgentSettings={Boolean(agentSettings)} onDetachReady={setDetachReview} onApplyBusyChange={busy => { if (busy) { cancelInlineRequest(); sourceOpenGenRef.current += 1; } reviewApplyBusyRef.current = busy; setReviewApplyBusy(busy); editor.setEditable(!readonlyRef.current && !busy); }} linked={linked} onLink={linkNumbers} onApplied={(markdown, revision, finding) => { loading.current = true; sourceOpenGenRef.current += 1; readonlyReviewApplied.current = readonlyRef.current; base.current = revision; savedStyle.current = fileStyle(markdown); forgetUnwritten(); state.current = { ...state.current, markdown }; setDraft(state.current); const proposals = serializeSuggestions(editor.state); editor.commands.setContent(markdown, { contentType: 'markdown', emitUpdate: false }); restoreSuggestions(editor, proposals, { keep: true }); if (sourceSessionRef.current) { const rebased = createSourceSession(frontRef.current, markdown, pendingFrontRef.current); sourceSessionRef.current = rebased; setSourceSession(rebased); } settleAccepted(finding); dispatch({ type: 'reset' }); queueMicrotask(() => { loading.current = false; }); }} />
      </div>
      </div>
      {!sourceSession && <EditorInspector open={inspectorOpen} onClose={closeInspector} items={activeJudgments} examples={activeBrief.examples} state={railState} source={source} markdown={draft.markdown} changedCount={count} onLedger={onLedger} onExamples={onExamples} linked={linked} onLink={linkNumbers} />}
      </div>
    </>}
    {switcher && <div className="switcher-backdrop" onMouseDown={e => { if (e.target === e.currentTarget) setSwitcher(false); }}><DialogSection className="switcher" role="dialog" aria-modal="true" aria-label={t('switcher.title')}><header className="switcher-head"><h2>{t('switcher.title')}</h2><kbd className="switcher-kbd" aria-hidden="true">⌘O</kbd><button type="button" className="switcher-close" aria-label={t('action.close')} onClick={() => setSwitcher(false)}><CloseIcon /></button></header>{targets.map((item, i) => { const current = item.id === target.id; return <button key={item.id} aria-current={current || undefined} autoFocus={i === 0} onKeyDown={e => { const all = [...e.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(':scope > button')]; if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); all[(i + (e.key === 'ArrowDown' ? 1 : all.length - 1)) % all.length].focus(); } }} onClick={() => void switchTo(item.id)}><span>{item.title}</span><small>{current && <span className="switcher-current">{t('switcher.current')}</span>}{t('doc.version', { medium: mediumLabel(item.medium), version: item.version })}</small></button>; })}</DialogSection></div>}
    {renameOpen && plainDraft && <RenameDraftDialog
      slug={plainDraft.slug}
      currentFilename={plainDraft.filename}
      folder={plainDraft.folder}
      beforeRename={flushBeforeDraftAction}
      onCancel={() => setRenameOpen(false)}
      onRenamed={renamed => {
        setRenameOpen(false);
        setDraftActionError('');
        cancelInlineRequest();
        closeAsk(false);
        detachReviewRef.current?.();
        setReviewAnchors([]);
        setReviewView(null);
        if (onOpen) onOpen(renamed.url, 'fade', true); else location.replace(renamed.url);
      }}
    />}
    {sheet === 'headings' && model.finish !== 'finished' && (() => {
      const items = collectHeadings(editor.state.doc);
      let originPos = editor.state.selection.from;
      if (headingOriginRef.current) {
        try { originPos = headingOriginRef.current.bookmark.resolve(editor.state.doc).from; } catch {}
      }
      if (!placedRef.current) originPos = 0;
      const activeIndex = currentHeadingIndex(items, originPos);
      return <HeadingJump items={items} activeIndex={activeIndex} canReturn={canReturnToOrigin} onSelect={selectHeading} onReturn={returnToJumpOrigin} onCancel={cancelHeadings} />;
    })()}
    {sheet === 'search' && !readonly && <div className={`switcher-backdrop search-replace-backdrop${!expanded ? ' is-collapsed' : ''}`} onMouseDown={e => { if (e.target === e.currentTarget) { setSheet('none'); setExpanded(false); } }}><DialogSection trap={expanded} className={`search-replace${!expanded ? ' is-collapsed' : ''}`} role="dialog" aria-modal={expanded || undefined} aria-label={t('search.title')}><div className="search-sheet-peek"><span>{t('search.peek', { n: search.matches.length })}</span><button type="button" disabled={!search.matches.length} onClick={focusNextSearchHit}>{t('action.next')}</button><button type="button" aria-label={t(!expanded ? 'search.expand' : 'search.collapse')} onClick={() => setExpanded(value => !value)}>{t(expanded ? 'search.fold' : 'search.unfold')}</button><button type="button" aria-label={t('action.close')} onClick={() => { setSheet('none'); setExpanded(false); }}><CloseIcon /></button></div><header><h2>{t('search.title')}</h2><button type="button" className="search-close" onClick={() => { setSheet('none'); setExpanded(false); }} aria-label={t('action.close')}><CloseIcon /></button></header><label>{t('search.find')}<input autoFocus value={searchText} aria-invalid={Boolean(search.error) || undefined} aria-describedby={search.error ? searchErrorId : undefined} onChange={e => { setSearchText(e.target.value); setBulkResult(''); }} /></label><label>{t('search.replaceWith')}<input value={replaceText} onChange={e => { setReplaceText(e.target.value); setBulkResult(''); }} /></label><div className="search-options" role="group" aria-label={t('search.options')}><label><input type="checkbox" checked={bulkOptions.caseSensitive} onChange={e => { setBulkOptions(o => ({ ...o, caseSensitive: e.target.checked })); setBulkResult(''); }} />{t('search.matchCase')}</label><label><input type="checkbox" checked={bulkOptions.wordBoundary} onChange={e => { setBulkOptions(o => ({ ...o, wordBoundary: e.target.checked })); setBulkResult(''); }} />{t('search.wholeWord')}</label><label><input type="checkbox" checked={bulkOptions.regex} onChange={e => { setBulkOptions(o => ({ ...o, regex: e.target.checked })); setBulkResult(''); }} />{t('search.regex')}</label><label><input type="checkbox" checked={bulkOptions.excludeCode} onChange={e => { setBulkOptions(o => ({ ...o, excludeCode: e.target.checked })); setBulkResult(''); }} />{t('search.excludeCode')}</label></div>{search.error && <p id={searchErrorId} className="search-error" role="alert" title={search.error}>{t('search.regexError')}</p>}<div className="search-count-row"><p className="search-count" role="status">{searchText ? t('search.count', { n: search.matches.length }) : t('search.empty')}</p>{search.matches.length > 1 && <button type="button" className="search-bulk-toggle" onClick={() => setSelectedHits(search.matches.map(() => !checkedHits.some(Boolean)))}>{t(checkedHits.some(Boolean) ? 'search.deselectAll' : 'search.selectAll')}</button>}</div><ol className="search-hits">{search.matches.map((match, i) => { const context = previewContext(draft.markdown, match); return <li key={`${match.start}-${match.end}`}><div className="search-hit"><label><input type="checkbox" aria-label={t('search.candidate', { n: i + 1 })} checked={checkedHits[i] ?? true} onChange={e => setSelectedHits(search.matches.map((_, index) => index === i ? e.target.checked : (checkedHits[index] ?? true)))} /><span className="search-context">{context.before}<mark>{context.hit}</mark><span className="replacement-preview"> → {(match.replacement ?? replaceText) === '' ? <span className="search-delete-cue">{t('search.deleteCue')}</span> : match.replacement ?? replaceText}</span>{context.after}</span></label><button type="button" className="search-show" aria-label={t('search.showAria', { n: i + 1 })} onClick={() => showSearchHit(i)}>{t('search.show')}</button></div></li>; })}</ol><p role="status" className="bulk-result">{bulkResult}</p><footer><button type="button" className={replaceText === '' ? 'btn-secondary search-delete' : 'btn-primary'} disabled={readonly || !checkedHits.some(Boolean) || !!search.error} onClick={applyBulk}>{t(replaceText === '' ? 'search.deleteSelected' : 'search.replaceSelected', { n: checkedHits.filter(Boolean).length })}</button>{bulkUndo.current !== undefined && <button type="button" className="btn-secondary" disabled={readonly} onClick={undoBulk}>{t('action.undo')}</button>}</footer></DialogSection></div>}
    {leaveAsk && <ConfirmDialog className="leave-confirm" title={t('leave.title')} note={t('leave.note')} confirm={t('leave.go')} cancel={t('leave.stay')}
      onCancel={() => setLeaveAsk(null)} onConfirm={() => { const leave = leaveAsk; setLeaveAsk(null); leave(); }} />}
    {finishRisks && <ConfirmDialog className="finish-confirm" title={t('finish.ask.title')} confirm={t('finish.ask.confirm')} cancel={t('finish.ask.cancel')}
      onCancel={() => setFinishAsk(false)} onConfirm={() => { setFinishAsk(false); void finish(); }}>
      <p className="finish-confirm-what">{t(count > 0 ? 'finish.ask.what' : (frontChanged || frontPending) ? 'finish.ask.whatFrontmatter' : 'finish.ask.whatNone', { n: count })}{plainDraft ? '' : `${getLang() === 'ja' ? '' : ' '}${t('finish.ask.noReopen')}`}</p>
      {(finishRisks.placeholders.length > 0 || finishRisks.pending > 0 || finishRisks.review > 0) && <div className="finish-confirm-risks" role="alert">
        <strong>{t('finish.ask.risks')}</strong>
        <ul>
          {finishRisks.placeholders.length > 0 && <li data-risk="placeholders">{t('finish.ask.placeholders', { n: finishRisks.placeholders.length, items: placeholderItems(finishRisks.placeholders, n => t('finish.ask.placeholdersMore', { n })) })}</li>}
          {finishRisks.pending > 0 && <li data-risk="pending">{t('finish.ask.pending', { n: finishRisks.pending })}</li>}
          {finishRisks.review > 0 && <li data-risk="review">{t('finish.ask.review', { n: finishRisks.review })}</li>}
        </ul>
      </div>}
    </ConfirmDialog>}
  </main>
  </div>;
}
