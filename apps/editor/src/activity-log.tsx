// Desktop only: where the local activation log is, so a tester can hand the file over. In the app the button shows it
// in Finder or Explorer; in a browser (or if that fails) it shows the path to copy.
import { useState } from 'react';
import { t } from './i18n';

type Desktop = { revealActivityLog?: () => Promise<boolean> };
type Info = { path: string; eventCount: number };

export default function ActivityLog() {
  const [info, setInfo] = useState<Info | null>(null);
  const [failed, setFailed] = useState(false);
  const [copied, setCopied] = useState(false);
  const open = async () => {
    setFailed(false); setCopied(false);
    const reveal = (window as unknown as { bragiDesktop?: Desktop }).bragiDesktop?.revealActivityLog;
    if (reveal && await reveal().catch(() => false)) { setInfo(null); return; }
    try {
      const r = await fetch('/api/activity/info');
      if (!r.ok) throw new Error();
      setInfo(await r.json());
    } catch { setInfo(null); setFailed(true); }
  };
  const copy = async (path: string) => {
    // Without clipboard access the path stays on screen to select by hand.
    try { await navigator.clipboard.writeText(path); setCopied(true); } catch { setCopied(false); }
  };
  return <div className="dash-activity" data-testid="activity-log">
    <button type="button" className="dash-activity-open" onClick={() => void open()}>{t('activity.open')}</button>
    {failed && <p role="alert">{t('activity.failed')}</p>}
    {info && <div className="dash-activity-info">
      <p>{t('activity.note')}</p>
      <p><code data-testid="activity-path">{info.path}</code></p>
      <p><span>{t('activity.count', { n: info.eventCount })}</span><button type="button" onClick={() => void copy(info.path)}>{t(copied ? 'activity.copied' : 'activity.copy')}</button></p>
    </div>}
  </div>;
}
