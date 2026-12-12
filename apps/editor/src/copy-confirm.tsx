import ConfirmDialog from './confirm-dialog';
import { t } from './i18n';
import type { CopyCatalog, CopyPlanResponse } from './copy-client';

function formatDisplayText(value: string | null): string {
  if (value === null || value === '') return '—';
  return value;
}

export default function CopyConfirm({
  catalog,
  plan,
  screenLabel,
  busy,
  error,
  onCancel,
  onConfirm,
}: {
  catalog: CopyCatalog;
  plan: CopyPlanResponse;
  screenLabel: string | null;
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const isSnapshot = catalog.adapter === 'snapshot';
  const count = plan.changed_count;
  const patchCount = plan.patch_count ?? count;
  const title = t(isSnapshot ? 'copy.confirm.titleWebhook' : 'copy.confirm.titlePr', { n: count });
  const lead = screenLabel
    ? t('copy.confirm.leadScreen', { catalog: catalog.label, screen: screenLabel })
    : t('copy.confirm.leadCatalog', { catalog: catalog.label });
  const confirmLabel = t(isSnapshot ? 'copy.confirm.submitWebhook' : 'copy.confirm.submitPr', { n: count });

  const fileLabel = (() => {
    const first = catalog.entries[0]?.sourceRef;
    return first && 'file' in first ? first.file : null;
  })();

  const baseLabel = catalog.base.kind === 'file'
    ? [catalog.base.branch, catalog.base.git_sha?.slice(0, 7)].filter(Boolean).join(' ')
    : catalog.base.repo_sha.slice(0, 7);

  return (
    <ConfirmDialog
      className="copy-confirm"
      title={title}
      confirm={confirmLabel}
      cancel={t('copy.confirm.cancel')}
      busy={busy}
      onCancel={onCancel}
      onConfirm={onConfirm}
    >
      <p className="cp-confirm-lead">{lead}</p>
      <ul className="cp-changes">
        {plan.changes.map(ch => {
          const warn = ch.check?.warnings?.[0]?.message ?? null;
          return (
            <li key={`${ch.entry_id}:${ch.locale}:${ch.form ?? ''}`}>
              <span className="cp-was">
                <span className="sr-only">{t('copy.confirm.beforeSr')}</span>
                {formatDisplayText(ch.before)}
              </span>
              <p className="cp-changes-now">{ch.after}</p>
              {warn && <p className="cp-changes-note">{warn}</p>}
            </li>
          );
        })}
      </ul>
      <details className="cp-confirm-details">
        <summary>{t(isSnapshot ? 'copy.confirm.detailsWebhook' : 'copy.confirm.detailsPr')}</summary>
        <div className="cp-confirm-details-body">
          <p>{isSnapshot ? t('copy.confirm.detailsWebhookBody') : t('copy.confirm.detailsPrBody', { n: patchCount })}</p>
          {fileLabel && <p className="cp-mono">{t('copy.confirm.detailsFile', { file: fileLabel })}</p>}
          {baseLabel && <p className="cp-mono">{t('copy.confirm.detailsPrBase', { base: baseLabel })}</p>}
        </div>
      </details>
      <p className="cp-confirm-promise">
        {t(isSnapshot ? 'copy.confirm.promiseWebhook' : 'copy.confirm.promisePr', { n: count })}
      </p>
      {plan.warning_count > 0 && (
        <p className="cp-confirm-warn">{t('copy.confirm.warningsNote', { n: plan.warning_count })}</p>
      )}
      {error && (
        <p className="cp-confirm-error" role="alert">{error}</p>
      )}
    </ConfirmDialog>
  );
}
