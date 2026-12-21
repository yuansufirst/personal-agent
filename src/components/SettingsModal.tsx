import React, { useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import {
  ArrowLeft,
  Bell,
  Camera,
  Check,
  ChevronRight,
  Link2,
  Loader2,
  MessagesSquare,
  Moon,
  Smartphone,
  Sun,
  X,
} from 'lucide-react';
import type { AgentProfile, ConnectionConfig } from '../types/relay';
import { AVATAR_PRESETS, resolveAvatarSrc } from '../services/avatarPresets';
import type { DeliveryReceiptQueue, DeliveryReceiptStatus } from '../services/deliveryReceipts';
import { NotificationSourceSettings } from './NotificationSourceSettings';

interface SettingsModalProps {
  open: boolean;
  profile: AgentProfile;
  darkMode: boolean;
  config: ConnectionConfig;
  sessionId: string;
  sessionBusy: boolean;
  deliveryReceipts?: DeliveryReceiptQueue | null;
  onRetryDeliveryReceipts?: () => Promise<void>;
  onBindSession: (id: string) => Promise<boolean>;
  onClose: () => void;
  onUpdateProfile: (next: AgentProfile) => void;
  onToggleDarkMode: (dark: boolean) => void;
  onOpenConnection: () => void;
  onOpenDeviceHub: () => void;
  onShowToast: (msg: string) => void;
}

async function compressSquareAvatar(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('解析图片失败'));
      img.onload = () => {
        const size = 256;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          resolve(String(reader.result || ''));
          return;
        }
        const minSide = Math.min(img.width, img.height);
        const sx = (img.width - minSide) / 2;
        const sy = (img.height - minSide) / 2;
        ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, size, size);
        resolve(canvas.toDataURL('image/jpeg', 0.85));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  profile,
  darkMode,
  config,
  sessionId,
  sessionBusy,
  deliveryReceipts,
  onRetryDeliveryReceipts,
  onBindSession,
  onClose,
  onUpdateProfile,
  onToggleDarkMode,
  onOpenConnection,
  onOpenDeviceHub,
  onShowToast,
}) => {
  const [nameDraft, setNameDraft] = useState(profile.name);
  const [subtitleDraft, setSubtitleDraft] = useState(profile.subtitle);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [sessionDraft, setSessionDraft] = useState('');
  const [switchingSession, setSwitchingSession] = useState(false);
  const [receiptStatus, setReceiptStatus] = useState<DeliveryReceiptStatus | null>(null);
  const [retryingReceipts, setRetryingReceipts] = useState(false);
  const [showNotificationSources, setShowNotificationSources] = useState(false);
  React.useEffect(() => {
    if (!open) return;
    const read = () => {
      const next = deliveryReceipts?.getStatus() || null;
      setReceiptStatus((prev) => {
        if (prev === next) return prev;
        if (
          prev &&
          next &&
          prev.confirmedCount === next.confirmedCount &&
          prev.pendingCount === next.pendingCount &&
          prev.lastError === next.lastError &&
          prev.lastConfirmed?.turnId === next.lastConfirmed?.turnId &&
          prev.lastConfirmed?.at === next.lastConfirmed?.at
        ) {
          return prev;
        }
        return next;
      });
    };
    read();
    const timer = window.setInterval(read, 1000);
    return () => window.clearInterval(timer);
  }, [open, deliveryReceipts]);

  React.useEffect(() => {
    if (open) {
      setNameDraft((prev) => (prev === profile.name ? prev : profile.name));
      setSubtitleDraft((prev) => (prev === profile.subtitle ? prev : profile.subtitle));
      setSessionDraft((prev) => (prev === '' ? prev : ''));
    }
  }, [open, profile.name, profile.subtitle]);

  React.useEffect(() => {
    if (!open) setShowNotificationSources((prev) => (prev ? false : prev));
  }, [open]);

  const currentAvatarSrc = resolveAvatarSrc(profile);

  const handleSaveName = () => {
    const cleanName = nameDraft.trim() || 'Relay';
    const cleanSubtitle = subtitleDraft.trim() || '私人 AI 助理';
    if (cleanName !== profile.name || cleanSubtitle !== profile.subtitle) {
      onUpdateProfile({
        ...profile,
        name: cleanName,
        subtitle: cleanSubtitle,
      });
      onShowToast('已更新助理名称与简介');
    }
  };

  const handleUploadAvatar = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const dataUrl = await compressSquareAvatar(file);
      onUpdateProfile({
        ...profile,
        avatarId: 'custom',
        customAvatarUrl: dataUrl,
      });
      onShowToast('已更换自定义助理头像');
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '上传头像失败');
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.14 }}
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/45 sm:items-center sm:p-4 dark:bg-black/65"
          onClick={onClose}
        >
          <motion.div
            initial={{ opacity: 0, y: 18 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 14 }}
            transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
            onClick={(e) => e.stopPropagation()}
            className="board-backdrop flex max-h-[88vh] w-full max-w-md flex-col overflow-hidden rounded-t-[28px] border border-[var(--relay-tile-border)] text-[var(--relay-text)] will-change-transform sm:rounded-[28px]"
          >
            <div className="mx-auto mt-2.5 h-1 w-10 shrink-0 rounded-full bg-black/15 dark:bg-white/20 sm:hidden" />

            {/* Clean Header */}
            <div className="flex items-center justify-between border-b border-[var(--relay-tile-border)] px-5 py-3.5">
              <div className="flex items-center gap-2">
                {showNotificationSources && <button
                  type="button"
                  data-relay-overlay-close
                  onClick={() => setShowNotificationSources(false)}
                  aria-label="返回设置"
                  className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--relay-text-muted)] hover:bg-black/[0.05] dark:hover:bg-white/10"
                ><ArrowLeft className="h-4 w-4" /></button>}
                <h2 className="text-[15px] font-semibold tracking-tight text-[var(--relay-text)]">
                  {showNotificationSources ? '通知感知' : '设置'}
                </h2>
              </div>
              <button
                type="button"
                onClick={onClose}
                aria-label="关闭设置"
                className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--relay-text-muted)] transition-colors hover:bg-black/[0.05] hover:text-[var(--relay-text)] dark:hover:bg-white/10"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {showNotificationSources ? <div key="notification-sources" className="flex-1 overflow-y-auto px-4 py-4">
              <NotificationSourceSettings />
            </div> : <div key="settings" className="flex-1 overflow-y-auto px-4 py-4 space-y-3.5">
              {/* Profile Card */}
              <section className="muse-card p-4 space-y-3.5">
                <div className="flex items-center gap-3.5">
                  <div className="relative shrink-0">
                    <img
                      src={currentAvatarSrc}
                      alt={profile.name}
                      decoding="async"
                      className="h-14 w-14 rounded-full object-cover ring-2 ring-black/[0.06] dark:ring-white/20"
                    />
                    <input
                      ref={fileInputRef}
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => void handleUploadAvatar(e)}
                    />
                    <button
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      aria-label="上传自定义头像"
                      className="absolute -right-1 -bottom-1 flex h-6 w-6 items-center justify-center rounded-full bg-zinc-900 text-white shadow-md transition-transform hover:scale-105 dark:bg-white dark:text-zinc-950"
                    >
                      <Camera className="h-3 w-3" />
                    </button>
                  </div>

                  <div className="min-w-0 flex-1 space-y-2">
                    <input
                      type="text"
                      value={nameDraft}
                      onChange={(e) => setNameDraft(e.target.value)}
                      onBlur={handleSaveName}
                      onKeyDown={(e) => e.key === 'Enter' && handleSaveName()}
                      placeholder="助理名称"
                      className="min-h-[38px] w-full rounded-xl border border-black/[0.09] bg-zinc-50 px-3 py-1.5 text-sm font-medium text-[var(--relay-text)] focus:border-blue-500/60 focus:bg-white focus:outline-none dark:border-white/12 dark:bg-zinc-900 dark:focus:bg-zinc-900"
                    />
                    <input
                      type="text"
                      value={subtitleDraft}
                      onChange={(e) => setSubtitleDraft(e.target.value)}
                      onBlur={handleSaveName}
                      onKeyDown={(e) => e.key === 'Enter' && handleSaveName()}
                      placeholder="简介"
                      className="min-h-[34px] w-full rounded-xl border border-black/[0.08] bg-zinc-50 px-3 py-1 text-xs text-[var(--relay-text-muted)] focus:border-blue-500/60 focus:bg-white focus:outline-none dark:border-white/10 dark:bg-zinc-900 dark:focus:bg-zinc-900"
                    />
                  </div>
                </div>

                {/* 4 Avatar Preset Buttons */}
                <div className="grid grid-cols-4 gap-2">
                  {AVATAR_PRESETS.map((preset) => {
                    const selected = profile.avatarId === preset.id;
                    return (
                      <button
                        key={preset.id}
                        type="button"
                        onClick={() => {
                          onUpdateProfile({ ...profile, avatarId: preset.id });
                          onShowToast(`已切换为「${preset.label}」头像`);
                        }}
                        className={`flex flex-col items-center gap-1.5 rounded-2xl border p-2 transition-all active:scale-95 ${
                          selected
                            ? 'border-blue-500/45 bg-blue-50/70 shadow-xs dark:border-blue-400/50 dark:bg-blue-950/35'
                            : 'border-black/[0.06] bg-zinc-50/80 hover:bg-zinc-100/80 dark:border-white/10 dark:bg-zinc-900/70 dark:hover:bg-zinc-800/80'
                        }`}
                      >
                        <div className="relative">
                          <img
                            src={preset.src}
                            alt={preset.label}
                            decoding="async"
                            className="h-9 w-9 rounded-full object-cover"
                          />
                          {selected && (
                            <span className="absolute -right-0.5 -bottom-0.5 flex h-4 w-4 items-center justify-center rounded-full bg-blue-600 text-white shadow-xs">
                              <Check className="h-2.5 w-2.5" />
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] font-medium text-[var(--relay-text-muted)]">
                          {preset.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              {/* Appearance 2-Card Pair */}
              <div className="grid grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => onToggleDarkMode(false)}
                  className={`mini-tile flex min-h-[74px] flex-col items-center justify-center gap-1.5 rounded-[20px] p-3 text-xs font-medium transition-all active:scale-95 ${
                    !darkMode
                      ? 'mini-tile-active text-[var(--relay-text)]'
                      : 'text-[var(--relay-text-muted)]'
                  }`}
                >
                  <Sun className="h-5 w-5 text-[var(--accent-amber)]" />
                  <span>浅色纯白</span>
                </button>
                <button
                  type="button"
                  onClick={() => onToggleDarkMode(true)}
                  className={`mini-tile flex min-h-[74px] flex-col items-center justify-center gap-1.5 rounded-[20px] p-3 text-xs font-medium transition-all active:scale-95 ${
                    darkMode
                      ? 'mini-tile-active text-[var(--relay-text)]'
                      : 'text-[var(--relay-text-muted)]'
                  }`}
                >
                  <Moon className="h-5 w-5 text-[var(--accent-indigo)]" />
                  <span>深色模式</span>
                </button>
              </div>

              {/* Channel & Device Capability Cards */}
              {config.mode === 'dsh-bridge' && receiptStatus && <section className="muse-card space-y-2 p-4 text-xs" aria-label="消息接收回执">
                <div className="flex items-center justify-between gap-3"><h3 className="text-sm font-semibold">消息接收回执</h3><button type="button" disabled={retryingReceipts} className="text-[var(--relay-text-muted)] disabled:opacity-40" onClick={async () => {
                  setRetryingReceipts(true);
                  try { await onRetryDeliveryReceipts?.(); const next=deliveryReceipts?.getStatus(); setReceiptStatus(next || null); onShowToast(next?.pendingCount ? `仍有 ${next.pendingCount} 条回执待确认，请查看失败原因` : '已完成回执补查'); }
                  catch { onShowToast('回执补查失败，请检查连接'); }
                  finally { setRetryingReceipts(false); }
                }}>{retryingReceipts ? '正在检查…' : '补查并重试'}</button></div>
                <p className="text-[var(--relay-text-muted)]">服务器已确认 {receiptStatus.confirmedCount} 条 · 待确认 {receiptStatus.pendingCount} 条</p>
                {receiptStatus.lastConfirmed && <p className="text-[var(--relay-text-muted)]">最近确认：回合 {receiptStatus.lastConfirmed.turnId} · {new Date(receiptStatus.lastConfirmed.at).toLocaleTimeString('zh-CN',{hour12:false})}</p>}
                {receiptStatus.lastError && <p className="break-all text-[var(--relay-text-muted)]" role="status">{receiptStatus.lastError}</p>}
              </section>}
              <form className="muse-card space-y-3 p-4" onSubmit={async (event) => {
                event.preventDefault();
                if (switchingSession || sessionBusy || !sessionDraft.trim()) return;
                setSwitchingSession(true);
                try { if (await onBindSession(sessionDraft)) onClose(); }
                finally { setSwitchingSession(false); }
              }}>
                <label htmlFor="settings-session-id" className="flex items-center gap-2 text-sm font-semibold"><MessagesSquare className="h-5 w-5"/>选择会话</label>
                {sessionId && <div className="break-all text-xs text-[var(--relay-text-muted)]">当前：{sessionId}</div>}
                <div className="flex gap-2">
                  <input id="settings-session-id" value={sessionDraft} onChange={event=>setSessionDraft(event.target.value)} placeholder="粘贴 Session ID" autoCapitalize="none" autoCorrect="off" spellCheck={false} disabled={switchingSession || config.mode !== 'dsh-bridge'} className="min-w-0 flex-1 rounded-xl bg-[var(--relay-bg)] px-3 py-2.5 text-sm outline-none"/>
                  <button type="submit" disabled={sessionBusy || switchingSession || !sessionDraft.trim() || config.mode !== 'dsh-bridge'} className="rounded-xl bg-zinc-800 px-4 text-sm text-white disabled:opacity-40">{switchingSession ? <Loader2 className="h-4 w-4 animate-spin"/> : '切换'}</button>
                </div>
                {config.mode !== 'dsh-bridge' ? <p className="text-xs text-[var(--relay-text-muted)]">先在下方配置云端 Agent 通道。</p> : sessionBusy ? <p className="text-xs text-[var(--relay-text-muted)]">当前任务结束或停止后可切换会话。</p> : null}
              </form>
              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenConnection();
                }}
                className="muse-card flex min-h-[68px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-transform active:scale-[0.98]"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-[var(--accent-sky)] dark:bg-sky-950/50">
                    <Link2 className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--relay-text)]">
                      {config.mode === 'sandbox'
                        ? '本地体验模式'
                        : config.mode === 'dsh-bridge'
                          ? 'DeepSeek Harness · 通道'
                          : 'OpenAI 兼容接口'}
                    </div>
                    <div className="mt-0.5 truncate font-mono-tabular text-[11px] text-[var(--relay-text-muted)]">
                      {config.serverUrl || '配置服务器地址'}
                    </div>
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-[var(--relay-text-faint)]" />
              </button>

              <button
                type="button"
                onClick={() => setShowNotificationSources(true)}
                className="muse-card flex min-h-[68px] w-full items-center justify-between gap-3 rounded-[15px] px-4 py-3 text-left transition-transform active:scale-[0.98]"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-[var(--relay-bg)] text-[var(--relay-text-muted)]">
                    <Bell aria-hidden="true" className="h-4 w-4" />
                  </div>
                  <div>
                    <div className="text-base font-semibold">通知感知</div>
                    <div className="text-sm text-[var(--relay-text-muted)]">来源设置</div>
                  </div>
                </div>
                <ChevronRight aria-hidden="true" className="h-4 w-4 shrink-0 text-[var(--relay-text-faint)]" />
              </button>

              <button
                type="button"
                onClick={() => {
                  onClose();
                  onOpenDeviceHub();
                }}
                className="muse-card flex min-h-[68px] w-full items-center justify-between gap-3 px-4 py-3 text-left transition-transform active:scale-[0.98]"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-emerald-50 text-[var(--accent-mint)] dark:bg-emerald-950/50">
                    <Smartphone className="h-4 w-4" />
                  </div>
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-[var(--relay-text)]">
                      手机系统能力接入
                    </div>
                    <div className="mt-0.5 truncate text-[11px] text-[var(--relay-text-muted)]">
                      指定文件夹 · 剪贴板 · 日历 · 闹钟 · 通知 · 定位
                    </div>
                  </div>
                </div>
                <ChevronRight className="h-4 w-4 shrink-0 text-[var(--relay-text-faint)]" />
              </button>
            </div>}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
