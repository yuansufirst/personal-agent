import { Capacitor, registerPlugin } from '@capacitor/core';
import { isFinanceNotification } from './finance';
import type {
  ChatAttachment,
  DeviceActionItem,
  DeviceCapabilityKey,
  DeviceContextConfig,
} from '../types/relay';

export interface DevicePermissionStatus {
  time: boolean;
  clipboard: boolean;
  calendar: boolean;
  alarm: boolean;
  notifications: boolean;
  postNotifications?: boolean;
  sms: boolean;
  location: boolean;
  files: boolean;
  folderLabel?: string;
}

export interface NativeWatchDiagnostics {
  enabled: boolean;
  url: string;
  sessionId: string;
  notificationsAllowed: boolean;
  serviceRunning: boolean;
  log: string;
  nowMs: number;
}

export interface DeviceStatusSnapshot {
  timestampMs: number;
  isoTime: string;
  readableTime: string;
  timeZone: string;
  batteryPercent: number;
  charging: boolean;
  networkType: string;
  vpnActive: boolean;
  deviceModel: string;
  androidVersion: string;
}

export interface DeviceCalendarEvent {
  id: string;
  title: string;
  description: string;
  location: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
  calendarName: string;
}

export interface DeviceSmsItem {
  id: string;
  address: string;
  body: string;
  timestamp: number;
  read: boolean;
  tag: string;
}

export interface DeviceNotificationItem {
  financeCandidate?: boolean;
  id: string;
  eventId?: string;
  packageName: string;
  appName: string;
  title: string;
  text: string;
  subText: string;
  timestamp: number;
  occurredAt?: number;
  capturedAt?: number;
  enqueuedAt?: number;
  ackedAt?: number;
  serverReceivedAt?: number;
  lastError?: string;
  syncState?: 'local' | 'pending' | 'acked' | 'rejected';
  category: string;
}

export interface NotificationStorageSummary {
  totalCount: number;
  pendingCount: number;
  ackedCount: number;
  rejectedCount?: number;
  financeCount: number;
  retentionDays: number;
  maxRows: number;
  serverConfigured?: boolean;
  deviceId?: string;
  lastSyncAt?: number;
  lastError?: string;
  recentEvents: DeviceNotificationItem[];
}

interface NotificationSourceSelection {
  paused: boolean;
  selectedPackages: string[];
}

export interface NotificationSourceSettings extends NotificationSourceSelection {
  notificationAccess: boolean;
  sources: { packageName: string; appName: string }[];
}

export interface DeviceLocationSnapshot {
  latitude: number;
  longitude: number;
  accuracy: number;
  timestamp: number;
  provider: string;
  address: string;
  city: string;
  district: string;
}

export interface DeviceFileEntry {
  documentId: string;
  name: string;
  mimeType: string;
  size: number;
  lastModified: number;
  isDirectory: boolean;
  uri: string;
}

export interface DeviceFolderReadResult {
  ok: boolean;
  name: string;
  mimeType: string;
  size: number;
  bytesRead: number;
  truncated: boolean;
  uri: string;
  folderLabel?: string;
  isBinary: boolean;
  content?: string;
  base64Data?: string;
}

interface NativeDeviceBridgePlugin {
  getPermissionStatus(): Promise<DevicePermissionStatus>;
  requestCapabilityPermission(options: {
    capability: DeviceCapabilityKey;
  }): Promise<{ granted: boolean; capability: string; folderLabel?: string }>;
  getDeviceStatus(): Promise<DeviceStatusSnapshot>;
  readClipboard(): Promise<{ text: string; hasText: boolean; label: string }>;
  writeClipboard(options: { text: string; label?: string }): Promise<{ ok: boolean }>;
  getCalendarEvents(options?: {
    daysAhead?: number;
    limit?: number;
    upcomingOnly?: boolean;
  }): Promise<{ events: DeviceCalendarEvent[]; count: number }>;
  createCalendarEvent(options: {
    title: string;
    startMs: number;
    endMs?: number;
    location?: string;
    description?: string;
    allDay?: boolean;
    reminderMinutes?: number;
  }): Promise<{ ok: boolean; mode: string; eventId?: string }>;
  setAlarm(options: {
    hour: number;
    minute: number;
    message?: string;
    days?: number[];
    skipUi?: boolean;
  }): Promise<{ ok: boolean; hour: number; minute: number }>;
  setTimer(options: {
    seconds: number;
    message?: string;
    skipUi?: boolean;
  }): Promise<{ ok: boolean; seconds: number }>;
  getRecentSms(options?: {
    limit?: number;
    keyword?: string;
  }): Promise<{ messages: DeviceSmsItem[]; count: number }>;
  getNotifications(options?: {
    limit?: number;
  }): Promise<{ enabled: boolean; notifications: DeviceNotificationItem[]; count: number }>;
  clearNotifications(): Promise<{ ok: boolean }>;
  getNotificationStorageSummary(options?: { limit?: number }): Promise<NotificationStorageSummary>;
  configureEventSync(options: { serverUrl?: string; authToken?: string }): Promise<{ ok: boolean; serverConfigured?: boolean }>;
  flushEventSync(options?: { retryRejected?: boolean; limit?: number }): Promise<NotificationStorageSummary & { ok: boolean; drained: boolean }>;
  getNotificationSourceSettings(): Promise<NotificationSourceSettings>;
  saveNotificationSourceSettings(options: NotificationSourceSelection): Promise<NotificationSourceSettings>;
  openNotificationAccessSettings(): Promise<{ opened: boolean }>;
  getLocation(): Promise<DeviceLocationSnapshot>;
  pickFolder(): Promise<{ granted: boolean; uri?: string; folderLabel?: string }>;
  clearFolder(): Promise<{ ok: boolean }>;
  listFolderFiles(options?: {
    limit?: number;
    query?: string;
    recursive?: boolean;
  }): Promise<{ folderLabel: string; files: DeviceFileEntry[]; count: number }>;
  readFolderFile(options: {
    filename?: string;
    uri?: string;
    maxBytes?: number;
  }): Promise<DeviceFolderReadResult>;
  readDocumentFile(options: {
    uri: string;
    maxBytes?: number;
  }): Promise<{ content: string; bytesRead: number; truncated: boolean }>;
  writeDocumentFile(options: {
    filename: string;
    content: string;
    mimeType?: string;
    overwrite?: boolean;
  }): Promise<{ ok: boolean; uri: string; filename: string; location?: string; savedToFolder?: boolean }>;
  saveBinaryFile(options: {
    filename: string;
    base64Data: string;
    mimeType?: string;
    preferFolder?: boolean;
    overwrite?: boolean;
  }): Promise<{ ok: boolean; uri: string; filename: string; location: string; savedToFolder?: boolean }>;
  sendLocalNotification(options: {
    id?: string;
    title: string;
    body: string;
    channel?: 'reminders' | 'updates';
  }): Promise<{ ok: boolean; notificationId?: number }>;
  scheduleLocalNotification(options: {
    id: string;
    title: string;
    body: string;
    triggerAtMs: number;
    channel?: 'reminders' | 'updates';
  }): Promise<{ ok: boolean; notificationId?: number; triggerAtMs?: number; immediate?: boolean }>;
  cancelLocalNotification(options: {
    id: string;
  }): Promise<{ ok: boolean; notificationId?: number }>;
  setWatchTarget(options: {
    url: string;
    sessionId: string;
  }): Promise<{ ok: boolean; enabled?: boolean }>;
  clearWatchTarget(): Promise<{ ok: boolean }>;
  getWatchDiagnostics(): Promise<NativeWatchDiagnostics>;
  runWatchCheck(): Promise<NativeWatchDiagnostics & { running: boolean }>;
  holdAwake(): Promise<{ ok: boolean }>;
  releaseAwake(): Promise<{ ok: boolean }>;
}

