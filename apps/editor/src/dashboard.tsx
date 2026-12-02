import { useEffect, useState } from 'react';
import './dashboard.css';
import { getJson, failureOf, Loading, LoadError, type LoadFailure } from './load-state';

type Ci = { state: 'success' | 'failure' | 'pending' | 'none'; total: number; failing: string[]; pending: number };
type Gate = { verdict: 'MERGE_OK' | 'NEEDS_AUTHOR' | 'MANUAL_CHECK' | 'BLOCKED'; headSha: string | null; stale: boolean; at: string; url: string | null };
type Pr = { url: string; number: number; state: 'open' | 'merged' | 'closed' | 'unknown'; error?: string; via?: 'record' | 'report' | 'branch'; branch?: string; ci?: Ci | null; gate?: Gate | null; unresolvedReviews?: number | null };
type Run = { key: string; relPath: string; targets: { id: string; title: string; finished: boolean }[] };
type Draft = {
  slug: string; title: string; medium: string | null; stage: string; stageLabel: string; waitingOn: 'agent' | 'author' | 'ci' | 'none';
  openDecisions: number | null; placeholders: string[]; due: string | null; dueFrom: string | null; source: 'folder' | 'manual'; prs: Pr[]; editorRuns: Run[]; overridden: boolean; archived: boolean; reasons: string[]; warnings: string[];
};
type Scan = { root: string; author: string; scannedAt: string; drafts: Draft[]; skippedFiles: string[]; warnings: string[] };

const CI_LABEL = { success: 'CI ✓', failure: 'CI ✗', pending: 'CI 実行中', none: 'CI なし' } as const;
const gateLabel = (author: string) => ({ MERGE_OK: 'gate: マージ可', NEEDS_AUTHOR: `gate: ${author}確認`, MANUAL_CHECK: 'gate: 手動確認', BLOCKED: 'gate: 止め' }) as const;
const PR_STATE = { open: 'open', merged: 'merged', closed: 'closed', unknown: '状態不明' } as const;
const byTitle = (a: Draft, b: Draft) => a.title.localeCompare(b.title, 'ja');
// Inside エージェント・CI, CI comes first (closest to done), then the agent.
const AGENT_ORDER = { ci: 0, agent: 1, author: 2, none: 3 } as const;
const openRun = (d: Draft) => d.editorRuns.find(r => r.targets.some(t => !t.finished)) ?? d.editorRuns[0];

// 片付け only flags the article; the same call with false brings it back.
const postArchived = async (slug: string, archived: boolean) => {
  const r = await fetch('/api/drafts/archive', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ slug, archived }) });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
};

