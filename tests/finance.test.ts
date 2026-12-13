import assert from 'node:assert/strict';
import test from 'node:test';
import { emptyFinanceSnapshot, financeChannelTotals, financeDailyTotals, financeDiagnosticLabel, financeMoney, financeTotals, isFinanceNotification, type FinanceEvent } from '../src/services/finance';
const event = (id: string, channel: FinanceEvent['channel'], direction: FinanceEvent['direction'], amountMinor: number, day = 5): FinanceEvent => ({ id, channel, direction, amountMinor, occurredAt: new Date(2026,11,day,12).getTime(), currency: 'CNY', category: 'uncategorized', sourcePackage: 'fixture' });
test('ledger totals use integer cents and separate income from expense', () => {
  const events = [event('a','wechat','expense',1280),event('b','alipay','expense',49999),event('c','bank','income',120000)];
  assert.deepEqual(financeTotals(events), { expense: 51279, income: 120000, net: 68721 });
  assert.equal(financeMoney(51279), '¥512.79');
  assert.deepEqual(financeChannelTotals(events,'expense').map(item=>item.amountMinor), [0,1280,49999]);
});
test('daily chart is bounded to the chosen local month and includes days with no notifications', () => {
  const events = [event('a','bank','expense',50000,4),event('b','wechat','income',200000,5)];
  events.push({...event('c','bank','expense',99999), occurredAt:new Date(2026,10,5,12).getTime()});
  const days=financeDailyTotals(events,'2026-12',new Date(2026,11,5));
  assert.equal(days.length,5); assert.equal(days[0].expense,0); assert.equal(days[3].expense,50000); assert.equal(days[4].income,200000);
});
test('production finance starts empty rather than importing preview transactions', () => {
  const state=emptyFinanceSnapshot(); assert.deepEqual(state.events,[]); assert.deepEqual(state.insights,[]); assert.deepEqual(state.diagnostics,[]); assert.equal(state.thresholdMinor,50000);
});
test('bank, Alipay, card apps, bank SMS, and WeChat payment notices are excluded from ordinary chat sharing', () => {
  assert.equal(isFinanceNotification({packageName:'com.eg.android.AlipayGphone',title:'新通知'}),true);
  assert.equal(isFinanceNotification({packageName:'com.tencent.mm',title:'微信支付',text:'已支付500元'}),true);
  assert.equal(isFinanceNotification({packageName:'com.tencent.mm',title:'[2条]微信支付',text:'[2条]微信支付: 已支付36.00元'}),true);
  assert.equal(isFinanceNotification({packageName:'bank.app',appName:'招商银行',text:'消费600元'}),true);
  assert.equal(isFinanceNotification({packageName:'com.unionpay',appName:'云闪付',title:'消费提醒',text:'消费89.90元'}),true);
  assert.equal(isFinanceNotification({packageName:'com.miui.mms',appName:'短信',title:'95555',text:'【招商银行】消费128.00元'}),true);
  assert.equal(isFinanceNotification({financeCandidate:true,packageName:'bank.app'}),true);
  assert.equal(isFinanceNotification({packageName:'com.tencent.mm',title:'同学',text:'支付宝转账500元了吗'}),false);
  assert.equal(isFinanceNotification({packageName:'com.miui.mms',appName:'短信',title:'顺丰速运',text:'您的快递已送达'}),false);
  assert.equal(isFinanceNotification({packageName:'parcel.app',appName:'快递',title:'取件提醒'}),false);
});
test('finance diagnostic labels summarize parsed, duplicate, and skipped outcomes clearly', () => {
  assert.equal(
    financeDiagnosticLabel({ id: 1, occurredAt: 1, channel: 'wechat', appName: '微信', maskedPreview: '微信支付', outcome: 'parsed', reason: 'parsed_expense', amountMinor: 3600 }),
    '已入账 · 支出 ¥36.00',
  );
  assert.equal(
    financeDiagnosticLabel({ id: 2, occurredAt: 2, channel: 'wechat', appName: '微信', maskedPreview: '微信支付凭证', outcome: 'skipped', reason: 'wechat_no_amount_placeholder', amountMinor: 0 }),
    '跳过 · 微信通知仅显示凭证，未包含金额',
  );
  assert.equal(
    financeDiagnosticLabel({ id: 3, occurredAt: 3, channel: 'bank', appName: '短信', maskedPreview: '消费', outcome: 'duplicate', reason: 'duplicate', amountMinor: 12850 }),
    '重复通知已忽略 · ¥128.50',
  );
});