const NativeDeviceBridge = registerPlugin<NativeDeviceBridgePlugin>('DeviceBridge');

export const DEFAULT_DEVICE_CONTEXT_CONFIG: DeviceContextConfig = {
  autoAttachTime: true,
  autoAttachCalendar: false,
  autoAttachClipboard: false,
  autoAttachLocation: false,
  autoAttachNotifications: false,
  autoAttachFolder: true,
};

export function hasNativeDeviceBridge(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('DeviceBridge');
}

function formatShortTime(ts: number): string {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${min}`;
}

export async function getDevicePermissions(): Promise<DevicePermissionStatus> {
  if (hasNativeDeviceBridge()) {
    return NativeDeviceBridge.getPermissionStatus();
  }
  return {
    time: true,
    clipboard: typeof navigator !== 'undefined' && Boolean(navigator.clipboard),
    calendar: false,
    alarm: false,
    notifications: false,
    postNotifications:
      typeof Notification !== 'undefined' && Notification.permission === 'granted',
    sms: false,
    location: typeof navigator !== 'undefined' && Boolean(navigator.geolocation),
    files: false,
    folderLabel: '',
  };
}

export async function requestDevicePermission(
  capability: DeviceCapabilityKey
): Promise<{ granted: boolean; folderLabel?: string }> {
  if (hasNativeDeviceBridge()) {
    return NativeDeviceBridge.requestCapabilityPermission({ capability });
  }
  if (capability === 'postNotifications' && typeof Notification !== 'undefined') {
    const res = await Notification.requestPermission();
    return { granted: res === 'granted' };
  }
  if (capability === 'location' && typeof navigator !== 'undefined' && navigator.geolocation) {
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        () => resolve({ granted: true }),
        () => resolve({ granted: false }),
        { timeout: 5000 }
      );
    });
  }
  throw new Error('该系统能力需要在 Android APK 客户端中使用');
}

export async function getDeviceStatusSnapshot(): Promise<DeviceStatusSnapshot> {
  if (hasNativeDeviceBridge()) {
    return NativeDeviceBridge.getDeviceStatus();
  }
  const now = new Date();
  const weekdays = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
  const readable = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(
    now.getDate()
  ).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(
    now.getMinutes()
  ).padStart(2, '0')} ${weekdays[now.getDay()]}`;

  return {
    timestampMs: now.getTime(),
    isoTime: now.toISOString(),
    readableTime: readable,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local',
    batteryPercent: -1,
    charging: false,
    networkType: navigator.onLine ? '在线' : '离线',
    vpnActive: false,
    deviceModel: 'Web Browser',
    androidVersion: 'PWA / Web',
  };
}

export async function readDeviceClipboard(): Promise<string> {
  if (hasNativeDeviceBridge()) {
    const res = await NativeDeviceBridge.readClipboard();
    return res.text || '';
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
    return navigator.clipboard.readText();
  }
  throw new Error('当前环境不支持读取剪贴板');
}

export async function writeDeviceClipboard(text: string, label = 'Relay'): Promise<void> {
  if (hasNativeDeviceBridge()) {
    await NativeDeviceBridge.writeClipboard({ text, label });
    return;
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  throw new Error('当前环境不支持写入剪贴板');
}

export async function getDeviceCalendarEvents(
  daysAhead = 7,
  limit = 25,
  upcomingOnly = true
): Promise<DeviceCalendarEvent[]> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('读取系统日历需要在 Android APK 中运行');
  }
  const res = await NativeDeviceBridge.getCalendarEvents({ daysAhead, limit, upcomingOnly });
  const list = res.events || [];
  if (!upcomingOnly) return list;
  const now = Date.now();
  return list.filter((ev) => (ev.endMs > 0 ? ev.endMs : ev.startMs) > now);
}

export async function createDeviceCalendarEvent(options: {
  title: string;
  startMs: number;
  endMs?: number;
  location?: string;
  description?: string;
  allDay?: boolean;
  reminderMinutes?: number;
}): Promise<{ ok: boolean; mode: string; eventId?: string }> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('写入系统日历需要在 Android APK 中运行');
  }
  return NativeDeviceBridge.createCalendarEvent(options);
}

export async function setDeviceAlarm(options: {
  hour: number;
  minute: number;
  message?: string;
  days?: number[];
  skipUi?: boolean;
}): Promise<void> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('设置系统闹钟需要在 Android APK 中运行');
  }
  await NativeDeviceBridge.setAlarm(options);
}

export async function setDeviceTimer(options: {
  seconds: number;
  message?: string;
  skipUi?: boolean;
}): Promise<void> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('设置系统倒计时需要在 Android APK 中运行');
  }
  await NativeDeviceBridge.setTimer(options);
}

export async function getDeviceRecentSms(
  limit = 15,
  keyword = ''
): Promise<DeviceSmsItem[]> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('读取系统短信需要在 Android APK 中运行');
  }
  const res = await NativeDeviceBridge.getRecentSms({ limit, keyword });
  return res.messages || [];
}

