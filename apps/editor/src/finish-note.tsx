// An optional commit message for a GitHub range, folded away under the text so that finishing stays one click.
import { t } from './i18n';
import './finish-push.css';

export function CommitNote({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return <details className="commit-note">
    <summary>{t('commit.note.summary')}</summary>
    <input type="text" value={value} maxLength={500} aria-label={t('commit.note.summary')} placeholder={t('commit.note.placeholder')} onChange={e => onChange(e.target.value)} />
  </details>;
}
