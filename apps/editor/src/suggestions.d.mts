import type { Editor, JSONContent, Mark } from '@tiptap/core';
import type { Node as ProseMirrorNode, Slice } from '@tiptap/pm/model';
import type { EditorState, Plugin, PluginKey, Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

/** What the agent proposed. Kept for the whole session, so an undo that brings a mark back still finds it. */
export type ProposalRecord = {
  id: string;
  quote: string;
  replacement: string;
  origin?: string;
  request?: string;
  base_revision?: string;
  rationale?: string;
  author?: string;
  created_at?: string;
  judgments?: number;
  /** An agent proposal from the sidecar store (MCP propose_patch), resolved there rather than in suggestions.json. */
  source?: 'store_proposal';
  category?: string;
  author_agent?: string;
};

/** A proposal as it shows now, read from the marks in the document. */
export type Suggestion = ProposalRecord & (
  | { status: 'pending'; from: number; to: number; formatted?: true }
  | { status: 'invalid'; from: number; to: number; detached?: true; fragments?: { from: number; to: number }[] }
  | { status: 'adopted'; from: number; to: number; current: string; touched: boolean }
);

type EditorLike = Pick<Editor, 'state'> & { view: Pick<EditorView, 'dispatch'> };

export const PROPOSAL_QUOTE: 'proposalQuote';
export const PROPOSAL_ADOPTED: 'proposalAdopted';
export const ProposalQuote: Mark;
export const ProposalAdopted: Mark;
export const suggestionKey: PluginKey;
export function createSuggestionPlugin(options?: { canOpen?: (view: EditorView) => boolean }): Plugin;
export const inlineSuggestionPlugin: Plugin;
export function isViewOnly(transaction: Transaction): boolean;
export function stripSlice(slice: Slice): Slice;
export function stripProposalMarks(content: JSONContent[] | undefined): JSONContent[];
export function suggestionsIn(state: EditorState): Suggestion[];
export function suggestionsFor(editor: Pick<Editor, 'state'>): Suggestion[];
/** The text a proposal's marks cover: its span, each piece of one in pieces, or nothing for one the text has lost. */
export function proposalRanges(item: Suggestion): { from: number; to: number }[];
export function adoptedAtSelection(state: EditorState): Extract<Suggestion, { status: 'adopted' }> | null;
export function addSuggestion(editor: EditorLike, suggestion: ProposalRecord & { from: number; to: number; status?: 'pending' }): void;
export function acceptSuggestion(editor: EditorLike, id: string): boolean;
export function rejectSuggestion(editor: EditorLike, id: string): boolean;
export function resetSuggestion(editor: EditorLike, id: string): boolean;
export function openSuggestion(editor: EditorLike, id: string, offset?: number): boolean;
export function proposalFreeDoc(state: EditorState): ProseMirrorNode;
export function locateQuote(doc: ProseMirrorNode, quote: string, occurrence?: number): { from: number; to: number } | null;
export function serializeSuggestions(state: EditorState): Record<string, unknown>[];
export function restoreSuggestions(editor: EditorLike, saved: unknown, options?: { keep?: boolean }): Suggestion[];