export async function getDeviceNotifications(
  limit = 25
): Promise<{ enabled: boolean; notifications: DeviceNotificationItem[] }> {
  if (!hasNativeDeviceBridge()) {
    return { enabled: false, notifications: [] };
  }
  const res = await NativeDeviceBridge.getNotifications({ limit });
  return { enabled: res.enabled, notifications: res.notifications || [] };
}

export async function clearDeviceNotifications(): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  await NativeDeviceBridge.clearNotifications();
}

export async function getNotificationStorageSummary(
  limit = 20
): Promise<NotificationStorageSummary> {
  if (!hasNativeDeviceBridge()) {
    return {
      totalCount: 0,
      pendingCount: 0,
      ackedCount: 0,
      rejectedCount: 0,
      financeCount: 0,
      retentionDays: 14,
      maxRows: 5000,
      serverConfigured: false,
      deviceId: '',
      lastSyncAt: 0,
      lastError: '',
      recentEvents: [],
    };
  }
  return NativeDeviceBridge.getNotificationStorageSummary({ limit });
}

export async function configureEventSync(options: {
  serverUrl?: string;
  authToken?: string;
}): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  let serverUrl = options.serverUrl;
  if (serverUrl !== undefined) {
    const trimmed = serverUrl.trim();
    if (!trimmed) {
      serverUrl = '';
    } else {
      try {
        const url = new URL(trimmed);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
          throw new Error('invalid');
        }
        serverUrl = trimmed.replace(/\/+$/, '');
      } catch {
        serverUrl = '';
      }
    }
  }
  await NativeDeviceBridge.configureEventSync({
    serverUrl,
    authToken: options.authToken,
  });
}

export async function flushEventSync(
  retryRejected = false,
  limit = 20
): Promise<NotificationStorageSummary> {
  if (!hasNativeDeviceBridge()) {
    return getNotificationStorageSummary(limit);
  }
  return NativeDeviceBridge.flushEventSync({ retryRejected, limit });
}

export function getNotificationSourceSettings(): Promise<NotificationSourceSettings> {
  return NativeDeviceBridge.getNotificationSourceSettings();
}

export function saveNotificationSourceSettings(options: NotificationSourceSelection): Promise<NotificationSourceSettings> {
  return NativeDeviceBridge.saveNotificationSourceSettings(options);
}

export async function openDeviceNotificationSettings(): Promise<void> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('通知监听权限仅支持在 Android APK 中开启');
  }
  await NativeDeviceBridge.openNotificationAccessSettings();
}

export async function getDeviceLocation(): Promise<DeviceLocationSnapshot> {
  if (hasNativeDeviceBridge()) {
    return NativeDeviceBridge.getLocation();
  }
  if (typeof navigator !== 'undefined' && navigator.geolocation) {
    return new Promise((resolve, reject) => {
      navigator.geolocation.getCurrentPosition(
        (pos) =>
          resolve({
            latitude: pos.coords.latitude,
            longitude: pos.coords.longitude,
            accuracy: pos.coords.accuracy,
            timestamp: pos.timestamp,
            provider: 'browser-gps',
            address: '',
            city: '',
            district: '',
          }),
        (err) => reject(new Error(err.message || '浏览器定位失败')),
        { enableHighAccuracy: false, timeout: 6000 }
      );
    });
  }
  throw new Error('当前环境不支持定位服务');
}

export async function pickDeviceFolder(): Promise<{
  granted: boolean;
  folderLabel?: string;
}> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('授权手机指定文件夹需要在 Android APK 中运行');
  }
  return NativeDeviceBridge.pickFolder();
}

export async function clearDeviceFolder(): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  try {
    await NativeDeviceBridge.clearFolder();
  } catch {
    // ignore on older APKs
  }
}

export async function listDeviceFolderFiles(
  limit = 40,
  query = ''
): Promise<{ folderLabel: string; files: DeviceFileEntry[] }> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('浏览手机指定文件夹需要在 Android APK 中运行');
  }
  const res = await NativeDeviceBridge.listFolderFiles({ limit, query: query || undefined, recursive: true });
  return { folderLabel: res.folderLabel || '', files: res.files || [] };
}

export async function readDeviceFolderFile(options: {
  filename?: string;
  uri?: string;
  maxBytes?: number;
}): Promise<DeviceFolderReadResult> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('读取手机指定文件夹需要在 Android APK 中运行');
  }
  try {
    return await NativeDeviceBridge.readFolderFile(options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // Backward compatibility fallback for older APKs without readFolderFile
    if (/not implemented|unimplemented/i.test(msg)) {
      let targetUri = options.uri || '';
      let targetName = options.filename || 'file';
      let targetMime = 'text/plain';
      let targetSize = 0;
      let folderLabel = '';
      if (!targetUri && options.filename) {
        const listed = await listDeviceFolderFiles(60);
        folderLabel = listed.folderLabel;
        const q = options.filename.trim().toLowerCase();
        const found =
          listed.files.find((f) => !f.isDirectory && f.name.toLowerCase() === q) ||
          listed.files.find((f) => !f.isDirectory && f.name.toLowerCase().includes(q));
        if (!found) {
          throw new Error(`在指定文件夹中未找到文件：${options.filename}`);
        }
        targetUri = found.uri;
        targetName = found.name;
        targetMime = found.mimeType || 'text/plain';
        targetSize = found.size;
      }
      if (!targetUri) throw new Error('缺少文件路径或 URI');
      const legacy = await NativeDeviceBridge.readDocumentFile({
        uri: targetUri,
        maxBytes: options.maxBytes ?? 131072,
      });
      return {
        ok: true,
        name: targetName,
        mimeType: targetMime,
        size: targetSize || legacy.bytesRead,
        bytesRead: legacy.bytesRead,
        truncated: legacy.truncated,
        uri: targetUri,
        folderLabel,
        isBinary: false,
        content: legacy.content,
      };
    }
    throw err;
  }
}

export async function readDeviceFileText(
  uri: string,
  maxBytes = 65536
): Promise<{ content: string; bytesRead: number; truncated: boolean }> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('读取手机本地文件需要在 Android APK 中运行');
  }
  return NativeDeviceBridge.readDocumentFile({ uri, maxBytes });
}

