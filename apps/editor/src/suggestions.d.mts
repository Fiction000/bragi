import type { Editor } from '@tiptap/core';
import type { Plugin } from '@tiptap/pm/state';

type Suggestion = {
  id: string;
  quote: string;
  replacement: string;
  from: number;
  to: number;
  status: 'pending' | 'invalid' | 'accepted' | 'rejected';
  session_id?: string;
  finding_id?: string;
  section_id?: string;
  section_index?: number;
  origin?: string;
  request?: string;
  base_revision?: string;
  rationale?: string;
  author?: string;
  created_at?: string;
};

export const suggestionKey: import('@tiptap/pm/state').PluginKey<Suggestion[]>;
export const inlineSuggestionPlugin: Plugin;
export function addSuggestion(editor: Editor, suggestion: Suggestion): void;
export function rejectSuggestion(editor: Editor, id: string): void;
export function acceptSuggestion(editor: Editor, id: string): boolean;
export function acceptSuggestions(editor: Editor, ids: string[]): number;
export function suggestionsFor(editor: Editor): Suggestion[];
export function locateQuote(doc: import('@tiptap/pm/model').Node, quote: string, scope?: { from: number; to: number }): { from: number; to: number } | null;
export function serializeSuggestions(doc: import('@tiptap/pm/model').Node, suggestions: Suggestion[]): Record<string, unknown>[];
export function restoreSuggestions(doc: import('@tiptap/pm/model').Node, saved: unknown): Suggestion[];
