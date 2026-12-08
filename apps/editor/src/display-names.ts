import { t, tOptional } from './i18n.ts';
import { articleTitleFor, sourceDraft } from './provenance.mjs';

const SOURCE_ALIASES: Record<string, string> = {
  'written by hand': 'manual',
};

// Source: the file name without folders or extension, and the anchor (Q09) if there is one. The full text stays in the tooltip.
export function shortSource(source: string) {
  const plain = source.replace(/[\uff08(].*$/s, '').trim();
  const [file, anchor] = plain.split('#');
  const name = (file.split(/[\\/]/).pop() ?? file).replace(/\.[a-z0-9]+$/i, '').trim() || source;
  const q = anchor?.match(/Q\d+/)?.[0] ?? null;
  return { name, anchor: q };
}

/** Display name for a medium ID (e.g. `article`, `blog`, `note`), preserving custom user-defined names. */
export function mediumLabel(medium: string): string {
  const trimmed = medium.trim();
  if (!trimmed) return '';
  return tOptional(`medium.${trimmed.toLowerCase()}`) ?? trimmed;
}

// The source without its trailing note and anchor, folders and extension kept.
const bare = (source: string) => source.replace(/\s*[\uff08(][^\uff08\uff09()]*[\uff09)]\s*$/, '').split('#')[0].trim();

/** Display name for a known internal source ID (e.g. `text`, `synthetic`, `editor:finish`), else null. A path or a file name
    (`review.md`) is the writer's own file, never an ID. */
export function sourceLabel(source: string): string | null {
  if (/[\\/]|\.[a-z0-9]+$/i.test(bare(source))) return null;
  const raw = shortSource(source).name.trim().toLowerCase();
  if (!raw) return null;
  const key = Object.hasOwn(SOURCE_ALIASES, raw) ? SOURCE_ALIASES[raw] : raw;
  return tOptional(`source.${key}`);
}

/** Where a candidate proposal came from, in human words — never leaking raw internal IDs. */
export function formatProvenance(
  p: { meta: { draft: string | null; kind: string; source: string } },
  titles?: Record<string, string>,
): string {
  const draftTitle = p.meta.draft && titles && Object.hasOwn(titles, p.meta.draft) ? titles[p.meta.draft] : undefined;
  const title = draftTitle || articleTitleFor(p.meta.source, titles);
  if (title) return t('queue.fromDraft', { title });
  // Bragi's own drafts/<article>/…/<target> sources end in a target ID.
  const known = sourceLabel(sourceDraft(p.meta.source) ? bare(p.meta.source).split('/').pop()! : p.meta.source);
  if (known) return t('queue.fromSource', { name: known });
  return tOptional(`kind.${p.meta.kind}`) ?? t('source.unknown');
}

/** Where a ledger decision came from, in human words, plus an optional Q-number anchor when not an article. */
export function formatLedgerSource(
  source: string,
  titles?: Record<string, string>,
): { label: string; anchor: string | null } {
  const title = articleTitleFor(source, titles);
  if (title) return { label: t('ledger.fromArticle', { title }), anchor: null };
  if (sourceDraft(source)) return { label: t('ledger.fromGone'), anchor: null };
  const s = shortSource(source);
  const label = sourceLabel(source) ?? t('source.unknown');
  return { label, anchor: s.anchor };
}

/** The scope on one line: localized medium, article and title, or all. */
export function formatScope(
  m: { scope: 'draft' | 'medium' | 'global'; medium: string | null; draft: string | null },
  titles?: Record<string, string>,
): string {
  const draft = m.draft && titles && Object.hasOwn(titles, m.draft) ? titles[m.draft] : m.draft;
  const what = m.scope === 'medium' ? (m.medium ? mediumLabel(m.medium) : null) : m.scope === 'draft' ? draft : null;
  return what ? t('scope.with', { scope: t(`scope.${m.scope}`), what }) : t(`scope.${m.scope}`);
}

/** Compact scope label for candidate rows (the article title is already in the provenance line). */
export function formatCandidateScope(m: { scope: 'draft' | 'medium' | 'global'; medium: string | null }): string {
  return m.scope === 'medium' && m.medium
    ? t('scope.with', { scope: t('scope.medium'), what: mediumLabel(m.medium) })
    : t(`scope.${m.scope}`);
}