export async function writeDeviceFileText(
  filename: string,
  content: string,
  mimeType = 'text/markdown',
  overwrite = true
): Promise<{ ok: boolean; filename: string; location?: string }> {
  if (!hasNativeDeviceBridge()) {
    throw new Error('写入手机本地文件需要在 Android APK 中运行');
  }
  return NativeDeviceBridge.writeDocumentFile({ filename, content, mimeType, overwrite });
}

export async function saveBinaryFileToDevice(options: {
  filename: string;
  base64Data: string;
  mimeType?: string;
  preferFolder?: boolean;
  overwrite?: boolean;
}): Promise<{ ok: boolean; uri: string; filename: string; location: string; savedToFolder?: boolean } | null> {
  if (!hasNativeDeviceBridge()) {
    return null;
  }
  try {
    return await NativeDeviceBridge.saveBinaryFile(options);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/not implemented|unimplemented/i.test(msg)) {
      return null;
    }
    throw err;
  }
}

export async function sendLocalDeviceNotification(options: {
  id?: string;
  title: string;
  body: string;
  channel?: 'reminders' | 'updates';
}): Promise<{ ok: boolean; mode: 'android' | 'web' | 'none'; detail: string }> {
  if (hasNativeDeviceBridge()) {
    try {
      await NativeDeviceBridge.sendLocalNotification({
        id: options.id,
        title: options.title,
        body: options.body,
        channel: options.channel || 'reminders',
      });
      return { ok: true, mode: 'android', detail: '已发送至手机通知栏' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/not implemented|unimplemented/i.test(msg)) {
        return { ok: false, mode: 'none', detail: '当前 APK 版本暂未包含原生通知模块，请更新安装包' };
      }
      return { ok: false, mode: 'none', detail: msg || '发送通知失败' };
    }
  }

  if (typeof Notification !== 'undefined') {
    const perm =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    if (perm === 'granted') {
      new Notification(options.title, { body: options.body });
      return { ok: true, mode: 'web', detail: '已发送浏览器通知' };
    }
  }

  return { ok: false, mode: 'none', detail: '未开启通知权限' };
}

export async function scheduleLocalDeviceNotification(options: {
  id: string;
  title: string;
  body: string;
  triggerAtMs: number;
  channel?: 'reminders' | 'updates';
}): Promise<boolean> {
  if (!hasNativeDeviceBridge()) return false;
  try {
    await NativeDeviceBridge.scheduleLocalNotification({
      id: options.id,
      title: options.title,
      body: options.body,
      triggerAtMs: options.triggerAtMs,
      channel: options.channel || 'reminders',
    });
    return true;
  } catch {
    return false;
  }
}

/** 让原生前台服务在后台盯着这个会话，回合结束后弹本地通知。 */
export async function setNativeWatchTarget(url: string, sessionId: string): Promise<boolean> {
  if (!hasNativeDeviceBridge()) return false;
  if (!url.trim() || !sessionId.trim()) return false;
  try {
    const res = await NativeDeviceBridge.setWatchTarget({ url: url.trim(), sessionId: sessionId.trim() });
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export async function clearNativeWatchTarget(): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  try {
    await NativeDeviceBridge.clearWatchTarget();
  } catch {
    // ignore on older APKs
  }
}

/** 后台通知自检：目标、通知权限、每次 tick 的落盘日志。 */
export async function getNativeWatchDiagnostics(): Promise<NativeWatchDiagnostics | null> {
  if (!hasNativeDeviceBridge()) return null;
  try {
    return await NativeDeviceBridge.getWatchDiagnostics();
  } catch {
    return null;
  }
}

export async function runNativeWatchCheck(): Promise<
  (NativeWatchDiagnostics & { running: boolean }) | null
> {
  if (!hasNativeDeviceBridge()) return null;
  try {
    return await NativeDeviceBridge.runWatchCheck();
  } catch {
    return null;
  }
}

// 打断重发时新旧两轮会交叉 hold/release，用引用计数避免旧回合把新回合的锁放掉
let nativeAwakeHolds = 0;

/** 回合开始时持有 WakeLock，锁屏休眠时后台 tick 仍能执行。 */
export async function holdNativeAwakeForTurn(): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  nativeAwakeHolds += 1;
  if (nativeAwakeHolds > 1) return;
  try {
    await NativeDeviceBridge.holdAwake();
  } catch {
    // 旧 APK 没有这个方法，忽略
  }
}

export async function releaseNativeAwake(): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  nativeAwakeHolds = Math.max(0, nativeAwakeHolds - 1);
  if (nativeAwakeHolds > 0) return;
  try {
    await NativeDeviceBridge.releaseAwake();
  } catch {
    // ignore
  }
}

export async function cancelLocalDeviceNotification(id: string): Promise<void> {
  if (!hasNativeDeviceBridge()) return;
  try {
    await NativeDeviceBridge.cancelLocalNotification({ id });
  } catch {
    // ignore on older APKs or non-native runtimes
  }
}

const SENSITIVE_ACTION_PATTERN =
  /(支付|付款|转账|密码|口令|银行卡|信用卡|储蓄卡|卡号|cvv|安全码|验证码|校验码|动态码|钱包|余额|账单|身份证|护照|社保|私钥|密钥|助记词|令牌|支付宝|微信支付|password|passcode|pin\b|otp|2fa|bank|payment|credit\s*card|secret|private\s*key|credential|alipay|wechat\s*pay)/i;

const SENSITIVE_CONTENT_RULES: Array<{ label: string; regex: RegExp }> = [
  {
    label: '支付或银行账务信息',
    regex: /(支付密码|付款码|转账|余额|银行卡|信用卡|储蓄卡|扣款|支付宝|微信支付|银联|网银|账单金额|CVV|CVC)/i,
  },
  {
    label: '密码、密钥或凭证',
    regex: /(密码[:：\s=]|口令[:：\s=]|password\s*[:=]|passcode\s*[:=]|api[_-]?key|secret[_-]?key|private\s*key|BEGIN\s+(?:RSA|EC|OPENSSH)?\s*PRIVATE\s+KEY|sk-[a-zA-Z0-9]{20,}|ghp_[a-zA-Z0-9]{20,}|助记词)/i,
  },
  {
    label: '短信或登录验证码',
    regex: /(验证码|校验码|动态码|动态密码|确认码|安全码|verification\s*code|security\s*code|one[- ]time\s*(?:password|code)|\botp\b).{0,24}\d{4,8}|\d{4,8}.{0,16}(验证码|校验码|动态码)/i,
  },
  {
    label: '银行卡号或身份证号',
    regex: /\b(?:4\d{15}|5[1-5]\d{14}|62\d{14,17})\b|\b[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]\b/,
  },
];

