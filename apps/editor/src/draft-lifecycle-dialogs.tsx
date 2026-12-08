import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import './draft-lifecycle.css';
import { t } from './i18n';
import { folderLabel } from './drafts-view';
import { filenameFromTitle, stemOfFilename, validateExplicitFilename } from './draft-filename.mjs';

export type CreatedDraftResult = {
  slug: string;
  origin: string;
  filename: string;
  folder: string;
  title: string;
  key: string;
  url: string;
};

export type DuplicatedDraftResult = CreatedDraftResult & { sourceSlug: string };

export type RenamedDraftResult = CreatedDraftResult & { oldSlug: string; oldOrigin: string };

export class DraftApiError extends Error {
  code?: string;
  status: number;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function localizedDraftError(error: unknown, fallbackKey: 'draft.err.create' | 'draft.err.rename' | 'draft.err.duplicate'): string {
  if (error instanceof DraftApiError) {
    if (error.code === 'titleEmpty') return t('draft.err.titleEmpty');
    if (error.code === 'invalidFilename') return t('draft.err.invalidFilename');
    if (error.code === 'busy') return t('draft.err.busy');
    if (error.code === 'exists' || error.status === 409) return t('draft.err.exists');
    if (error.code === 'invalidFolder') return t('draft.err.invalidFolder');
    return t(fallbackKey, { error: error.message });
  }
  return t(fallbackKey, { error: error instanceof Error ? error.message : String(error) });
}

async function postDraftAction<T>(endpoint: string, payload: Record<string, unknown>): Promise<T> {
  const r = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    throw new DraftApiError(typeof body?.error === 'string' ? body.error : `HTTP ${r.status}`, r.status, typeof body?.code === 'string' ? body.code : undefined);
  }
  return body as T;
}

export const postCreateDraft = (input: { title: string; folder?: string; filename?: string; useTemplate?: boolean }) =>
  postDraftAction<CreatedDraftResult>('/api/drafts/create', input);

export const postDuplicateDraft = (slug: string) =>
  postDraftAction<DuplicatedDraftResult>('/api/drafts/duplicate', { slug });

export const postRenameDraft = (slug: string, newName: string) =>
  postDraftAction<RenamedDraftResult>('/api/drafts/rename', { slug, newName });

export function CreateDraftDialog({
  folders,
  initialFolder = '',
  onCancel,
  onCreated,
}: {
  folders: string[];
  initialFolder?: string;
  onCancel: () => void;
  onCreated: (created: CreatedDraftResult) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const [title, setTitle] = useState('');
  const [folder, setFolder] = useState(() => (folders.includes(initialFolder) ? initialFolder : (folders[0] ?? '')));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const composing = useRef(false);

  const close = () => { if (!busy) onCancel(); };

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    inputRef.current?.focus();
    return () => { if (d?.open) d.close(); };
  }, []);

  const previewName = filenameFromTitle(title);
  const previewPath = folder ? `${folder}/${previewName}` : previewName;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || composing.current) return;
    const trimmed = title.trim();
    if (!trimmed) {
      setError(t('draft.err.titleEmpty'));
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const created = await postCreateDraft({ title: trimmed, ...(folders.length > 0 ? { folder } : {}) });
      onCreated(created);
    } catch (err) {
      setError(localizedDraftError(err, 'draft.err.create'));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      className="draft-dialog"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => { if (e.target === ref.current) close(); }}
    >
      <form className="draft-dialog-box" onSubmit={e => void submit(e)}>
        <h2 id={titleId}>{t('draft.new.title')}</h2>
        <label className="draft-dialog-field">
          <span>{t('draft.new.titleLabel')}</span>
          <input
            ref={inputRef}
            type="text"
            value={title}
            placeholder={t('draft.new.titlePlaceholder')}
            disabled={busy}
            autoComplete="off"
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onChange={e => { setTitle(e.target.value); if (error) setError(''); }}
          />
        </label>
        {folders.length >= 2 && (
          <label className="draft-dialog-field">
            <span>{t('draft.new.folderLabel')}</span>
            <select value={folder} disabled={busy} onChange={e => setFolder(e.target.value)}>
              {folders.map(f => (
                <option key={f} value={f}>{folderLabel(f)}</option>
              ))}
            </select>
          </label>
        )}
        <p className="draft-dialog-preview" data-testid="create-filename-preview">
          {t('draft.new.filenamePreview', { file: previewPath })}
        </p>
        {error && <p className="draft-dialog-error" role="alert">{error}</p>}
        <div className="draft-dialog-actions">
          <button type="button" className="draft-dialog-cancel" disabled={busy} onClick={close}>
            {t('confirm.cancel')}
          </button>
          <button type="submit" className="draft-dialog-submit" disabled={busy || !title.trim()}>
            {busy ? t('draft.new.creating') : t('draft.new.submit')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function RenameDraftDialog({
  slug,
  currentFilename,
  folder = '',
  beforeRename,
  onCancel,
  onRenamed,
}: {
  slug: string;
  currentFilename: string;
  folder?: string;
  beforeRename?: () => Promise<boolean>;
  onCancel: () => void;
  onRenamed: (renamed: RenamedDraftResult) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const initialStem = stemOfFilename(currentFilename);
  const [name, setName] = useState(initialStem);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const composing = useRef(false);

  const close = () => { if (!busy) onCancel(); };

  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    inputRef.current?.focus();
    inputRef.current?.select();
    return () => { if (d?.open) d.close(); };
  }, []);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy || composing.current) return;
    const checked = validateExplicitFilename(name);
    if (!checked.ok) {
      setError(t('draft.err.invalidFilename'));
      inputRef.current?.focus();
      return;
    }
    setBusy(true);
    setError('');
    try {
      if (beforeRename) {
        const ready = await beforeRename();
        if (!ready) {
          setError(t('draft.err.saveFirst'));
          setBusy(false);
          return;
        }
      }
      const renamed = await postRenameDraft(slug, name);
      onRenamed(renamed);
    } catch (err) {
      setError(localizedDraftError(err, 'draft.err.rename'));
      setBusy(false);
    }
  };

  return (
    <dialog
      ref={ref}
      className="draft-dialog"
      aria-labelledby={titleId}
      aria-busy={busy || undefined}
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => { if (e.target === ref.current) close(); }}
    >
      <form className="draft-dialog-box" onSubmit={e => void submit(e)}>
        <h2 id={titleId}>{t('draft.rename.title')}</h2>
        {folder !== '' && (
          <p className="draft-dialog-hint">{t('draft.rename.folderNote', { folder: folderLabel(folder) })}</p>
        )}
        <label className="draft-dialog-field">
          <span>{t('draft.rename.label')}</span>
          <input
            ref={inputRef}
            type="text"
            value={name}
            disabled={busy}
            autoComplete="off"
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={() => { composing.current = false; }}
            onChange={e => { setName(e.target.value); if (error) setError(''); }}
          />
        </label>
        <p className="draft-dialog-hint">{t('draft.rename.hint')}</p>
        {error && <p className="draft-dialog-error" role="alert">{error}</p>}
        <div className="draft-dialog-actions">
          <button type="button" className="draft-dialog-cancel" disabled={busy} onClick={close}>
            {t('confirm.cancel')}
          </button>
          <button type="submit" className="draft-dialog-submit" disabled={busy || !name.trim()}>
            {busy ? t('draft.rename.busy') : t('draft.rename.submit')}
          </button>
        </div>
      </form>
    </dialog>
  );
}
