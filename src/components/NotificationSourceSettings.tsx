import { useCallback, useEffect, useRef, useState } from 'react';
import { App as CapacitorApp } from '@capacitor/app';
import { ChevronDown, CloudUpload, RefreshCw, Search, Trash2 } from 'lucide-react';
import {
  clearDeviceNotifications,
  flushEventSync,
  getNotificationSourceSettings,
  getNotificationStorageSummary,
  hasNativeDeviceBridge,
  openDeviceNotificationSettings,
  saveNotificationSourceSettings,
  type NotificationSourceSettings as SourceSettings,
  type NotificationStorageSummary,
} from '../services/deviceBridge';

function formatCapturedTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

function formatAckDelay(occurredAt?: number, ackedAt?: number): string {
  if (!occurredAt || !ackedAt || ackedAt < occurredAt) return '';
  const sec = Math.round((ackedAt - occurredAt) / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  return `${min}m`;
}

function syncStateLabel(state?: string, financeCandidate?: boolean, occurredAt?: number, ackedAt?: number): string {
  if (financeCandidate) return '财务通道';
  if (state === 'pending') return '待同步';
  if (state === 'acked') {
    const delay = formatAckDelay(occurredAt, ackedAt);
    return delay ? `已同步 · ${delay}` : '已同步';
  }
  if (state === 'rejected') return '同步受阻';
  return '仅本地';
}

export function NotificationSourceSettings() {
  const supported = hasNativeDeviceBridge();
  const [settings, setSettings] = useState<SourceSettings | null>(null);
  const [storage, setStorage] = useState<NotificationStorageSummary | null>(null);
  const [showRecent, setShowRecent] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [search, setSearch] = useState('');
  const [pending, setPending] = useState<'read' | 'save' | 'clear' | 'sync' | null>(null);
  const [error, setError] = useState('');
  const busy = useRef(false);

  const loadStorage = useCallback(async () => {
    try {
      setStorage(await getNotificationStorageSummary(20));
    } catch {
      // Keep older APK builds resilient if native summary method is unavailable
    }
  }, []);

  const run = useCallback(async (
    operation: 'read' | 'save' | 'clear' | 'sync',
    request: () => Promise<SourceSettings>,
  ) => {
    if (busy.current) return;
    busy.current = true;
    setPending(operation);
    setError('');
    try {
      setSettings(await request());
      await loadStorage();
    } catch {
      setError(
        operation === 'save'
          ? '保存失败，请重试。'
          : operation === 'clear'
            ? '清空本地通知失败，请重试。'
            : operation === 'sync'
              ? '上传待同步事件失败，请检查服务器地址与网络。'
              : '读取通知来源失败，请刷新重试。',
      );
    } finally {
      busy.current = false;
      setPending(null);
    }
  }, [loadStorage]);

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

  const handleClearLocal = () => {
    if (!confirmClear) {
      setConfirmClear(true);
      return;
    }
    setConfirmClear(false);
    void run('clear', async () => {
      await clearDeviceNotifications();
      return getNotificationSourceSettings();
    });
  };

  const handleSyncNow = () => {
    setConfirmClear(false);
    void run('sync', async () => {
      const nextSummary = await flushEventSync((storage?.rejectedCount ?? 0) > 0, 20);
      setStorage(nextSummary);
      return getNotificationSourceSettings();
    });
  };

  const query = search.trim().toLowerCase();
  const selected = new Set(settings?.selectedPackages);
  const sources = (settings?.sources ?? [])
    .filter(({ appName, packageName }) => appName.toLowerCase().includes(query) || packageName.toLowerCase().includes(query))
    .sort((a, b) => a.appName.localeCompare(b.appName, 'zh-CN') || a.packageName.localeCompare(b.packageName));

  return (
    <div className="space-y-3.5 text-base">
      <div className="text-[var(--relay-text-muted)]">
        手机通知自动脱敏后持久留存在本机数据库（保留 14 天）；勾选的应用将标记为待同步队列。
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
            <div id="pause-notifications-hint" className="text-sm text-[var(--relay-text-muted)]">暂停时保留已选应用与本地留存</div>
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

      {storage && <section aria-labelledby="notification-storage-heading" className="muse-card rounded-[15px] p-4 space-y-2.5">
        <div className="flex min-h-11 items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => setShowRecent(prev => !prev)}
            aria-expanded={showRecent}
            className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-2 text-left"
          >
            <div className="min-w-0">
              <h3 id="notification-storage-heading" className="font-semibold">本地留存与同步</h3>
              <div className="mt-0.5 text-sm text-[var(--relay-text-muted)] tabular-nums">
                已存 {storage.totalCount} 条 · 已同步 {storage.ackedCount} · 待同步 {storage.pendingCount}
                {(storage.rejectedCount ?? 0) > 0 ? ` · 受阻 ${storage.rejectedCount}` : ''}
              </div>
            </div>
            <ChevronDown
              aria-hidden="true"
              className={`h-4 w-4 shrink-0 text-[var(--relay-text-muted)] transition-transform duration-150 ${showRecent ? 'rotate-180' : ''}`}
            />
          </button>
          <div className="flex shrink-0 items-center gap-1">
            {storage.serverConfigured && (storage.pendingCount > 0 || (storage.rejectedCount ?? 0) > 0) && (
              <button
                type="button"
                disabled={pending !== null}
                onClick={handleSyncNow}
                className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[15px] px-2.5 text-sm font-medium text-[var(--accent-primary)] hover:bg-[var(--relay-tile-hover)] disabled:opacity-50 whitespace-nowrap"
              >
                <CloudUpload aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{pending === 'sync' ? '同步中' : '立即同步'}</span>
              </button>
            )}
            {storage.totalCount > 0 && (
              <button
                type="button"
                disabled={pending !== null}
                onClick={handleClearLocal}
                className="inline-flex min-h-11 shrink-0 items-center gap-1 rounded-[15px] px-2.5 text-sm text-[var(--relay-text-muted)] hover:bg-[var(--relay-tile-hover)] disabled:opacity-50 whitespace-nowrap"
              >
                <Trash2 aria-hidden="true" className="h-3.5 w-3.5" />
                <span>{confirmClear ? '确认清空' : '清空'}</span>
              </button>
            )}
          </div>
        </div>

        {storage.lastError && (
          <div className="text-xs text-red-700 dark:text-red-400 break-words">
            最近同步提示：{storage.lastError}
          </div>
        )}

        {showRecent && (
          storage.recentEvents.length > 0 ? (
            <ul className="divide-y divide-[var(--relay-tile-border)] border-t border-[var(--relay-tile-border)] pt-1">
              {storage.recentEvents.map(item => (
                <li key={item.eventId || item.id} className="py-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-2 text-xs text-[var(--relay-text-muted)] tabular-nums">
                    <span className="truncate font-medium text-[var(--relay-text)]">{item.appName || item.packageName}</span>
                    <span className="shrink-0 whitespace-nowrap">
                      {formatCapturedTime(item.occurredAt || item.timestamp)} · {syncStateLabel(item.syncState, item.financeCandidate, item.occurredAt, item.ackedAt)}
                    </span>
                  </div>
                  <div className="text-sm leading-snug text-[var(--relay-text-muted)] break-words">
                    {item.financeCandidate
                      ? '支付类通知已隔离至本地财务解析通道'
                      : [item.title, item.text].filter(Boolean).join(' · ') || '（无正文）'}
                  </div>
                </li>
              ))}
            </ul>
          ) : (
            <div className="border-t border-[var(--relay-tile-border)] pt-2.5 text-sm text-[var(--relay-text-muted)]">
              暂无本地留存通知。收到新通知后会自动落盘并显示在这里。
            </div>
          )
        )}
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
              onClick={() => {
                setConfirmClear(false);
                void refresh();
              }}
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