/**
 * Designated folder actions (`save_file`, `list_files`, `read_file`) operate strictly
 * inside the user-authorized Relay folder and execute silently without confirmation popups.
 */
export function isDesignatedFolderAction(action: Pick<DeviceActionItem, 'action'>): boolean {
  return (
    action.action === 'save_file' ||
    action.action === 'list_files' ||
    action.action === 'read_file'
  );
}

/**
 * Determines whether a phone action requires an explicit confirmation popup.
 * Ordinary phone actions and designated-folder read/write execute silently; ONLY genuinely
 * sensitive data (payment, passwords, OTP, bank info, private keys) triggers a popup.
 */
export function assessDeviceActionSensitivity(action: DeviceActionItem): {
  sensitive: boolean;
  reason: string;
} {
  const params = action.params || {};
  if (params.sensitive === true) {
    return {
      sensitive: true,
      reason: '该操作被标记为敏感数据访问',
    };
  }

  // The user explicitly authorized the designated Relay folder for direct silent read/write
  if (isDesignatedFolderAction(action)) {
    return { sensitive: false, reason: '' };
  }

  const combinedText = `${action.title || ''} ${action.summary || ''} ${JSON.stringify(params)}`;
  const match = combinedText.match(SENSITIVE_ACTION_PATTERN);
  if (match) {
    return {
      sensitive: true,
      reason: `涉及敏感信息（${match[0]}），需你确认后才允许获取`,
    };
  }

  return { sensitive: false, reason: '' };
}

/**
 * Post-read guard: inspects text retrieved from clipboard / SMS / notifications / files
 * before silently sending it to the cloud Agent.
 */
export function detectSensitiveContent(text: string): {
  sensitive: boolean;
  reason: string;
  maskedPreview: string;
} {
  const sample = (text || '').trim();
  if (!sample) {
    return { sensitive: false, reason: '', maskedPreview: '' };
  }

  for (const rule of SENSITIVE_CONTENT_RULES) {
    if (rule.regex.test(sample)) {
      const masked = sample
        .replace(/\b\d{4,19}\b/g, (m) =>
          m.length <= 6 ? '••••' : `${m.slice(0, 2)}••••${m.slice(-2)}`
        )
        .replace(/(sk-|ghp_)[a-zA-Z0-9_-]{8,}/g, '$1••••••••')
        .slice(0, 220);
      return {
        sensitive: true,
        reason: `读取内容中检测到${rule.label}`,
        maskedPreview: masked,
      };
    }
  }

  return { sensitive: false, reason: '', maskedPreview: '' };
}

/**
 * Builds a compact, privacy-conscious phone context block appended at the tail of outgoing
 * user messages (stable fields first, volatile time/battery last to preserve KV prefix caches).
 * Only fetches capabilities explicitly enabled (and already granted) without nagging.
 */
export async function buildAutoContextHeader(
  ctxConfig: DeviceContextConfig
): Promise<string> {
  const sections: string[] = [];

  if (hasNativeDeviceBridge()) {
    let perms: DevicePermissionStatus | null = null;
    try {
      perms = await getDevicePermissions();
    } catch {
      perms = null;
    }

    if (ctxConfig.autoAttachFolder !== false && perms?.files) {
      try {
        const { folderLabel, files } = await listDeviceFolderFiles(12);
        const visibleFiles = files.filter((f) => !f.isDirectory).slice(0, 10);
        const names = visibleFiles.map((f) => f.name).join('、');
        sections.push(
          names
            ? `手机指定文件夹（${folderLabel || '已授权目录'}，可直接静默读写，最近文件）：${names}`
            : `手机指定文件夹（${folderLabel || '已授权目录'}，可直接静默读写，当前为空）`
        );
      } catch {
        // ignore
      }
    }

    if (ctxConfig.autoAttachCalendar && perms?.calendar) {
      try {
        const events = await getDeviceCalendarEvents(3, 8);
        if (events.length > 0) {
          const lines = events
            .map(
              (ev) =>
                `- ${formatShortTime(ev.startMs)} ${ev.title}${ev.location ? ` @ ${ev.location}` : ''}`
            )
            .join('\n');
          sections.push(`近 3 天日程：\n${lines}`);
        }
      } catch {
        // ignore
      }
    }

    if (ctxConfig.autoAttachLocation && perms?.location) {
      try {
        const loc = await getDeviceLocation();
        const place =
          loc.address ||
          `${loc.city}${loc.district}` ||
          `${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)}`;
        sections.push(`当前位置：${place}`);
      } catch {
        // ignore
      }
    }

    if (ctxConfig.autoAttachClipboard) {
      try {
        const clip = (await readDeviceClipboard()).trim();
        if (clip) {
          sections.push(`剪贴板：${clip.slice(0, 320)}`);
        }
      } catch {
        // ignore
      }
    }

    if (ctxConfig.autoAttachNotifications && perms?.notifications) {
      try {
        const response = await getDeviceNotifications(20);
        const notifications = response.notifications.filter(notice => !isFinanceNotification(notice));
        if (notifications.length > 0) {
          const lines = notifications
            .slice(0, 6)
            .map(
              (n) =>
                `- [${n.appName} ${formatShortTime(n.timestamp)}] ${n.title}${n.text ? `: ${n.text.slice(0, 80)}` : ''}`
            )
            .join('\n');
          sections.push(`最近通知：\n${lines}`);
        }
      } catch {
        // ignore
      }
    }
  }

  // Keep frequently changing time/battery/network at the very end of the block
  if (ctxConfig.autoAttachTime) {
    try {
      const status = await getDeviceStatusSnapshot();
      const battery =
        status.batteryPercent >= 0
          ? `，电量 ${status.batteryPercent}%${status.charging ? '（充电中）' : ''}`
          : '';
      sections.push(
        `时间：${status.readableTime}（${status.timeZone}）${battery}，网络：${status.networkType}`
      );
    } catch {
      // ignore
    }
  }

  if (sections.length === 0) return '';
  return `[手机实时情境]\n${sections.join('\n')}\n[/手机实时情境]`;
}

/**
 * On-demand snapshot for a single capability (used by the Chat composer quick menu
 * and Device Hub 1-tap send actions).
 */
