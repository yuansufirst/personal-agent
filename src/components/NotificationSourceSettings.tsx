import { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { RefreshCw, Search } from 'lucide-react';
import {
  getNotificationSourceSettings,
  hasNativeDeviceBridge,
  openDeviceNotificationSettings,
  saveNotificationSourceSettings,
  type NotificationSourceSettings as SourceSettings,
} from '../services/deviceBridge';

export function NotificationSourceSettings() {
  const supported = hasNativeDeviceBridge();
  const [settings, setSettings] = useState<SourceSettings | null>(null);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<'read' | 'save' | null>(null);
  const [error, setError] = useState('');
  const busy = useRef(false);

  const run = useCallback(async (
    operation: 'read' | 'save',
    request: () => Promise<SourceSettings>,
  ) => {
    if (busy.current) return;
    busy.current = true;
    setPending(operation);
    setError('');
    try {
      setSettings(await request());
    } catch {
      setError(operation === 'save' ? '保存失败，请重试。' : '读取通知来源失败，请刷新重试。');
    } finally {
      busy.current = false;
      setPending(null);
    }
  }, []);

  const refresh = useCallback(() => run('read', getNotificationSourceSettings), [run]);

  useEffect(() => {
    if (!supported) return;
    void refresh();
    const listener = CapacitorApp.addListener('resume', () => void refresh()).catch(() => null);
    return () => { void listener.then(handle => handle?.remove()).catch(() => undefined); };
  }, [refresh, supported]);

  if (!supported) {
    return <div className="muse-card rounded-[15px] px-4 py-3.5 text-base text-[var(--relay-text-muted)]">
      请在 Android 版 Relay 中查看和设置手机的通知来源。
    </div>;
  }

  const save = (paused: boolean, selectedPackages: string[]) => {
    void run('save', () => saveNotificationSourceSettings({ paused, selectedPackages }));
  };

  const query = search.trim().toLowerCase();
  const selected = new Set(settings?.selectedPackages);
  const sources = (settings?.sources ?? [])
    .filter(({ appName, packageName }) => appName.toLowerCase().includes(query) || packageName.toLowerCase().includes(query))
    .sort((a, b) => a.appName.localeCompare(b.appName, 'zh-CN') || a.packageName.localeCompare(b.packageName));

  return (
    <div className="space-y-3.5 text-base">
      <div className="text-[var(--relay-text-muted)]">
        选择日后允许后台同步的应用。当前仅保存设置，后台同步待接入。
      </div>

      {settings && <section className="muse-card divide-y divide-[var(--relay-tile-border)] rounded-[15px] px-4">
        <div className="flex min-h-14 items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium">通知使用权</div>
            <div className="text-sm text-[var(--relay-text-muted)]">{settings.notificationAccess ? '已开启' : '未开启'}</div>
          </div>
          <button
            type="button"
            className="min-h-11 shrink-0 rounded-[15px] px-2.5 text-sm font-medium text-[var(--accent-primary)] hover:bg-[var(--relay-tile-hover)] disabled:opacity-50"
            disabled={pending !== null}
            onClick={async () => {
              setError('');
              try { await openDeviceNotificationSettings(); }
              catch { setError('无法打开系统设置，请在 Android 设置中搜索「通知使用权」。'); }
            }}
          >系统设置</button>
        </div>
        <label className="flex min-h-14 items-center justify-between gap-3 py-2.5">
          <div>
            <div className="font-medium">暂停通知同步</div>
            <div id="pause-notifications-hint" className="text-sm text-[var(--relay-text-muted)]">暂停时保留已选应用</div>
          </div>
          <span className="relative inline-flex shrink-0 items-center">
            <input
              type="checkbox"
              role="switch"
              aria-label="暂停通知同步"
              aria-describedby="pause-notifications-hint"
              checked={settings.paused}
              disabled={pending !== null}
              className="peer absolute inset-0 z-10 h-full w-full cursor-pointer opacity-0 disabled:cursor-default"
              onChange={event => save(event.target.checked, settings.selectedPackages)}
            />
            <span aria-hidden="true" className="h-6 w-11 rounded-full bg-zinc-300 transition-colors peer-checked:bg-[var(--accent-primary)] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-disabled:opacity-50 dark:bg-zinc-600" />
            <span aria-hidden="true" className="pointer-events-none absolute left-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-5 peer-disabled:opacity-70" />
          </span>
        </label>
      </section>}

      <section aria-labelledby="notification-sources-heading" aria-busy={pending !== null} className="muse-card space-y-2 rounded-[15px] p-4">
        <div className="flex min-h-9 items-center justify-between gap-2">
          <h3 id="notification-sources-heading" className="font-semibold">通知来源</h3>
          <div className="flex items-center gap-1">
            {settings && selected.size > 0 && <button
              type="button"
              disabled={pending !== null}
              onClick={() => save(settings.paused, [])}
              className="min-h-11 rounded-[15px] px-2 text-sm text-[var(--relay-text-muted)] hover:bg-[var(--relay-tile-hover)] disabled:opacity-50"
            >全部取消</button>}
            <button
              type="button"
              aria-label="刷新通知来源"
              disabled={pending !== null}
              onClick={() => void refresh()}
              className="grid h-11 w-11 place-items-center rounded-[15px] text-[var(--relay-text-muted)] hover:bg-[var(--relay-tile-hover)] disabled:opacity-50"
            ><RefreshCw aria-hidden="true" className={`h-4 w-4${pending === 'read' ? ' animate-spin' : ''}`} /></button>
          </div>
        </div>
        {settings && (settings.sources.length > 0 ? <>
          <div className="flex items-center gap-2 rounded-[15px] bg-[var(--relay-bg)] px-3">
            <Search aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--relay-text-muted)]" />
            <input
              type="search"
              aria-label="搜索应用或包名"
              placeholder="搜索应用或包名"
              value={search}
              onChange={event => setSearch(event.target.value)}
              className="min-h-11 min-w-0 flex-1 bg-transparent text-base placeholder:text-[var(--relay-text-muted)]"
            />
          </div>
          <div aria-live="polite" className="text-sm text-[var(--relay-text-muted)]">已选 {selected.size} 个应用</div>
          {sources.length ? <ul className="divide-y divide-[var(--relay-tile-border)]">
            {sources.map(({ packageName, appName }) => <li key={packageName}>
              <label className="flex min-h-12 items-center justify-between gap-3 py-2">
                <span className="min-w-0">
                  <span className="block break-words">{appName}</span>
                  {appName !== packageName && <span className="block break-all text-sm text-[var(--relay-text-muted)]">{packageName}</span>}
                </span>
                <input
                  type="checkbox"
                  checked={selected.has(packageName)}
                  disabled={pending !== null}
                  className="h-5 w-5 shrink-0 accent-[var(--accent-primary)] dark:[color-scheme:dark]"
                  onChange={event => save(settings.paused, event.target.checked
                    ? [...settings.selectedPackages, packageName]
                    : settings.selectedPackages.filter(item => item !== packageName))}
                />
              </label>
            </li>)}
          </ul> : <div className="py-2 text-[var(--relay-text-muted)]">没有匹配的应用。</div>}
        </> : <div className="space-y-1 pb-1">
          <div>还没有发现通知来源</div>
          <div className="text-sm text-[var(--relay-text-muted)]">{settings.notificationAccess
            ? '收到其他应用的新通知后，点刷新查看。'
            : '开启通知使用权后，收到其他应用的新通知即可发现来源。'}</div>
        </div>)}
        {!settings && pending && <div role="status" className="text-[var(--relay-text-muted)]">正在读取通知来源…</div>}
      </section>

      {error && <div role="alert" className="px-1 text-sm text-red-700 dark:text-red-400">{error}</div>}
    </div>
  );
}
