import React, { useCallback, useEffect, useState } from 'react';
import {
  AlarmClock,
  ArrowUpRight,
  Bell,
  Calendar,
  Clipboard,
  Copy,
  FileText,
  FolderOpen,
  MapPin,
  MessageSquareText,
  RefreshCw,
  Smartphone,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ChatAttachment, DeviceCapabilityKey, DeviceContextConfig } from '../types/relay';
import {
  captureCapabilityContext,
  clearDeviceFolder,
  clearDeviceNotifications,
  createDeviceCalendarEvent,
  getDeviceCalendarEvents,
  getDeviceLocation,
  getDeviceNotifications,
  getDevicePermissions,
  getDeviceRecentSms,
  getDeviceStatusSnapshot,
  getNativeWatchDiagnostics,
  hasNativeDeviceBridge,
  listDeviceFolderFiles,
  openDeviceNotificationSettings,
  pickDeviceFolder,
  readDeviceClipboard,
  readDeviceFolderFile,
  requestDevicePermission,
  runNativeWatchCheck,
  sendLocalDeviceNotification,
  setDeviceAlarm,
  writeDeviceClipboard,
  type DeviceCalendarEvent,
  type DeviceFileEntry,
  type DeviceLocationSnapshot,
  type DeviceNotificationItem,
  type DevicePermissionStatus,
  type DeviceSmsItem,
  type DeviceStatusSnapshot,
  type NativeWatchDiagnostics,
} from '../services/deviceBridge';
import { formatFileBytes, inferMimeTypeFromName } from '../services/fileTransfer';

interface DeviceHubViewProps {
  contextConfig: DeviceContextConfig;
  onUpdateContextConfig: (next: DeviceContextConfig) => void;
  onSendContextToAgent: (promptText: string, attachments?: ChatAttachment[]) => void;
  onShowToast: (msg: string) => void;
}