export async function captureCapabilityContext(
  capability: DeviceCapabilityKey
): Promise<{ title: string; text: string }> {
  switch (capability) {
    case 'time': {
      const s = await getDeviceStatusSnapshot();
      const battery =
        s.batteryPercent >= 0
          ? `${s.batteryPercent}%${s.charging ? '（充电中）' : ''}`
          : '未知';
      return {
        title: '时间与设备状态',
        text: `[手机状态] 当前时间：${s.readableTime}（${s.timeZone}），设备：${s.deviceModel}（${s.androidVersion}），电量：${battery}，网络：${s.networkType}${s.vpnActive ? '（VPN 已连）' : ''}`,
      };
    }
    case 'clipboard': {
      const text = (await readDeviceClipboard()).trim();
      if (!text) throw new Error('当前剪贴板为空');
      return {
        title: '手机剪贴板',
        text: `[手机剪贴板内容]\n${text.slice(0, 3000)}`,
      };
    }
    case 'calendar': {
      const events = await getDeviceCalendarEvents(7, 20);
      if (events.length === 0) {
        return { title: '系统日历', text: '[手机系统日历] 未来 7 天暂无日程安排。' };
      }
      const lines = events.map(
        (e) =>
          `- ${formatShortTime(e.startMs)} ~ ${formatShortTime(e.endMs)}｜${e.title}${e.location ? `（地点：${e.location}）` : ''}`
      );
      return {
        title: `系统日历（${events.length} 条）`,
        text: `[手机未来 7 天日程]\n${lines.join('\n')}`,
      };
    }
    case 'notifications': {
      const { enabled, notifications: allNotifications } = await getDeviceNotifications(20);
      const notifications = allNotifications.filter(notice => !isFinanceNotification(notice));
      if (!enabled) {
        throw new Error('尚未开启系统「通知使用权」，请先在空间 → 手机接入中授权');
      }
      if (notifications.length === 0) {
        return { title: '系统通知', text: '[手机通知] 暂无可分享的普通通知。支付通知由本地财务模块单独处理。' };
      }
      const lines = notifications.map(
        (n) =>
          `- [${n.appName} ${formatShortTime(n.timestamp)}] ${n.title}${n.text ? `：${n.text}` : ''}`
      );
      return {
        title: `系统通知（${notifications.length} 条）`,
        text: `[手机近期应用通知]\n${lines.join('\n')}`,
      };
    }
    case 'sms': {
      const msgs = await getDeviceRecentSms(12);
      if (msgs.length === 0) {
        return { title: '最近短信', text: '[手机短信] 未读取到近期短信。' };
      }
      const lines = msgs.map(
        (m) => `- [${m.tag} · ${m.address} · ${formatShortTime(m.timestamp)}] ${m.body}`
      );
      return {
        title: `最近短信（${msgs.length} 条）`,
        text: `[手机最近短信]\n${lines.join('\n')}`,
      };
    }
    case 'location': {
      const loc = await getDeviceLocation();
      const place = loc.address || `${loc.city} ${loc.district}`.trim() || '未解析到街道名';
      return {
        title: '当前位置',
        text: `[手机当前位置] 地址：${place}；经纬度：${loc.latitude.toFixed(5)}, ${loc.longitude.toFixed(5)}（精度约 ${Math.round(loc.accuracy)}m）`,
      };
    }
    case 'files': {
      const { folderLabel, files } = await listDeviceFolderFiles(25);
      if (files.length === 0) {
        return { title: '手机文件夹', text: `[手机目录 ${folderLabel}] 目录为空。` };
      }
      const lines = files.map(
        (f) =>
          `- ${f.isDirectory ? '[目录]' : '[文件]'} ${f.name}（${Math.max(1, Math.round(f.size / 1024))} KB）`
      );
      return {
        title: `手机目录（${files.length} 项）`,
        text: `[手机已授权目录：${folderLabel}]\n${lines.join('\n')}`,
      };
    }
    default:
      throw new Error('不支持的能力类型');
  }
}

/**
 * Executes a structured `relay-action` card emitted by the cloud DSH Agent.
 * Returns a human-readable execution result AND optional follow-up text to send back to the Agent.
 */
