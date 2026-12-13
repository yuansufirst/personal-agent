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
export interface FinanceParseDiagnostic {
  id: number;
  occurredAt: number;
  channel: string;
  appName: string;
  maskedPreview: string;
  outcome: 'parsed' | 'skipped' | 'duplicate' | string;
  reason: string;
  amountMinor: number;
}
export interface FinanceSnapshot {
  events: FinanceEvent[];
  insights: FinanceInsight[];
  diagnostics?: FinanceParseDiagnostic[];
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
export const emptyFinanceSnapshot = (): FinanceSnapshot => ({
  events: [],
  insights: [],
  diagnostics: [],
  enabled: true,
  cloudEnabled: true,
  thresholdMinor: 50000,
  serverConfigured: false,
  notificationAccess: false,
  pendingCount: 0,
  sentCount: 0,
  rejectedCount: 0,
  lastError: '',
});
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

export function financeDiagnosticLabel(diag: FinanceParseDiagnostic): string {
  if (diag.outcome === 'parsed') {
    const dir = diag.reason === 'parsed_income' ? '收入' : '支出';
    return `已入账 · ${dir} ${financeMoney(diag.amountMinor)}`;
  }
  if (diag.outcome === 'duplicate') {
    return `重复通知已忽略 · ${financeMoney(diag.amountMinor)}`;
  }
  const map: Record<string, string> = {
    wechat_no_amount_placeholder: '跳过 · 微信通知仅显示凭证，未包含金额',
    unsafe_keyword: '跳过 · 命中非成交/验证码/提醒规则',
    foreign_currency: '跳过 · 外币交易暂不计入人民币账本',
    no_amount: '跳过 · 未识别到明确交易金额',
    no_direction: '跳过 · 无法判断支出或收入方向',
    ambiguous_amount: '跳过 · 出现多个不同金额，保守未记',
    ambiguous_direction: '跳过 · 同时含收支词，保守未记',
    amount_out_of_range: '跳过 · 金额超出有效范围',
    not_finance_source: '跳过 · 非支付通知来源',
  };
  return map[diag.reason] || `跳过 · ${diag.reason}`;
}

const BANK_NAME_RE = /工商银行|建设银行|农业银行|中国银行|交通银行|招商银行|邮储银行|邮政储蓄|浦发银行|中信银行|民生银行|兴业银行|平安银行|光大银行|广发银行|华夏银行|北京银行|上海银行|江苏银行|宁波银行|网商银行|微众银行|手机银行|农商银行|农村商业银行|中国银联|云闪付|掌上生活|买单吧|发现精彩|动卡空间|阳光惠生活|全民生活|好兴动|工银e生活|缤纷生活|农行掌银|平安口袋银行|邮储信用卡/;
const BANK_SHORTCODE_RE = /(?:^|[^0-9])(95588|95533|95599|95566|95559|95555|95580|95528|95558|95568|95561|95511|95595|95508|95577|95526|95516|1069\d{4,12})(?:[^0-9]|$)/;
const SMS_PACKAGES = new Set([
  'com.android.mms',
  'com.miui.mms',
  'com.xiaomi.mms',
  'com.google.android.apps.messaging',
  'com.samsung.android.messaging',
  'com.huawei.message',
  'com.hihonor.message',
  'com.oplus.mms',
  'com.coloros.mms',
  'com.vivo.message',
  'com.oneplus.mms',
]);

/** A financial notice must never hitchhike in ordinary phone-to-chat context. */
export function isFinanceNotification(notice: { packageName?: string; appName?: string; title?: string; text?: string; financeCandidate?: boolean }): boolean {
  if (notice.financeCandidate) return true;
  if (notice.packageName === 'com.eg.android.AlipayGphone') return true;
  const cleanTitle = (notice.title || '').trim().replace(/^\[\d+条\]\s*/, '');
  const cleanText = (notice.text || '').trim().replace(/^\[\d+条\]\s*/, '');
  if (notice.packageName === 'com.tencent.mm') {
    return /微信支付|微信收款助手|微信支付凭证|微信转账|收款到账通知|微信收款通知/.test(cleanTitle)
      || cleanText.startsWith('微信支付')
      || cleanText.startsWith('微信收款');
  }
  if (BANK_NAME_RE.test(notice.appName || '')) return true;
  if ((notice.packageName && SMS_PACKAGES.has(notice.packageName)) || /^(?:短信|信息|消息|Messages)$/i.test((notice.appName || '').trim())) {
    const combined = `${cleanTitle} ${cleanText}`;
    return BANK_NAME_RE.test(combined) || BANK_SHORTCODE_RE.test(combined);
  }
  return false;
}