function formatTs(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(
    2,
    '0'
  )} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export const DeviceHubView: React.FC<DeviceHubViewProps> = ({
  contextConfig,
  onUpdateContextConfig,
  onSendContextToAgent,
  onShowToast,
}) => {
  const isNative = hasNativeDeviceBridge();

  const [perms, setPerms] = useState<DevicePermissionStatus>({
    time: true,
    clipboard: true,
    calendar: false,
    alarm: isNative,
    notifications: false,
    postNotifications: false,
    sms: false,
    location: false,
    files: false,
    folderLabel: '',
  });

  const [statusSnap, setStatusSnap] = useState<DeviceStatusSnapshot | null>(null);
  const [clipboardText, setClipboardText] = useState<string>('');
  const [calendarEvents, setCalendarEvents] = useState<DeviceCalendarEvent[]>([]);
  const [notifications, setNotifications] = useState<DeviceNotificationItem[]>([]);
  const [smsList, setSmsList] = useState<DeviceSmsItem[]>([]);
  const [locationSnap, setLocationSnap] = useState<DeviceLocationSnapshot | null>(null);
  const [folderFiles, setFolderFiles] = useState<DeviceFileEntry[]>([]);
  const [folderLabel, setFolderLabel] = useState<string>('');

  // Quick Alarm & Calendar inputs
  const [alarmTime, setAlarmTime] = useState('07:30');
  const [alarmLabel, setAlarmLabel] = useState('起床');
  const [eventTitle, setEventTitle] = useState('');
  const [eventTime, setEventTime] = useState('15:00');
  const [loadingKey, setLoadingKey] = useState<string | null>(null);
  const [watchDiag, setWatchDiag] = useState<NativeWatchDiagnostics | null>(null);
  const [watchBusy, setWatchBusy] = useState(false);

  const refreshOverview = useCallback(async () => {
    setLoadingKey('overview');
    try {
      const [p, s] = await Promise.all([getDevicePermissions(), getDeviceStatusSnapshot()]);
      setPerms(p);
      setStatusSnap(s);
      if (p.folderLabel) {
        setFolderLabel(p.folderLabel);
      }
      if (p.notifications && isNative) {
        const res = await getDeviceNotifications(15);
        setNotifications(res.notifications);
      }
      if (p.files && isNative) {
        try {
          const listed = await listDeviceFolderFiles(20);
          setFolderLabel(listed.folderLabel || p.folderLabel || '');
          setFolderFiles(listed.files);
        } catch {
          // ignore if SAF permission expired until user re-picks
        }
      }
    } catch {
      // ignore initial read issues
    } finally {
      setLoadingKey(null);
    }
  }, [isNative]);

  useEffect(() => {
    void refreshOverview();
  }, [refreshOverview]);

  const handleRefreshWatchDiag = useCallback(
    async (runCheck = false) => {
      if (!isNative) return;
      setWatchBusy(true);
      try {
        const res = runCheck ? await runNativeWatchCheck() : await getNativeWatchDiagnostics();
        if (res) setWatchDiag(res);
        else onShowToast('当前 APK 还不支持后台诊断，请安装最新版本');
      } finally {
        setWatchBusy(false);
      }
    },
    [isNative, onShowToast]
  );

  const handleCopyWatchLog = useCallback(async () => {
    const diag = watchDiag ?? (await getNativeWatchDiagnostics());
    if (!diag) {
      onShowToast('暂无后台诊断日志，请先点「立即自检」');
      return;
    }
    setWatchDiag(diag);
    const text = [
      'Relay 后台诊断',
      `生成时间: ${new Date(diag.nowMs).toLocaleString()}`,
      `目标: ${diag.enabled ? '已注册' : '未注册'}`,
      `URL: ${diag.url || '(空)'}`,
      `会话: ${diag.sessionId || '(空)'}`,
      `通知权限: ${diag.notificationsAllowed ? '允许' : '拒绝'}`,
      '',
      diag.log || '(还没有 tick 日志)',
    ].join('\n');
    await writeDeviceClipboard(text, 'Relay 后台诊断');
    onShowToast('后台诊断日志已复制，可直接粘贴发回');
  }, [watchDiag, onShowToast]);

  const handleRequestPerm = async (cap: DeviceCapabilityKey) => {
    setLoadingKey(cap);
    try {
      if (cap === 'notifications') {
        await openDeviceNotificationSettings();
        onShowToast('请在系统设置中勾选开启「Relay 通知感知服务」，返回后刷新状态');
        return;
      }
      const res = await requestDevicePermission(cap);
      setPerms((prev) => ({ ...prev, [cap]: res.granted }));
      onShowToast(res.granted ? '权限已授予' : '未授予权限，可前往系统设置开启');
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '申请权限失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleReadClipboard = async () => {
    setLoadingKey('clipboard');
    try {
      const text = await readDeviceClipboard();
      setClipboardText(text);
      onShowToast(text ? '已读取手机剪贴板' : '剪贴板当前为空');
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取剪贴板失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleLoadCalendar = async () => {
    setLoadingKey('calendar');
    try {
      const events = await getDeviceCalendarEvents(7, 20);
      setCalendarEvents(events);
      setPerms((prev) => ({ ...prev, calendar: true }));
      onShowToast(`已读取未来 7 天共 ${events.length} 条系统日程`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取系统日历失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleAddQuickCalendarEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = eventTitle.trim();
    if (!title) return;
    setLoadingKey('calendar-add');
    try {
      const [hh, mm] = eventTime.split(':').map(Number);
      const start = new Date();
      start.setHours(Number.isNaN(hh) ? 15 : hh, Number.isNaN(mm) ? 0 : mm, 0, 0);
      if (start.getTime() < Date.now() - 5 * 60_000) {
        start.setDate(start.getDate() + 1);
      }
      const res = await createDeviceCalendarEvent({
        title,
        startMs: start.getTime(),
        endMs: start.getTime() + 3600_000,
        reminderMinutes: 15,
      });
      setEventTitle('');
      onShowToast(
        res.mode === 'direct' ? `已写入系统日历：「${title}」` : `已打开系统日历添加「${title}」`
      );
      void handleLoadCalendar();
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '写入日历失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleSetQuickAlarm = async (e: React.FormEvent) => {
    e.preventDefault();
    const [hh, mm] = alarmTime.split(':').map(Number);
    if (Number.isNaN(hh) || Number.isNaN(mm)) return;
    setLoadingKey('alarm');
    try {
      await setDeviceAlarm({
        hour: hh,
        minute: mm,
        message: alarmLabel.trim() || 'Relay 提醒',
        skipUi: true,
      });
      onShowToast(`已创建系统闹钟 ${alarmTime}（${alarmLabel.trim() || 'Relay 提醒'}）`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '设置闹钟失败');
    } finally {
      setLoadingKey(null);
    }
  };


  const handleLoadNotifications = async () => {
    setLoadingKey('notifications');
    try {
      const res = await getDeviceNotifications(25);
      setPerms((prev) => ({ ...prev, notifications: res.enabled }));
      setNotifications(res.notifications);
      if (!res.enabled) {
        onShowToast('尚未开启系统「通知使用权」，请先点击右侧开启');
      } else {
        onShowToast(`已刷新 ${res.notifications.length} 条系统通知`);
      }
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取通知失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleLoadSms = async () => {
    setLoadingKey('sms');
    try {
      const list = await getDeviceRecentSms(15);
      setPerms((prev) => ({ ...prev, sms: true }));
      setSmsList(list);
      onShowToast(`已读取最近 ${list.length} 条短信`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取短信失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleLoadLocation = async () => {
    setLoadingKey('location');
    try {
      const loc = await getDeviceLocation();
      setPerms((prev) => ({ ...prev, location: true }));
      setLocationSnap(loc);
      onShowToast('已更新当前位置');
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '获取定位失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handlePickFolder = async () => {
    setLoadingKey('folder-pick');
    try {
      const res = await pickDeviceFolder();
      if (res.granted) {
        setPerms((prev) => ({ ...prev, files: true, folderLabel: res.folderLabel }));
        setFolderLabel(res.folderLabel || '');
        const listed = await listDeviceFolderFiles(25);
        setFolderLabel(listed.folderLabel || res.folderLabel || '');
        setFolderFiles(listed.files);
        onShowToast(`已绑定指定文件夹：${listed.folderLabel || res.folderLabel || '已授权目录'}`);
      } else {
        onShowToast('未选择文件夹');
      }
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '选择文件夹失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleLoadFolderFiles = async () => {
    setLoadingKey('folder-list');
    try {
      const listed = await listDeviceFolderFiles(25);
      setPerms((prev) => ({ ...prev, files: true, folderLabel: listed.folderLabel }));
      setFolderLabel(listed.folderLabel);
      setFolderFiles(listed.files);
      onShowToast(`已读取指定文件夹共 ${listed.files.length} 项`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取指定文件夹失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleClearFolder = async () => {
    setLoadingKey('folder-clear');
    try {
      await clearDeviceFolder();
      setPerms((prev) => ({ ...prev, files: false, folderLabel: '' }));
      setFolderLabel('');
      setFolderFiles([]);
      onShowToast('已解除指定文件夹绑定');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleSendFolderFileToAgent = async (entry: DeviceFileEntry) => {
    if (entry.isDirectory) return;
    setLoadingKey(`folder-file-${entry.documentId}`);
    try {
      const res = await readDeviceFolderFile({ uri: entry.uri, filename: entry.name });
      const mimeType = res.mimeType || inferMimeTypeFromName(res.name);
      const sizeText = formatFileBytes(res.size || res.bytesRead);
      if (!res.isBinary) {
        const truncNote = res.truncated ? '\n\n[注：文件内容较长，已截断前部内容]' : '';
        onSendContextToAgent(
          `[手机指定文件夹 · ${res.folderLabel || folderLabel || '已授权目录'} · ${res.name}（${sizeText}）]\n${res.content || ''}${truncNote}\n\n请帮我阅读并整理这份文件。`
        );
        return;
      }
      if (!res.base64Data) {
        throw new Error('未能读取文件内容');
      }
      const attachment: ChatAttachment = {
        name: res.name.split('/').pop() || res.name,
        mimeType,
        size: sizeText,
        sizeBytes: res.size || res.bytesRead,
        base64Data: res.base64Data,
        dataUrl:
          mimeType.startsWith('image/') || res.base64Data.length <= 260_000
            ? `data:${mimeType};base64,${res.base64Data}`
            : undefined,
      };
      onSendContextToAgent(
        `我从手机指定文件夹发送了「${res.name}」（${sizeText}），请查看并帮我处理。`,
        [attachment]
      );
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取文件失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const handleSendCapabilityToAgent = async (cap: DeviceCapabilityKey, followUp: string) => {
    setLoadingKey(`send-${cap}`);
    try {
      const snap = await captureCapabilityContext(cap);
      onSendContextToAgent(`${snap.text}\n\n${followUp}`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '采集设备上下文失败');
    } finally {
      setLoadingKey(null);
    }
  };

  const autoContextToggles: {
    key: keyof DeviceContextConfig;
    label: string;
  }[] = [
    { key: 'autoSyncAppState', label: '任务与进度' },
    { key: 'autoAttachFolder', label: '指定文件夹' },
    { key: 'autoAttachTime', label: '时间与电量' },
    { key: 'autoAttachCalendar', label: '系统日程' },
    { key: 'autoAttachClipboard', label: '剪贴板' },
    { key: 'autoAttachLocation', label: '位置' },
    { key: 'autoAttachNotifications', label: '应用通知' },
  ];

  return (
    <div className="space-y-4">
      {/* Live Device Telemetry & Environment Banner */}
      <div className="mac-card rounded-3xl p-4.5">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100">
              <Smartphone className="h-4.5 w-4.5" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">Android</h2>
              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                {isNative ? 'APK' : 'Web'}
              </span>
            </div>
          </div>

          <button
            type="button"
            onClick={() => void refreshOverview()}
            disabled={loadingKey === 'overview'}
            aria-label="刷新"
            className="inline-flex h-9 w-9 items-center justify-center rounded-full border border-stone-200 bg-white text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingKey === 'overview' ? 'animate-spin' : ''}`} />
          </button>
        </div>

        {statusSnap && (
          <div className="mt-4 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            <div className="rounded-2xl bg-[#F8F7F4] px-3 py-2.5 dark:bg-[#0E0F12]">
              <div className="text-[11px] text-zinc-400">本地时间</div>
              <div className="mt-0.5 truncate font-mono-tabular text-xs font-medium text-zinc-900 dark:text-zinc-100">
                {statusSnap.readableTime}
              </div>
            </div>
            <div className="rounded-2xl bg-[#F8F7F4] px-3 py-2.5 dark:bg-[#0E0F12]">
              <div className="text-[11px] text-zinc-400">设备型号</div>
              <div className="mt-0.5 truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                {statusSnap.deviceModel}
              </div>
            </div>
            <div className="rounded-2xl bg-[#F8F7F4] px-3 py-2.5 dark:bg-[#0E0F12]">
              <div className="text-[11px] text-zinc-400">电量状态</div>
              <div className="mt-0.5 font-mono-tabular text-xs font-medium text-zinc-900 dark:text-zinc-100">
                {statusSnap.batteryPercent >= 0
                  ? `${statusSnap.batteryPercent}%${statusSnap.charging ? ' · 充电中' : ''}`
                  : '浏览器环境'}
              </div>
            </div>
            <div className="rounded-2xl bg-[#F8F7F4] px-3 py-2.5 dark:bg-[#0E0F12]">
              <div className="text-[11px] text-zinc-400">网络通道</div>
              <div className="mt-0.5 truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                {statusSnap.networkType}
                {statusSnap.vpnActive ? ' · VPN' : ''}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Auto-Context Injection Toggles */}
      <div className="mac-card rounded-3xl p-4.5 space-y-3">
        <div className="flex items-center gap-2">
          <Sparkles className="h-4 w-4 text-zinc-800 dark:text-zinc-200" />
          <h3 className="text-xs font-semibold text-zinc-700 dark:text-zinc-200">自动感知</h3>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {autoContextToggles.map(({ key, label }) => {
            const active =
              key === 'autoSyncAppState' || key === 'autoAttachFolder'
                ? contextConfig[key] !== false
                : Boolean(contextConfig[key]);
            return (
              <button
                key={key}
                type="button"
                onClick={() =>
                  onUpdateContextConfig({
                    ...contextConfig,
                    [key]: !active,
                  })
                }
                className={`flex min-h-[44px] items-center justify-between gap-2 rounded-2xl border px-3 py-2 text-left transition-all ${
                  active
                    ? 'border-zinc-900/35 bg-zinc-100/70 dark:border-zinc-100/30 dark:bg-zinc-800/70'
                    : 'border-stone-200/80 bg-[#F8F7F4]/70 dark:border-zinc-800 dark:bg-[#0E0F12]/60'
                }`}
              >
                <span className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                  {label}
                </span>
                <span
                  className={`flex h-5 w-8 shrink-0 items-center rounded-full p-0.5 transition-colors ${
                    active ? 'bg-zinc-950 dark:bg-zinc-100 justify-end' : 'bg-stone-300 dark:bg-zinc-700 justify-start'
                  }`}
                >
                  <span className="h-4 w-4 rounded-full bg-white shadow-xs" />
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Capability Grid */}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
        {/* 0. Designated Relay Folder (Direct Silent Read/Write) */}
        <div className="mac-card rounded-3xl p-5 space-y-3.5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-2xl bg-sky-50 text-[#1B6EF3] dark:bg-sky-500/15 dark:text-sky-400">
                <FolderOpen className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">指定文件夹</h3>
                  {perms.files && (
                    <span className="truncate rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-400">
                      {folderLabel || perms.folderLabel || '已授权'}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                  授权后，云端助理可直接静默存文件或读取里面的文件，无需每次弹窗同意；手动保存的云端文件与图片也会优先存到这里。
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handlePickFolder()}
                disabled={loadingKey === 'folder-pick'}
                className="min-h-[34px] rounded-xl bg-[#1B6EF3] px-3 text-xs font-medium text-white hover:bg-blue-600 disabled:opacity-50"
              >
                {perms.files ? '更换文件夹' : '选择文件夹'}
              </button>
              {perms.files && (
                <>
                  <button
                    type="button"
                    onClick={() => void handleLoadFolderFiles()}
                    disabled={loadingKey === 'folder-list'}
                    className="min-h-[34px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
                  >
                    刷新文件
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void handleSendCapabilityToAgent(
                        'files',
                        '这是我手机指定文件夹里的最新文件列表，后续你可以直接通过 read_file 或 save_file 静默读写这个目录。'
                      )
                    }
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
                  >
                    <span>目录发给助理</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleClearFolder()}
                    disabled={loadingKey === 'folder-clear'}
                    aria-label="解除文件夹绑定"
                    className="flex h-8 w-8 items-center justify-center rounded-xl text-zinc-400 hover:bg-stone-100 hover:text-rose-600 dark:hover:bg-zinc-800"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>

          {perms.files ? (
            folderFiles.filter((f) => !f.isDirectory).length > 0 ? (
              <div className="divide-y divide-stone-100 rounded-2xl border border-stone-200/70 bg-[#F8F7F4]/70 dark:divide-zinc-800 dark:border-zinc-800 dark:bg-[#0E0F12]/70">
                {folderFiles
                  .filter((f) => !f.isDirectory)
                  .slice(0, 8)
                  .map((file) => {
                    const busy = loadingKey === `folder-file-${file.documentId}`;
                    return (
                      <div
                        key={file.documentId || file.uri}
                        className="flex items-center justify-between gap-3 px-3.5 py-2.5"
                      >
                        <div className="flex min-w-0 items-center gap-2.5">
                          <FileText className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                          <div className="min-w-0">
                            <div className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                              {file.name}
                            </div>
                            <div className="mt-0.5 font-mono-tabular text-[11px] text-zinc-400">
                              {formatFileBytes(file.size)}
                              {file.lastModified ? ` · ${formatTs(file.lastModified)}` : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleSendFolderFileToAgent(file)}
                          className="shrink-0 rounded-xl border border-stone-200 bg-white px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-stone-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
                        >
                          {busy ? '读取中…' : '发给助理'}
                        </button>
                      </div>
                    );
                  })}
              </div>
            ) : (
              <div className="rounded-2xl bg-[#F8F7F4]/70 px-4 py-3 text-xs text-zinc-400 dark:bg-[#0E0F12]/60">
                指定文件夹当前为空。你可以把要让助理看的文件放进来，或让助理直接把生成的文件/图片保存到这里。
              </div>
            )
          ) : (
            <div className="rounded-2xl bg-[#F8F7F4]/70 px-4 py-3 text-xs text-zinc-400 dark:bg-[#0E0F12]/60">
              建议在手机里新建一个专属文件夹（如 Documents/Relay）并选择授权，一次授权后即可长期免确认读写。
            </div>
          )}
        </div>

        {/* 1. Clipboard */}
        <div className="mac-card rounded-3xl p-5 flex flex-col justify-between space-y-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
                  <Clipboard className="h-4 w-4" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">剪贴板</h3>
              </div>
              <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">●</span>
            </div>

            {clipboardText && (
              <div className="mt-3 rounded-2xl bg-[#F8F7F4] p-3 text-xs leading-relaxed text-zinc-700 line-clamp-3 dark:bg-[#0E0F12] dark:text-zinc-300">
                {clipboardText}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={() => void handleReadClipboard()}
              disabled={loadingKey === 'clipboard'}
              className="min-h-[36px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
            >
              读取剪贴板
            </button>
            <button
              type="button"
              onClick={() =>
                void handleSendCapabilityToAgent(
                  'clipboard',
                  '请帮我整理、翻译或根据这段剪贴板内容提取下一步待办。'
                )
              }
              className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3] dark:hover:bg-blue-600"
            >
              <span>发给助理处理</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 2. System Alarm */}
        <div className="mac-card rounded-3xl p-5 flex flex-col justify-between space-y-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-amber-50 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400">
                  <AlarmClock className="h-4 w-4" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">闹钟</h3>
              </div>
              <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">●</span>
            </div>

            <form onSubmit={(e) => void handleSetQuickAlarm(e)} className="mt-3 flex items-center gap-2">
              <input
                type="time"
                value={alarmTime}
                onChange={(e) => setAlarmTime(e.target.value)}
                aria-label="闹钟时间"
                className="min-h-[38px] rounded-xl border border-stone-200 bg-[#F8F7F4] px-2.5 font-mono-tabular text-xs text-zinc-900 dark:border-zinc-700 dark:bg-[#0E0F12] dark:text-zinc-100"
              />
              <input
                type="text"
                value={alarmLabel}
                onChange={(e) => setAlarmLabel(e.target.value)}
                placeholder="标签"
                className="min-h-[38px] min-w-0 flex-1 rounded-xl border border-stone-200 bg-[#F8F7F4] px-2.5 text-xs text-zinc-900 dark:border-zinc-700 dark:bg-[#0E0F12] dark:text-zinc-100"
              />
              <button
                type="submit"
                className="min-h-[38px] shrink-0 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
              >
                设闹钟
              </button>
            </form>
          </div>

        </div>

        {/* 3. Calendar & Schedule */}
        <div className="mac-card rounded-3xl p-5 space-y-3.5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-emerald-50 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400">
                <Calendar className="h-4 w-4" />
              </div>
              <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">日历</h3>
            </div>
            <div className="flex items-center gap-2">
              {!perms.calendar ? (
                <button
                  type="button"
                  onClick={() => void handleRequestPerm('calendar')}
                  className="min-h-[34px] rounded-xl bg-[#1B6EF3] px-3 text-xs font-medium text-white hover:bg-blue-600"
                >
                  授权日历
                </button>
              ) : (
                <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">已授权</span>
              )}
              <button
                type="button"
                onClick={() => void handleLoadCalendar()}
                className="min-h-[34px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
              >
                读取未来 7 天
              </button>
              <button
                type="button"
                onClick={() =>
                  void handleSendCapabilityToAgent(
                    'calendar',
                    '请结合我未来 7 天的系统日程，帮我梳理重点安排与潜在时间冲突。'
                  )
                }
                className="inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
              >
                <span>发给助理</span>
                <ArrowUpRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <form onSubmit={(e) => void handleAddQuickCalendarEvent(e)} className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={eventTitle}
              onChange={(e) => setEventTitle(e.target.value)}
              placeholder="快速写入系统日程，例如：实验室组会…"
              className="min-h-[38px] min-w-[180px] flex-1 rounded-xl border border-stone-200 bg-[#F8F7F4] px-3 text-xs text-zinc-900 placeholder:text-zinc-400 focus:border-[#1B6EF3] focus:outline-none dark:border-zinc-700 dark:bg-[#0E0F12] dark:text-zinc-100"
            />
            <input
              type="time"
              value={eventTime}
              onChange={(e) => setEventTime(e.target.value)}
              aria-label="日程开始时间"
              className="min-h-[38px] rounded-xl border border-stone-200 bg-[#F8F7F4] px-2.5 font-mono-tabular text-xs text-zinc-900 dark:border-zinc-700 dark:bg-[#0E0F12] dark:text-zinc-100"
            />
            <button
              type="submit"
              disabled={!eventTitle.trim()}
              className="min-h-[38px] rounded-xl border border-stone-200 bg-white px-3.5 text-xs font-medium text-zinc-800 hover:bg-stone-50 disabled:opacity-40 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-100"
            >
              写入系统日历
            </button>
          </form>

          {calendarEvents.length > 0 && (
            <div className="divide-y divide-stone-100 rounded-2xl border border-stone-200/70 bg-[#F8F7F4]/70 dark:divide-zinc-800 dark:border-zinc-800 dark:bg-[#0E0F12]/70">
              {calendarEvents.slice(0, 6).map((ev) => (
                <div key={`${ev.id}-${ev.startMs}`} className="flex items-center justify-between gap-3 px-3.5 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-medium text-zinc-900 dark:text-zinc-100">
                      {ev.title || '（无标题日程）'}
                    </div>
                    <div className="mt-0.5 font-mono-tabular text-[11px] text-zinc-400">
                      {formatTs(ev.startMs)}
                      {ev.location ? ` · ${ev.location}` : ''}
                    </div>
                  </div>
                  <span className="shrink-0 text-[10px] text-zinc-400">{ev.calendarName}</span>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 4. System Notification Listener (Today's Signature Feature) */}
        <div className="mac-card rounded-3xl p-5 space-y-3.5 md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2.5">
              <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-blue-50 text-[#1B6EF3] dark:bg-blue-950/50 dark:text-blue-400">
                <Bell className="h-4 w-4" />
              </div>
              <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">通知</h3>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRequestPerm('postNotifications')}
                className={`min-h-[34px] rounded-xl px-3 text-xs font-medium ${
                  perms.postNotifications
                    ? 'border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400'
                    : 'bg-zinc-950 text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]'
                }`}
              >
                {perms.postNotifications ? '通知栏提醒已开启' : '开启通知栏提醒'}
              </button>
              <button
                type="button"
                onClick={async () => {
                  const res = await sendLocalDeviceNotification({
                    id: `test-${Date.now()}`,
                    title: 'Relay 通知栏提醒',
                    body: '之后的日程、提醒和云端助理更新都会直接发到这里。',
                    channel: 'reminders',
                  });
                  onShowToast(res.detail);
                  if (res.ok) {
                    setPerms((prev) => ({ ...prev, postNotifications: true }));
                  }
                }}
                className="min-h-[34px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
              >
                测试通知栏
              </button>
              <button
                type="button"
                onClick={() => void handleRequestPerm('notifications')}
                className={`min-h-[34px] rounded-xl px-3 text-xs font-medium ${
                  perms.notifications
                    ? 'border border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-400'
                    : 'bg-[#1B6EF3] text-white hover:bg-blue-600'
                }`}
              >
                {perms.notifications ? '通知读取已开启' : '开启通知读取'}
              </button>
              <button
                type="button"
                onClick={() => void handleLoadNotifications()}
                className="min-h-[34px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
              >
                刷新通知
              </button>
              {notifications.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() =>
                      void handleSendCapabilityToAgent(
                        'notifications',
                        '请帮我过滤掉广告和无关提醒，提炼出需要我立即处理或关注的重要通知并列出待办。'
                      )
                    }
                    className="inline-flex min-h-[34px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
                  >
                    <span>汇总给助理</span>
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await clearDeviceNotifications();
                      setNotifications([]);
                      onShowToast('已清空本地通知缓存');
                    }}
                    aria-label="清空通知缓存"
                    className="flex h-8 w-8 items-center justify-center rounded-xl text-zinc-400 hover:bg-stone-100 hover:text-rose-600 dark:hover:bg-zinc-800"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </>
              )}
            </div>
          </div>

          {notifications.length > 0 ? (
            <div className="divide-y divide-stone-100 rounded-2xl border border-stone-200/70 bg-[#F8F7F4]/70 dark:divide-zinc-800 dark:border-zinc-800 dark:bg-[#0E0F12]/70">
              {notifications.slice(0, 6).map((n) => (
                <div key={n.id} className="px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400">
                    <span className="font-medium text-zinc-600 dark:text-zinc-300">{n.appName}</span>
                    <span className="font-mono-tabular">{formatTs(n.timestamp)}</span>
                  </div>
                  <div className="mt-0.5 text-xs font-medium text-zinc-900 dark:text-zinc-100">
                    {n.title}
                  </div>
                  {n.text && (
                    <div className="mt-0.5 line-clamp-2 text-[11px] text-zinc-500 dark:text-zinc-400">
                      {n.text}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-2xl bg-[#F8F7F4]/70 px-4 py-3 text-xs text-zinc-400 dark:bg-[#0E0F12]/60">
              {perms.notifications
                ? '已连接系统通知监听，新收到的第三方应用通知会自动记录在这里。'
                : '开启系统「通知使用权」后，即可像 Today 一样自动捕捉重要微信/航班/快递通知。'}
            </div>
          )}

          <div className="rounded-2xl border border-dashed border-stone-200 bg-white/60 px-3.5 py-3 dark:border-zinc-800 dark:bg-[#12141A]">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                后台通知诊断
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={!isNative || watchBusy}
                  onClick={() => void handleRefreshWatchDiag(true)}
                  className="min-h-[30px] rounded-xl border border-stone-200 bg-white px-2.5 text-[11px] font-medium text-zinc-700 hover:bg-stone-50 disabled:opacity-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
                >
                  {watchBusy ? '自检中…' : '立即自检'}
                </button>
                <button
                  type="button"
                  disabled={!isNative}
                  onClick={() => void handleCopyWatchLog()}
                  className="inline-flex min-h-[30px] items-center gap-1 rounded-xl bg-zinc-950 px-2.5 text-[11px] font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
                >
                  <Copy className="h-3 w-3" />
                  复制日志
                </button>
              </div>
            </div>
            <div className="mt-1.5 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
              {watchDiag
                ? `${watchDiag.enabled ? '目标已注册' : '目标未注册'} · 服务${
                    watchDiag.serviceRunning ? '运行中' : '未运行'
                  } · 通知${watchDiag.notificationsAllowed ? '允许' : '被拒绝'} · 最近检查 ${new Date(
                    watchDiag.nowMs
                  ).toLocaleTimeString()}`
                : isNative
                  ? '锁屏后收不到回复时，点「立即自检」再复现一次，把日志发我定位。'
                  : '后台通知诊断只在 Android APK 内生效。'}
            </div>
            {watchDiag?.log ? (
              <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap rounded-xl bg-stone-100/80 p-2 text-[10px] leading-relaxed text-zinc-600 dark:bg-zinc-900 dark:text-zinc-400">
                {watchDiag.log.split('\n').slice(-6).join('\n')}
              </pre>
            ) : null}
          </div>
        </div>

        {/* 5. SMS Inbox */}
        <div className="mac-card rounded-3xl p-5 flex flex-col justify-between space-y-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-violet-50 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400">
                  <MessageSquareText className="h-4 w-4" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">短信</h3>
              </div>
              {perms.sms && (
                <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">●</span>
              )}
            </div>

            {smsList.length > 0 && (
              <div className="mt-3 space-y-2">
                {smsList.slice(0, 3).map((m) => (
                  <div
                    key={m.id}
                    className="rounded-2xl bg-[#F8F7F4] px-3 py-2 text-xs dark:bg-[#0E0F12]"
                  >
                    <div className="flex items-center justify-between text-[11px] text-zinc-400">
                      <span className="font-medium text-[#1B6EF3] dark:text-blue-400">
                        {m.tag} · {m.address}
                      </span>
                      <span className="font-mono-tabular">{formatTs(m.timestamp)}</span>
                    </div>
                    <p className="mt-1 line-clamp-2 text-[11px] text-zinc-600 dark:text-zinc-300">
                      {m.body}
                    </p>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!perms.sms && (
              <button
                type="button"
                onClick={() => void handleRequestPerm('sms')}
                className="min-h-[36px] rounded-xl bg-[#1B6EF3] px-3 text-xs font-medium text-white hover:bg-blue-600"
              >
                授权短信
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleLoadSms()}
              className="min-h-[36px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
            >
              读取最近短信
            </button>
            <button
              type="button"
              onClick={() =>
                void handleSendCapabilityToAgent(
                  'sms',
                  '请帮我从最近短信里提取重要的取件码、行程班次或账单日期（忽略营销垃圾短信）。'
                )
              }
              className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
            >
              <span>提取要点</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* 6. Geolocation */}
        <div className="mac-card rounded-3xl p-5 flex flex-col justify-between space-y-3.5">
          <div>
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400">
                  <MapPin className="h-4 w-4" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-950 dark:text-zinc-50">定位</h3>
              </div>
              {perms.location && (
                <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">●</span>
              )}
            </div>

            {locationSnap && (
              <div className="mt-3 rounded-2xl bg-[#F8F7F4] p-3 text-xs dark:bg-[#0E0F12]">
                <div className="font-medium text-zinc-900 dark:text-zinc-100">
                  {locationSnap.address ||
                    `${locationSnap.city} ${locationSnap.district}`.trim() ||
                    '已获取坐标'}
                </div>
                <div className="mt-1 font-mono-tabular text-[11px] text-zinc-400">
                  {locationSnap.latitude.toFixed(5)}, {locationSnap.longitude.toFixed(5)} · 精度{' '}
                  {Math.round(locationSnap.accuracy)}m
                </div>
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {!perms.location && (
              <button
                type="button"
                onClick={() => void handleRequestPerm('location')}
                className="min-h-[36px] rounded-xl bg-[#1B6EF3] px-3 text-xs font-medium text-white hover:bg-blue-600"
              >
                授予定位
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleLoadLocation()}
              disabled={loadingKey === 'location'}
              className="min-h-[36px] rounded-xl border border-stone-200 bg-white px-3 text-xs font-medium text-zinc-700 hover:bg-stone-50 dark:border-zinc-700 dark:bg-[#181A20] dark:text-zinc-200"
            >
              {loadingKey === 'location' ? '定位中…' : '获取当前位置'}
            </button>
            <button
              type="button"
              onClick={() =>
                void handleSendCapabilityToAgent(
                  'location',
                  '结合我当前所在位置，帮我查一下附近天气或给出接下来的出行建议。'
                )
              }
              className="inline-flex min-h-[36px] items-center gap-1 rounded-xl bg-zinc-950 px-3 text-xs font-medium text-white hover:bg-zinc-800 dark:bg-[#1B6EF3]"
            >
              <span>结合位置提问</span>
              <ArrowUpRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