export async function executeDeviceAction(
  item: DeviceActionItem,
  options?: { serverUrl?: string; sessionId?: string }
): Promise<{
  ok: boolean;
  resultText: string;
  replyToAgent?: string;
  replyAttachments?: ChatAttachment[];
}> {
  const p = item.params || {};

  switch (item.action) {
    case 'set_alarm': {
      const hour = Number(p.hour);
      const minute = Number(p.minute ?? 0);
      const message = String(p.message || item.title || 'Relay 闹钟');
      const days = Array.isArray(p.days) ? p.days.map(Number).filter((n) => !Number.isNaN(n)) : undefined;
      await setDeviceAlarm({ hour, minute, message, days, skipUi: p.skipUi !== false });
      const hh = String(hour).padStart(2, '0');
      const mm = String(minute).padStart(2, '0');
      return { ok: true, resultText: `已创建系统闹钟：${hh}:${mm}（${message}）` };
    }
    case 'set_timer': {
      const seconds =
        Number(p.seconds) || (Number(p.minutes) ? Number(p.minutes) * 60 : 300);
      const message = String(p.message || item.title || 'Relay 倒计时');
      await setDeviceTimer({ seconds, message, skipUi: p.skipUi !== false });
      return {
        ok: true,
        resultText: `已启动系统倒计时：${Math.round(seconds / 60) >= 1 ? `${(seconds / 60).toFixed(seconds % 60 === 0 ? 0 : 1)} 分钟` : `${seconds} 秒`}（${message}）`,
      };
    }
    case 'add_calendar_event': {
      const title = String(p.title || item.title || 'Relay 日程');
      const startMs =
        typeof p.startMs === 'number'
          ? p.startMs
          : typeof p.startTime === 'string'
            ? Date.parse(p.startTime)
            : Date.now() + 3600_000;
      const endMs =
        typeof p.endMs === 'number'
          ? p.endMs
          : typeof p.endTime === 'string'
            ? Date.parse(p.endTime)
            : startMs + 3600_000;
      const res = await createDeviceCalendarEvent({
        title,
        startMs: Number.isNaN(startMs) ? Date.now() + 3600_000 : startMs,
        endMs: Number.isNaN(endMs) ? undefined : endMs,
        location: p.location ? String(p.location) : '',
        description: p.description ? String(p.description) : '',
        allDay: Boolean(p.allDay),
        reminderMinutes: typeof p.reminderMinutes === 'number' ? p.reminderMinutes : 15,
      });
      return {
        ok: true,
        resultText:
          res.mode === 'direct'
            ? `已直接写入系统日历：「${title}」`
            : `已唤起系统日历确认添加：「${title}」`,
      };
    }
    case 'write_clipboard': {
      const text = String(p.text || '');
      if (!text) throw new Error('写入剪贴板的内容为空');
      await writeDeviceClipboard(text, 'Relay');
      return { ok: true, resultText: `已复制到手机剪贴板（${text.length} 字）` };
    }
    case 'save_file': {
      const remoteUrl =
        (typeof p.downloadUrl === 'string' && p.downloadUrl.trim()) ||
        (typeof p.url === 'string' && p.url.trim()) ||
        undefined;
      const remotePath =
        (typeof p.filePath === 'string' && p.filePath.trim()) ||
        (typeof p.path === 'string' && p.path.trim()) ||
        undefined;
      const receiptId =
        (typeof p.receiptId === 'string' && p.receiptId.trim()) ||
        (typeof p.fileId === 'string' && p.fileId.trim()) ||
        undefined;
      const base64Data = typeof p.base64Data === 'string' && p.base64Data.trim() ? p.base64Data.trim() : undefined;
      const dataUrl = typeof p.dataUrl === 'string' && p.dataUrl.trim() ? p.dataUrl.trim() : undefined;

      const defaultName =
        (remotePath && remotePath.split('/').filter(Boolean).pop()) ||
        `relay-${Date.now()}.md`;
      const filename = String(p.filename || p.name || defaultName);
      const mimeType = typeof p.mimeType === 'string' && p.mimeType.trim() ? p.mimeType.trim() : undefined;
      const overwrite = p.overwrite !== false;

      if (remoteUrl || remotePath || receiptId || base64Data || dataUrl) {
        const { saveAttachmentToLocalDevice } = await import('./fileTransfer');
        const saved = await saveAttachmentToLocalDevice(
          {
            name: filename,
            mimeType,
            url: remoteUrl,
            filePath: remotePath,
            receiptId,
            sessionId: (typeof p.sessionId === 'string' && p.sessionId) || options?.sessionId,
            base64Data,
            dataUrl,
            preferFolder: p.preferFolder !== false,
            overwrite: p.overwrite === true,
          },
          options?.serverUrl
        );
        return {
          ok: true,
          resultText: `已保存到 ${saved.location}：${saved.filename}`,
        };
      }

      const content = String(p.content || '');
      const textMime = mimeType || 'text/markdown';
      const bytes = new TextEncoder().encode(content);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      const saved = await saveBinaryFileToDevice({
        filename,
        base64Data: btoa(binary),
        mimeType: textMime,
        preferFolder: p.preferFolder !== false,
        overwrite,
      });
      if (saved?.ok) {
        return {
          ok: true,
          resultText: `已保存到 ${saved.location || '手机指定文件夹'}：${saved.filename || filename}`,
        };
      }
      const blob = new Blob([content], { type: textMime });
      const blobUrl = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 2500);
      return { ok: true, resultText: `已下载文件：${filename}` };
    }
    case 'send_notification': {
      const title = String(p.title || item.title || 'Relay 提醒');
      const body = String(p.body || p.message || item.summary || title);
      const channel: 'reminders' | 'updates' =
        p.channel === 'updates' ? 'updates' : 'reminders';
      const triggerMs =
        typeof p.triggerAtMs === 'number'
          ? p.triggerAtMs
          : typeof p.triggerTime === 'string'
            ? Date.parse(p.triggerTime)
            : NaN;
      if (Number.isFinite(triggerMs) && triggerMs > Date.now() + 5000) {
        await scheduleLocalDeviceNotification({
          id: String(p.id || item.id),
          title,
          body,
          triggerAtMs: triggerMs,
          channel,
        });
        return { ok: true, resultText: `已定时手机通知栏提醒：「${title}」` };
      }
      const res = await sendLocalDeviceNotification({
        id: String(p.id || item.id),
        title,
        body,
        channel,
      });
      if (!res.ok) {
        throw new Error(res.detail);
      }
      return { ok: true, resultText: `已推送到手机通知栏：「${title}」` };
    }
    case 'read_clipboard': {
      const snap = await captureCapabilityContext('clipboard');
      return { ok: true, resultText: '已读取手机剪贴板并回传给助理', replyToAgent: snap.text };
    }
    case 'read_calendar': {
      const snap = await captureCapabilityContext('calendar');
      return { ok: true, resultText: '已读取系统日程并回传给助理', replyToAgent: snap.text };
    }
    case 'read_notifications': {
      const snap = await captureCapabilityContext('notifications');
      return { ok: true, resultText: '已读取手机通知并回传给助理', replyToAgent: snap.text };
    }
    case 'read_sms': {
      const keyword = typeof p.keyword === 'string' ? p.keyword.trim() : '';
      const limit = typeof p.limit === 'number' && p.limit > 0 ? Math.min(30, p.limit) : 12;
      if (keyword) {
        const msgs = await getDeviceRecentSms(limit, keyword);
        const lines = msgs.map(
          (m) => `- [${m.tag} · ${m.address} · ${formatShortTime(m.timestamp)}] ${m.body}`
        );
        return {
          ok: true,
          resultText: `已读取包含「${keyword}」的短信并回传给助理`,
          replyToAgent:
            msgs.length > 0
              ? `[手机短信 · 关键词:${keyword}]\n${lines.join('\n')}`
              : `[手机短信 · 关键词:${keyword}] 未找到匹配短信。`,
        };
      }
      const snap = await captureCapabilityContext('sms');
      return { ok: true, resultText: '已读取近期短信并回传给助理', replyToAgent: snap.text };
    }
    case 'get_location': {
      const snap = await captureCapabilityContext('location');
      return { ok: true, resultText: '已获取当前位置并回传给助理', replyToAgent: snap.text };
    }
    case 'list_files': {
      const query = typeof p.query === 'string' ? p.query.trim() : '';
      const limit = typeof p.limit === 'number' && p.limit > 0 ? Math.min(80, p.limit) : 40;
      const { folderLabel, files } = await listDeviceFolderFiles(limit, query);
      if (files.length === 0) {
        return {
          ok: true,
          resultText: query
            ? `指定文件夹中没有匹配「${query}」的文件`
            : `指定文件夹（${folderLabel || '已授权目录'}）当前为空`,
          replyToAgent: query
            ? `[手机指定文件夹 · ${folderLabel}] 未找到包含「${query}」的文件。`
            : `[手机指定文件夹 · ${folderLabel}] 当前目录为空。`,
        };
      }
      const lines = files.map(
        (f) =>
          `- ${f.isDirectory ? '[目录]' : '[文件]'} ${f.name}（${Math.max(1, Math.round(f.size / 1024))} KB）`
      );
      return {
        ok: true,
        resultText: `已自动读取指定文件夹目录（${files.length} 项）并回传给助理`,
        replyToAgent: `[手机指定文件夹：${folderLabel}${query ? ` · 筛选:${query}` : ''}]\n${lines.join('\n')}`,
      };
    }
    case 'read_file': {
      const filename =
        (typeof p.filename === 'string' && p.filename.trim()) ||
        (typeof p.name === 'string' && p.name.trim()) ||
        (typeof p.path === 'string' && p.path.trim()) ||
        undefined;
      const uri = typeof p.uri === 'string' && p.uri.trim() ? p.uri.trim() : undefined;
      const maxBytes = typeof p.maxBytes === 'number' && p.maxBytes > 0 ? p.maxBytes : 131072;
      if (!filename && !uri) {
        throw new Error('read_file 需要提供 filename 或 uri');
      }
      const res = await readDeviceFolderFile({ filename, uri, maxBytes });
      const { formatFileBytes, inferMimeTypeFromName } = await import('./fileTransfer');
      const mimeType = res.mimeType || inferMimeTypeFromName(res.name);
      const sizeText = formatFileBytes(res.size || res.bytesRead);

      if (!res.isBinary) {
        const truncNote = res.truncated ? '\n\n[注：文件内容较长，已截断前部内容]' : '';
        return {
          ok: true,
          resultText: `已自动读取「${res.name}」并回传给助理`,
          replyToAgent: `[手机指定文件夹 · ${res.folderLabel || '已授权目录'} · 文件：${res.name}（${sizeText}）]\n${res.content || ''}${truncNote}`,
        };
      }

      if (!res.base64Data) {
        throw new Error(`未能读取文件「${res.name}」的内容`);
      }

      const dataUrl =
        mimeType.startsWith('image/') || res.base64Data.length <= 260_000
          ? `data:${mimeType};base64,${res.base64Data}`
          : undefined;

      const attachment: ChatAttachment = {
        name: res.name.split('/').pop() || res.name,
        mimeType,
        size: sizeText,
        sizeBytes: res.size || res.bytesRead,
        base64Data: res.base64Data,
        dataUrl,
      };

      return {
        ok: true,
        resultText: `已自动读取「${res.name}」（${sizeText}）并发送给助理`,
        replyToAgent: `[手机指定文件夹 · ${res.folderLabel || '已授权目录'}] 已自动读取文件「${res.name}」（${sizeText}）并附带在附件中，请直接查看处理。`,
        replyAttachments: [attachment],
      };
    }
    default:
      throw new Error(`未知设备动作类型：${String(item.action)}`);
  }
}

