import React, { useEffect, useState } from 'react';
import { ChevronDown, Settings2, RefreshCw } from 'lucide-react';
import { CenteredDialog } from './CenteredDialog';
import { requestDevicePermission } from '../services/deviceBridge';
import { visibleAssistantText } from '../services/messagePresentation';
import { configureFinance, emptyFinanceSnapshot, financeChannelTotals, financeDailyTotals, financeDiagnosticLabel, financeMoney, financeTotals, getFinanceSnapshot, hasNativeFinance, localFinanceMonth, refreshFinance, type FinanceSnapshot } from '../services/finance';
import './finance.css';

const channels = { bank: { label: '银行卡', color: '#b6a8d1' }, wechat: { label: '微信支付', color: '#b5cdbf' }, alipay: { label: '支付宝', color: '#a9bfcd' } };
function diagChannelLabel(channel: string): string {
  if (channel === 'bank') return '银行卡/短信';
  if (channel === 'wechat') return '微信支付';
  if (channel === 'alipay') return '支付宝';
  return channel || '未知';
}
function formatDiagTime(ts: number): string {
  if (!ts) return '';
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
export function FinanceDashboard({ snapshot, month, onMonthChange, onSettings }: { snapshot: FinanceSnapshot; month: string; onMonthChange: (month: string) => void; onSettings: () => void }) {
  const [direction, setDirection] = useState<'expense' | 'income'>('expense');
  const [selectedDay, setSelectedDay] = useState<number | null>(null);
  const totals = financeTotals(snapshot.events), distribution = financeChannelTotals(snapshot.events, direction);
  const total = totals[direction], days = financeDailyTotals(snapshot.events, month);
  const max = Math.max(1, ...days.flatMap(day => [day.expense, day.income]));
  const selected = days.find(day => day.day === selectedDay) || days.at(-1)!;
  const circumference = 2 * Math.PI * 65;
  let offset = 0;
  return <section className="finance-view" aria-label="财务分析">
    <div className="finance-heading"><h1>财务</h1><div><label className="finance-month"><input aria-label="查看月份" type="month" value={month} onChange={event => { if (/^\d{4}-(0[1-9]|1[0-2])$/.test(event.target.value)) { setSelectedDay(null); onMonthChange(event.target.value); } }}/><ChevronDown size={15}/></label><button aria-label="财务设置" onClick={onSettings}><Settings2 size={23}/></button></div></div>
    <section className="finance-panel finance-summary" aria-label="本月收支概览"><div className="finance-summary-main"><div><span>本月支出</span><strong>{financeMoney(totals.expense)}</strong></div><div className="finance-income"><span>本月收入</span><strong>{financeMoney(totals.income)}</strong></div></div><div className="finance-summary-foot"><span>本月净收支 <b>{totals.net >= 0 ? '+' : '−'}{financeMoney(totals.net)}</b></span><span>共 {snapshot.events.length} 笔</span></div></section>
    {!snapshot.notificationAccess && <button className="finance-notice" onClick={onSettings}>开启通知读取，自动记录可识别的收支</button>}
    <h2 className="finance-section-title">收支分析</h2>
    <section className="finance-panel"><header><h3>{direction === 'expense' ? '支出渠道' : '收入渠道'}</h3><div className="finance-direction">{(['expense','income'] as const).map(value => <button key={value} aria-pressed={direction === value} onClick={() => setDirection(value)}>{value === 'expense' ? '支出' : '收入'}</button>)}</div></header>
      <div className="finance-donut-row"><div className="finance-donut"><svg viewBox="0 0 160 160" aria-hidden="true"><circle cx="80" cy="80" r="65" fill="none" stroke="var(--finance-track)" strokeWidth="16"/>{distribution.filter(item => item.amountMinor > 0).map(item => { const length = item.amountMinor / total * circumference, visible = Math.max(0, length - 3), currentOffset = offset; offset += length; return <circle key={item.channel} cx="80" cy="80" r="65" fill="none" stroke={channels[item.channel].color} strokeWidth="16" strokeDasharray={`${visible} ${circumference-visible}`} strokeDashoffset={-currentOffset}/>; })}</svg><div><small>{direction === 'expense' ? '本月支出' : '本月收入'}</small><strong>{financeMoney(total)}</strong></div></div>
      <div className="finance-legend">{distribution.map(item => <div key={item.channel}><span><i style={{ background: channels[item.channel].color }}/>{channels[item.channel].label}</span><b>{total ? Math.round(item.amountMinor/total*100) : 0}%</b></div>)}</div></div>
      <div className="finance-channel-totals">{distribution.map(item => <div key={item.channel}><span>{channels[item.channel].label}</span><strong>{financeMoney(item.amountMinor)}</strong></div>)}</div>
    </section>
    <section className="finance-panel"><header><h3>每日收支</h3><span>最近 7 天</span></header><div className="finance-chart-label">{selected.day}日 · 支出 <b>{financeMoney(selected.expense)}</b> / 收入 {financeMoney(selected.income)}</div>
      <div className="finance-trend">{days.map(day => <button key={day.day} aria-label={`${day.day}日，支出${financeMoney(day.expense)}，收入${financeMoney(day.income)}`} className={selected.day === day.day ? 'active' : ''} onClick={() => setSelectedDay(day.day)}><span><i style={{ height: `${Math.max(3,day.expense/max*100)}px` }}/><i style={{ height: `${Math.max(3,day.income/max*100)}px` }}/></span><small>{Number(month.slice(5))}.{day.day}</small></button>)}</div>
      <div className="finance-chart-key"><span><i/>支出</span><span><i/>收入</span></div>
    </section>
    <section className="finance-panel"><header><h3>{direction === 'expense' ? '消费分类' : '收入分类'}</h3><span>暂不细分</span></header><div className="finance-category"><span>未分类</span><strong>{financeMoney(total)}</strong></div><div className="finance-category-track"><i style={{ width: total ? '100%' : '0%' }}/></div></section>
    <section className="finance-panel"><header><h3>大额支出分析</h3><span>单笔 ≥ {financeMoney(snapshot.thresholdMinor)}</span></header>{snapshot.insights.length ? snapshot.insights.map(insight => <p className="finance-insight" key={insight.eventId}>{visibleAssistantText(insight.summary) || '资料不足，暂无可展示的分析。'}</p>) : <p className="finance-empty">{snapshot.pendingCount ? `同步队列中有 ${snapshot.pendingCount} 笔大额支出，分析会显示在这里。` : snapshot.sentCount ? '大额支出已送达，等待云端分析。' : '暂无云端分析'}</p>}
      {(snapshot.sentCount > 0 || snapshot.rejectedCount > 0) && <div className="finance-sync-state">已送达 {snapshot.sentCount} 笔{snapshot.rejectedCount ? ` · ${snapshot.rejectedCount} 笔需重试` : ''}</div>}
    </section>
    <p className="finance-footnote">仅统计通知中可识别的人民币收支，可能不完整。</p>
  </section>;
}

export function FinanceView({ onShowToast }: { onShowToast: (message: string) => void }) {
  const [month, setMonth] = useState(localFinanceMonth());
  const [snapshot, setSnapshot] = useState(emptyFinanceSnapshot);
  const [settings, setSettings] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const load = async () => { try { const next = await getFinanceSnapshot(month); setSnapshot(next); setLoadError(''); } catch { setLoadError('本地财务数据暂时无法读取，请稍后重试'); } };
  useEffect(() => {
    let active = true;
    const read = async () => { try { const next = await getFinanceSnapshot(month); if (active) { setSnapshot(next); setLoadError(''); } } catch { if (active) setLoadError('本地财务数据暂时无法读取，请稍后重试'); } };
    void read();
    let fetching = false, lastFetch = 0;
    const fetchInsights = async () => {
      if (fetching || Date.now() - lastFetch < 30000) return;
      fetching = true; lastFetch = Date.now();
      try { await refreshFinance(); if (active) await read(); } catch { /* Keep the local ledger available while offline. */ }
      finally { fetching = false; }
    };
    const resume = () => { if (document.visibilityState === 'visible') { void read(); void fetchInsights(); } };
    const timer = window.setInterval(resume, 10000);
    document.addEventListener('visibilitychange', resume);
    // Dedicated read-only finance endpoint; no Agent chat context is created.
    void fetchInsights();
    return () => { active = false; window.clearInterval(timer); document.removeEventListener('visibilitychange', resume); };
  }, [month]);
  const update = async (patch: { enabled?: boolean; cloudEnabled?: boolean }) => {
    setBusy(true); try { await configureFinance(patch); await load(); } catch (error) { onShowToast(error instanceof Error ? error.message : '财务设置保存失败'); } finally { setBusy(false); }
  };
  const diagnostics = snapshot.diagnostics ?? [];
  return <>
    <FinanceDashboard snapshot={snapshot} month={month} onMonthChange={setMonth} onSettings={() => setSettings(true)}/>
    {loadError && <p className="finance-error" role="alert">{loadError}</p>}
    {settings && <CenteredDialog title="财务设置" onClose={() => setSettings(false)}><div className="finance-settings">
      {!hasNativeFinance() && <p>通知记账仅在 Android App 中可用。</p>}
      <label><span>本地通知记账<small>覆盖微信、支付宝、银行/信用卡 App 及银行动账短信</small></span><input type="checkbox" checked={snapshot.enabled} disabled={busy || !hasNativeFinance()} onChange={event => void update({ enabled: event.target.checked })}/></label>
      <label><span>大额支出同步<small>单笔支出 ≥ {financeMoney(snapshot.thresholdMinor)}，独立发送到云端分析</small></span><input type="checkbox" checked={snapshot.cloudEnabled} disabled={busy || !hasNativeFinance()} onChange={event => void update({ cloudEnabled: event.target.checked })}/></label>
      <div className="finance-settings-info">{snapshot.notificationAccess ? '通知读取已开启' : '尚未开启通知读取'} · {snapshot.serverConfigured ? '已配置云端服务器' : '尚未配置云端服务器'}</div>
      {snapshot.lastError && <p role="status">{snapshot.lastError}</p>}
      <div className="finance-settings-actions"><button disabled={busy || !hasNativeFinance()} onClick={async () => { try { await requestDevicePermission('notifications'); } catch { onShowToast('无法打开通知使用权设置'); } }}>通知读取设置</button><button disabled={busy || !hasNativeFinance()} onClick={async () => { setBusy(true); try { await refreshFinance(true); onShowToast('已检查财务同步'); } catch (error) { onShowToast(error instanceof Error ? error.message : '财务接口暂不可用'); } finally { await load(); setBusy(false); } }}><RefreshCw size={15}/>重试同步</button></div>
      <div className="finance-diag-section">
        <button
          type="button"
          className="finance-diag-toggle"
          aria-expanded={showDiagnostics}
          onClick={() => {
            setShowDiagnostics(prev => !prev);
            if (!showDiagnostics) void load();
          }}
        >
          <span>最近解析诊断（仅存本机 · {diagnostics.length} 条）</span>
          <ChevronDown size={16} className={showDiagnostics ? 'is-open' : ''}/>
        </button>
        {showDiagnostics && (
          diagnostics.length > 0 ? (
            <ul className="finance-diag-list">
              {diagnostics.map(item => (
                <li key={item.id}>
                  <div className="finance-diag-meta">
                    <span>{diagChannelLabel(item.channel)} · {item.appName || '未知应用'}</span>
                    <span>{formatDiagTime(item.occurredAt)}</span>
                  </div>
                  <div className="finance-diag-result">{financeDiagnosticLabel(item)}</div>
                  {item.maskedPreview && <div className="finance-diag-preview">{item.maskedPreview}</div>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="finance-diag-empty">尚未捕获到支付类通知。收到支付宝、微信支付、银行 App 或银行扣款短信后，会在这里显示脱敏解析结果。</p>
          )
        )}
      </div>
    </div></CenteredDialog>}
  </>;
}