// The list is a queue: the author's turn on top, then what agents and CI hold, then anything else. Published and put-away work is folded.
export default function Dashboard({ onOpen, onCount }: { onOpen?: (path: string) => void; onCount?: (n: number) => void }) {
  const [scan, setScan] = useState<Scan>();
  const [failure, setFailure] = useState<LoadFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [showPublished, setShowPublished] = useState(false);
  const [showArchived, setShowArchived] = useState(false);
  const [busy, setBusy] = useState(false);
  // The last 片付け or 戻す, for the one-line notice and its undo.
  const [last, setLast] = useState<{ slugs: string[]; archived: boolean; label: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let live = true; setLoading(true);
    getJson<Scan>('/api/dashboard', b => Array.isArray(b.drafts)).then(body => { if (live) { setScan(body); setFailure(null); } }).catch(e => { if (live) setFailure(failureOf(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [attempt]);
  useEffect(() => { if (scan) onCount?.(scan.drafts.filter(d => !d.archived && d.stage !== 'published').length); }, [scan, onCount]);
  if (!scan && failure) return <main className="dash"><h1>下書きの一覧</h1><LoadError what="一覧" failure={failure} retrying={loading} onRetry={() => setAttempt(n => n + 1)} /></main>;
  if (!scan) return <main className="dash" aria-busy="true"><h1>下書きの一覧</h1><Loading /></main>;
  const setArchived = async (slugs: string[], archived: boolean, label: string, undo = false) => {
    setBusy(true); setActionError('');
    const done: string[] = [];
    try { for (const slug of slugs) { await postArchived(slug, archived); done.push(slug); } }
    catch (e) { setActionError(`${done.length ? `${done.length}件は${archived ? '片付けました' : '戻しました'}が、残りは` : ''}${archived ? '片付け' : '戻し'}られませんでした：${(e as Error).message}`); }
    finally {
      setScan(s => s && { ...s, drafts: s.drafts.map(d => done.includes(d.slug) ? { ...d, archived } : d) });
      setLast(undo || done.length !== slugs.length ? null : { slugs: done, archived, label });
      setBusy(false);
    }
  };
  const shown = scan.drafts.filter(d => !d.archived);
  const archivedList = scan.drafts.filter(d => d.archived).sort(byTitle);
  const live = shown.filter(d => d.stage !== 'published');
  const published = shown.filter(d => d.stage === 'published').sort(byTitle);
  const mine = live.filter(d => d.waitingOn === 'author').sort(byTitle);
  const agents = live.filter(d => d.waitingOn === 'agent' || d.waitingOn === 'ci').sort((a, b) => AGENT_ORDER[a.waitingOn] - AGENT_ORDER[b.waitingOn] || byTitle(a, b));
  const rest = live.filter(d => d.waitingOn === 'none').sort(byTitle);
  const gates = gateLabel(scan.author);
  const row = (d: Draft) => {
    const run = openRun(d);
    const href = run ? `/r/${run.key}/` : undefined;
    const meta = [d.medium, d.stageLabel, d.due && `期限 ${d.due}`].filter(Boolean);
    return <li className="q-row" key={d.slug} data-slug={d.slug} data-waiting={d.waitingOn} data-stage={d.stage}>
      <div className="q-body">
      <h3 className="q-title">{href ? <a className="open" href={href} onClick={e => { if (onOpen && !newTab(e)) { e.preventDefault(); onOpen(href); } }}>{d.title}</a> : <span title="編集用の版がまだありません">{d.title}</span>}</h3>
      <p className="q-meta">
        <span className="q-meta-text" title={[d.reasons.join('\n'), d.dueFrom && `期限の出どころ: ${d.dueFrom}`].filter(Boolean).join('\n') || undefined}>{meta.join('・')}</span>
        {d.openDecisions != null && d.openDecisions > 0 && <span className="badge" title={d.placeholders.length ? `本文の未記入: ${d.placeholders.join(' / ')}` : undefined}>未決 {d.openDecisions}</span>}
        {d.overridden && <span className="badge">手動</span>}
        {d.source === 'manual' && <span className="badge" title="drafts.index.yaml に手で登録">手で登録</span>}
        {d.warnings.length > 0 && <span className="badge warn" title={d.warnings.join('\n')}>要確認</span>}
        {d.prs.map(p => <span className={`q-pr pr-${p.state}`} key={p.url}>
          <a className="badge" href={p.url} target="_blank" rel="noreferrer" title={[p.error, p.via && p.via !== 'record' ? (p.via === 'branch' ? `ブランチ名 ${p.branch} での突き合わせ（推測）` : '報告の記載から拾った（推測）') : ''].filter(Boolean).join('\n') || undefined}>PR #{p.number} {PR_STATE[p.state]}{p.via && p.via !== 'record' && '（推測）'}</a>
          {p.state === 'open' && p.ci && <span className={`badge ci-${p.ci.state}`} title={p.ci.failing.length ? `失敗: ${p.ci.failing.join(', ')}` : undefined}>{CI_LABEL[p.ci.state]}</span>}
          {p.state === 'open' && (p.gate ? <a className={`badge gate-${p.gate.verdict}`} href={p.gate.url ?? undefined} target="_blank" rel="noreferrer" title={p.gate.stale ? '古い head への判定' : undefined}>{gates[p.gate.verdict]}{p.gate.stale && '（古い）'}</a> : null)}
          {p.state === 'open' && !!p.unresolvedReviews && <span className="badge">未解決 {p.unresolvedReviews}</span>}
        </span>)}
      </p>
      </div>
      <button type="button" className="q-archive" disabled={busy} aria-label={`${d.title}を${d.archived ? '一覧に戻す' : '片付ける'}`} onClick={() => void setArchived([d.slug], !d.archived, `『${d.title}』`)}>{d.archived ? '戻す' : '片付ける'}</button>
    </li>;
  };
  const section = (id: string, label: string, items: Draft[], empty?: string) => <section className={`q-section q-${id}`} aria-labelledby={`q-${id}`} data-section={id}>
    <h2 id={`q-${id}`}>{label}<span className="q-count">{items.length}</span></h2>
    {items.length ? <ul>{items.map(row)}</ul> : empty && <p className="q-empty">{empty}</p>}
  </section>;
  return <main className="dash">
    <h1>下書きの一覧</h1>
    {actionError && <p className="q-notice dash-error" role="alert">{actionError}</p>}
    {last && !actionError && <p className="q-notice" role="status">
      {<>{last!.label}を{last!.archived ? '片付けました' : '一覧に戻しました'}<button type="button" className="q-undo" disabled={busy} onClick={() => void setArchived(last!.slugs, !last!.archived, last!.label, true)}>元に戻す</button></>}
    </p>}
    {scan.drafts.length === 0 ? <p className="dash-empty">{scan.root} に記事のフォルダがありません。</p> : <>
      {live.length === 0 ? <p className="dash-empty">{archivedList.length ? '片付けていない未公開の下書きはありません。' : '未公開の下書きはありません。'}</p> : <>
        {section('author', `${scan.author}の番`, mine, 'いまはありません')}
        {agents.length > 0 && section('agents', 'エージェント・CI', agents)}
        {rest.length > 0 && section('rest', 'そのほか', rest)}
      </>}
      {published.length > 0 && <section className="q-section q-published" data-section="published">
        <h2><button type="button" className="q-fold" aria-expanded={showPublished} onClick={() => setShowPublished(v => !v)}>公開済み {published.length}件<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showPublished && <>
          <ul>{published.map(row)}</ul>
          <p className="q-bulk"><button type="button" className="q-archive" disabled={busy} onClick={() => void setArchived(published.map(d => d.slug), true, `公開済み ${published.length}件`)}>公開済みをまとめて片付ける</button></p>
        </>}
      </section>}
      {archivedList.length > 0 && <section className="q-section q-published q-archived" data-section="archived">
        <h2><button type="button" className="q-fold" aria-expanded={showArchived} onClick={() => setShowArchived(v => !v)}>片付けたもの {archivedList.length}件<span className="q-chevron" aria-hidden="true" /></button></h2>
        {showArchived && <ul>{archivedList.map(row)}</ul>}
      </section>}
    </>}
    {scan.warnings.length > 0 && <ul className="dash-warnings" role="status">{scan.warnings.map(w => <li key={w}>{w}</li>)}</ul>}
    <footer>{new Date(scan.scannedAt).toLocaleString('ja-JP')} に読み込み{scan.skippedFiles.length > 0 && `　／　フォルダでない単独ファイル ${scan.skippedFiles.length} 件は対象外`}</footer>
  </main>;
}

// Cmd/Ctrl/Shift/Alt or a non-primary click keeps the browser's own link behavior (new tab, new window).
const newTab = (e: { button: number; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean }) => e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey;