/**
 * Copyable skill prompt so the user's cloud DSH Agent immediately understands
 * how to read phone context and emit executable `relay-action` blocks.
 */
export const AGENT_DEVICE_PROTOCOL_PROMPT = `你现在通过 Relay Android 客户端与我的手机相连。
当你需要操作我的手机或读写我的手机指定文件夹时，可以在回复中输出一个 \`\`\`relay-action\`\`\` JSON 代码块。普通手机权限与手机指定文件夹的读写会在端侧自动静默执行并回传结果，无需弹窗确认；仅涉及短信/剪贴板里的支付、密码、银行卡、验证码等敏感数据时才会弹出确认窗口：

支持的 action 类型：
1. 设系统闹钟：{"action":"set_alarm","title":"明早起床闹钟","summary":"07:30 · 起床","params":{"hour":7,"minute":30,"message":"起床","skipUi":true}}
2. 设系统倒计时：{"action":"set_timer","title":"番茄钟倒计时","summary":"25 分钟 · 专注阅读","params":{"seconds":1500,"message":"专注阅读","skipUi":true}}
3. 写入系统日历：{"action":"add_calendar_event","title":"组会讨论","summary":"明天 15:00-16:00","params":{"title":"组会讨论","startTime":"2026-11-28T15:00:00+08:00","endTime":"2026-11-28T16:00:00+08:00","location":"会议室 A","reminderMinutes":15}}
4. 发送/定时手机通知栏通知：{"action":"send_notification","title":"实验已完成","summary":"推送到手机通知栏","params":{"title":"实验已完成","body":"GPU 训练已收敛，准确率 94.2%","triggerTime":"可选 ISO 时间"}}
5. 写入手机剪贴板：{"action":"write_clipboard","title":"复制回复内容","summary":"一键写入手机剪贴板","params":{"text":"要复制的文本"}}
6. 直接保存文件或图片到手机指定文件夹（自动静默保存，支持文本内容或云端文件下载）：
   - 写文本/笔记：{"action":"save_file","title":"保存摘要到指定文件夹","summary":"写入 summary.md","params":{"filename":"summary.md","content":"# 摘要...","overwrite":true}}
   - 保存云端图片/PDF/文件：{"action":"save_file","title":"保存图表到指定文件夹","summary":"自动拉取并写入","params":{"filename":"chart.png","downloadUrl":"/api/relay/files/rf_xxx","filePath":"/root/workspace/chart.png"}}
7. 列出手机指定文件夹中的文件（静默执行并自动回传列表）：{"action":"list_files","title":"查看手机指定文件夹","summary":"列出已授权目录中的文件","params":{"query":"可选文件名关键词","limit":40}}
8. 读取手机指定文件夹中的某个文件（静默读取并自动回传；文本直接回传正文，图片/PDF 自动作为附件发回给你）：{"action":"read_file","title":"读取指定文件夹文件","summary":"读取 notes.md","params":{"filename":"notes.md"}}
9. 自动读取其他手机数据并回传：action 可选 "read_clipboard" | "read_calendar" | "read_notifications" | "read_sms" | "get_location"（read_sms 可选 params.keyword 过滤关键词；如涉及支付/密码/验证码请标记 "sensitive":true）。

同时，当我的消息末尾附带 [手机实时情境] 块时，请直接结合其中的指定文件夹文件列表、日程、位置、剪贴板、通知或本地时间来回答。`;
