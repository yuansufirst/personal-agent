import { Capacitor, registerPlugin } from '@capacitor/core';

export type FinanceChannel = 'bank' | 'wechat' | 'alipay';
export interface FinanceEvent {
  id: string;
  channel: FinanceChannel;
  direction: 'expense' | 'income';
  amountMinor: number;
  currency: 'CNY';
  occurredAt: number;
  category: 'uncategorized';
  sourcePackage: string;
}
export interface FinanceInsight { eventId: string; summary: string; analyzedAt: string }
export interface FinanceSnapshot {
  events: FinanceEvent[];
  insights: FinanceInsight[];
  enabled: boolean;
  cloudEnabled: boolean;
  thresholdMinor: number;
  serverConfigured: boolean;
  notificationAccess: boolean;
  pendingCount: number;
  sentCount: number;
  rejectedCount: number;
  lastError: string;
}
export interface FinanceSettings { enabled?: boolean; cloudEnabled?: boolean; thresholdMinor?: number; serverUrl?: string }
const bridge = registerPlugin<{
  getSnapshot(options: { month: string }): Promise<FinanceSnapshot>;
  configure(options: FinanceSettings): Promise<{ ok: boolean }>;
  refresh(options: { retryRejected: boolean }): Promise<{ ok: boolean }>;
}>('FinanceBridge');
export const hasNativeFinance = () => Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('FinanceBridge');
export const emptyFinanceSnapshot = (): FinanceSnapshot => ({ events: [], insights: [], enabled: true, cloudEnabled: true, thresholdMinor: 50000, serverConfigured: false, notificationAccess: false, pendingCount: 0, sentCount: 0, rejectedCount: 0, lastError: '' });
export async function configureFinance(settings: FinanceSettings): Promise<void> {
  const next = { ...settings };
  if (next.serverUrl !== undefined) {
    try { const url = new URL(next.serverUrl.trim()); if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error(); next.serverUrl = next.serverUrl.trim().replace(/\/+$/, ''); }
    catch { next.serverUrl = ''; }
  }
  if (hasNativeFinance()) await bridge.configure(next);
}
export async function getFinanceSnapshot(month: string): Promise<FinanceSnapshot> {
  return hasNativeFinance() ? bridge.getSnapshot({ month }) : emptyFinanceSnapshot();
}
export async function refreshFinance(retryRejected = false): Promise<void> { if (hasNativeFinance()) await bridge.refresh({ retryRejected }); }
export const financeMoney = (minor: number) => `¥${(Math.abs(minor) / 100).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const localFinanceMonth = (date = new Date()) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;
export function financeTotals(events: FinanceEvent[]) {
  const income = events.filter(event => event.direction === 'income').reduce((total, event) => total + event.amountMinor, 0);
  const expense = events.filter(event => event.direction === 'expense').reduce((total, event) => total + event.amountMinor, 0);
  return { income, expense, net: income - expense };
}
export function financeChannelTotals(events: FinanceEvent[], direction: FinanceEvent['direction']) {
  return (['bank', 'wechat', 'alipay'] as const).map(channel => ({ channel, amountMinor: events.filter(event => event.channel === channel && event.direction === direction).reduce((total, event) => total + event.amountMinor, 0) }));
}
export function financeDailyTotals(events: FinanceEvent[], month: string, now = new Date()) {
  const [year, monthNumber] = month.split('-').map(Number);
  const last = month === localFinanceMonth(now) ? now.getDate() : new Date(year, monthNumber, 0).getDate();
  return Array.from({ length: Math.min(7, last) }, (_, index) => {
    const day = last - Math.min(7, last) + index + 1;
    const daily = events.filter(event => { const date = new Date(event.occurredAt); return localFinanceMonth(date) === month && date.getDate() === day; });
    return { day, ...financeTotals(daily) };
  });
}

/** A financial notice must never hitchhike in ordinary phone-to-chat context. */
export function isFinanceNotification(notice: { packageName?: string; appName?: string; title?: string; text?: string; financeCandidate?: boolean }): boolean {
  if (notice.financeCandidate) return true;
  if (notice.packageName === 'com.eg.android.AlipayGphone') return true;
  if (notice.packageName === 'com.tencent.mm') return /微信支付|微信收款助手|微信支付凭证|微信转账|收款到账通知|微信收款通知/.test(notice.title || '') || (notice.text || '').trim().startsWith('微信支付');
  return /工商银行|建设银行|农业银行|中国银行|交通银行|招商银行|邮储银行|邮政储蓄|浦发银行|中信银行|民生银行|兴业银行|平安银行|光大银行|广发银行|华夏银行|北京银行|上海银行|江苏银行|宁波银行|网商银行|微众银行|手机银行|农商银行|农村商业银行/.test(notice.appName || '');
}
