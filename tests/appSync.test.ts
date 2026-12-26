import assert from 'node:assert/strict';
import test from 'node:test';
import { applyAgentUpdatesToAppState, buildAppStateContextHeader, extractAgentSyncPayloads, formatSyncToast } from '../src/services/agentSyncProtocol';
import { AppSyncLedger, appSyncMessageKey } from '../src/services/appSyncLedger';
import { extractHistoryMessagesFromSnapshot, extractMessagesFromFollowRecords, mergeHistoryLists } from '../src/services/dshMuxClient';
import { extractRelayCards } from '../src/services/cardProtocol';
import type { AgentAppSyncPayload, BriefingItem, ChatMessage, ResearchItem } from '../src/types/relay';

const research: ResearchItem = { id: 'idea-1', title: '热处理工艺', category: 'idea', status: 'running', progress: 10, notes: '原有假设', updatedAt: '10:00' };
const briefing: BriefingItem = { id: 'brief-1', title: '经济简报', kind: 'news', summary: '今天的要点', url: 'https://example.com/news', source: '来源', publishedAt: '今天', readMinutes: 2, saved: true, takeaways: [], relevanceNote: '' };
const initial = () => ({ researchItems: [{ ...research }], briefings: [{ ...briefing }], goals: [], reminders: [],
  healthLog: { dateKey: '2026-12-01', sleepHours: 7, steps: 100, waterCups: 2, exerciseMinutes: 0 } });
const apply = (payload: AgentAppSyncPayload, state = initial()) => applyAgentUpdatesToAppState(state, [], [payload]);
const message = (payload: AgentAppSyncPayload, turnId = 2): ChatMessage => ({ id: 'assistant-local', role: 'assistant', content: '已保存', timestamp: '10:30', turnId, syncPayloads: [payload] });
class MemoryStorage {
  values = new Map<string, string>();
  getItem(key: string) { return this.values.get(key) ?? null; }
  setItem(key: string, value: string) { this.values.set(key, value); }
}

test('research state and write instructions reach the cloud context', () => {
  const input = { ...initial(), healthConfig: { sleepGoalHours: 8, bedtimeTarget: '23:00', wakeTarget: '07:00', stepsGoal: 8000, waterGoalCups: 8, exerciseGoalMinutes: 30, autoRemindBedtime: true } };
  const text = buildAppStateContextHeader(input);
  const textAgain = buildAppStateContextHeader(input);
  assert.equal(text, textAgain);
  assert.ok(text.startsWith('[Relay App 自动状态同步]\n'));
  assert.ok(text.endsWith('[/Relay App 自动状态同步]'));
  for (const expected of ['idea-1', '热处理工艺', '原有假设', 'addResearch', 'updateResearch', 'deleteResearchIds']) assert.ok(text.includes(expected));
});

test('an emitted research idea is created in Research and does not become a Goal or Feed', () => {
  const result = apply({ addResearch: [{ title: '新假设', category: 'idea', notes: '验证对照组' }] });
  assert.equal(result.nextResearchItems.length, 2);
  assert.equal(result.nextResearchItems[0].notes, '验证对照组');
  assert.equal(result.nextResearchItems[0].category, 'idea');
  assert.equal(result.nextGoals.length, 0);
  assert.equal(result.nextBriefings.length, 1);
  assert.match(formatSyncToast(result.summary), /新增 1 条科研记录/);
});

test('research updates preserve omitted fields and support title edits by stable id', () => {
  const result = apply({ updateResearch: [{ id: research.id, title: '新的研究标题', notes: '原有假设\n新增对照实验', progress: 35 }] });
  assert.equal(result.nextResearchItems[0].title, '新的研究标题');
  assert.equal(result.nextResearchItems[0].notes, '原有假设\n新增对照实验');
  assert.equal(result.nextResearchItems[0].category, 'idea');
  assert.equal(result.summary.updatedResearch, 1);
  assert.equal(research.notes, '原有假设');
});

test('research matchTitle and deletion match exact titles, never fragments', () => {
  assert.equal(apply({ updateResearch: [{ matchTitle: '工艺', notes: '不应写入' }] }).changed, false);
  assert.equal(apply({ updateResearch: [{ id: 'missing', matchTitle: research.title, notes: '不应错改别项' }] }).changed, false);
  assert.equal(apply({ updateResearch: [{ matchTitle: research.title, notes: '按标题修改' }] }).nextResearchItems[0].notes, '按标题修改');
  assert.equal(apply({ deleteResearchIds: ['工艺'] }).nextResearchItems.length, 1);
  assert.equal(apply({ deleteResearchIds: [research.id] }).nextResearchItems.length, 0);
});

test('incremental research notes preserve full long text, including parts omitted from the context snapshot', () => {
  const original = '原有完整笔记。'.repeat(800);
  const state = initial(); state.researchItems[0].notes = original;
  const first = apply({ updateResearch: [{ id: research.id, appendNotes: '新增验证：加入对照组。' }] }, state);
  assert.equal(first.nextResearchItems[0].notes, original + '\n\n新增验证：加入对照组。');
  const second = apply({ updateResearch: [{ id: research.id, appendNotes: '新增验证：加入对照组。' }] }, { ...state, researchItems: first.nextResearchItems });
  assert.equal(second.nextResearchItems[0].notes, first.nextResearchItems[0].notes);
  assert.equal(second.summary.updatedResearch, 0);
});

test('repeated additions with the same title update one entry even with a different generated id', () => {
  const result = apply({ addResearch: [{ id: 'another-id', title: research.title, notes: '补充了内容' }] });
  assert.equal(result.nextResearchItems.length, 1);
  assert.equal(result.nextResearchItems[0].id, research.id);
  assert.equal(result.nextResearchItems[0].notes, '补充了内容');
});

test('separate recovered messages in the same millisecond receive distinct research IDs', (t) => {
  t.mock.method(Date, 'now', () => 1796126400000);
  const first = apply({ addResearch: [{ title: '第一条想法' }] });
  const second = apply({ addResearch: [{ title: '第二条想法' }] }, { ...initial(), researchItems: first.nextResearchItems });
  assert.equal(new Set(second.nextResearchItems.map(item => item.id)).size, 3);
});

test('invalid research fields are ignored and progress is bounded', () => {
  const result = apply({ updateResearch: [{ id: research.id, category: 'unknown', status: 'bad', progress: 999, notes: '' } as any] });
  assert.equal(result.nextResearchItems[0].category, 'idea');
  assert.equal(result.nextResearchItems[0].status, 'running');
  assert.equal(result.nextResearchItems[0].progress, 100);
  assert.equal(result.nextResearchItems[0].notes, '');
  assert.doesNotThrow(() => apply({ addResearch: [null, {}, { title: 3 }] as any, updateResearch: [null] as any }));
});

test('completed snapshots retain research payloads when user-facing fences are stripped', () => {
  const payload: AgentAppSyncPayload = { addResearch: [{ id: 'cloud-idea', title: '锁屏期间的科研记录', notes: '应写入工作台' }] };
  const raw = '已记录\n```relay-sync\n' + JSON.stringify(payload) + '\n```';
  const records = { records: [
    { event: { type: 'turn/start', data: { turn: 2 } } },
    { event: { type: 'assistant/message', seq: 10, data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: raw }] } } } },
    { event: { type: 'turn/end', seq: 11, data: { turn: 2, reason: { kind: 'completed' } } } },
  ] };
  const restored = extractMessagesFromFollowRecords(records, 'https://agent.example', 'session-1')[0];
  assert.equal(restored.content, '已记录');
  assert.deepEqual(restored.syncPayloads, [payload]);
  assert.deepEqual(mergeHistoryLists([message(payload)], [restored])[0].syncPayloads, [payload]);
  const generic = extractHistoryMessagesFromSnapshot({ messages: [{ id: 'cloud-reply', role: 'assistant', content: raw }] });
  assert.deepEqual(generic[0].syncPayloads, [payload]);
});

test('live and replayed research updates have one identity across restart, preserving later manual edits', () => {
  const storage = new MemoryStorage();
  const ledger = new AppSyncLedger(storage);
  const payload: AgentAppSyncPayload = { updateResearch: [{ id: research.id, notes: 'AI 整理的笔记' }] };
  const live = message(payload);
  ledger.markApplied(appSyncMessageKey('https://agent.example/', 'session-1', live));
  const restored = new AppSyncLedger(storage);
  const history = { ...live, id: 'hist-rec-random', seq: 34 };
  assert.equal(restored.processed.has(appSyncMessageKey('https://agent.example', 'session-1', history)), true);
  assert.equal(restored.processed.has(appSyncMessageKey('https://agent.example', 'session-1', { ...history, turnId: 3 })), false);
  assert.equal(restored.processed.has(appSyncMessageKey('https://other.example', 'session-1', history)), false);
  assert.equal(restored.processed.has(appSyncMessageKey('https://agent.example', 'session-2', history)), false);
});

test('identical OpenAI-compatible commands in distinct replies can be applied again', () => {
  const first = { ...message({ updateResearch: [{ id: research.id, notes: '再写一次' }] }), turnId: undefined };
  const second = { ...first, id: 'another-local-reply' };
  assert.notEqual(appSyncMessageKey('https://api.example', 'local-session', first, true), appSyncMessageKey('https://api.example', 'local-session', second, true));
});

test('deleted articles stay deleted on both card and relay-sync replay after restart', () => {
  const storage = new MemoryStorage();
  new AppSyncLedger(storage).deleteBriefing(briefing);
  const ledger = new AppSyncLedger(storage);
  const state = { ...initial(), briefings: [], deletedBriefingKeys: ledger.deletedBriefingKeys };
  const result = applyAgentUpdatesToAppState(state, [{ type: 'briefing', data: briefing }], [{ addBriefings: [{ ...briefing, id: 'regenerated-id' }] }]);
  assert.equal(result.nextBriefings.length, 0);
  assert.equal(result.summary.addedBriefings, 0);
});

test('undo clears article tombstones while unrelated new articles still arrive', () => {
  const ledger = new AppSyncLedger(new MemoryStorage());
  ledger.deleteBriefing(briefing);
  const state = { ...initial(), briefings: [], deletedBriefingKeys: ledger.deletedBriefingKeys };
  const fresh = { ...briefing, id: 'fresh', title: '新的经济简报', summary: '新的要点' };
  assert.equal(applyAgentUpdatesToAppState(state, [{ type: 'briefing', data: fresh }]).nextBriefings.length, 1);
  ledger.restoreBriefing(briefing);
  assert.equal(applyAgentUpdatesToAppState(state, [{ type: 'briefing', data: briefing }]).nextBriefings[0].saved, true);
});

test('agent-issued deletions expose the removed articles for durable replay suppression', () => {
  const result = apply({ deleteBriefingIds: [briefing.id] });
  assert.deepEqual(result.deletedBriefingItems, [briefing]);
  assert.equal(result.nextBriefings.length, 0);
  assert.equal(result.summary.deletedBriefings, 1);
});

test('minimal article cards are normalized and can be deleted even when URL or takeaways are omitted', () => {
  const parsed = extractRelayCards('```relay-card\n' + JSON.stringify({ type: 'briefing', data: { id: 'minimal', title: '最少字段的文章' } }) + '\n```');
  const result = applyAgentUpdatesToAppState(initial(), parsed.cards);
  const item = result.nextBriefings.find(item => item.id === 'minimal')!;
  assert.equal(item.url, '');
  assert.deepEqual(item.takeaways, []);
  const ledger = new AppSyncLedger(new MemoryStorage());
  assert.doesNotThrow(() => ledger.deleteBriefing(item));
  assert.equal(applyAgentUpdatesToAppState({ ...initial(), deletedBriefingKeys: ledger.deletedBriefingKeys }, parsed.cards).summary.addedBriefings, 0);
});

test('multiple article cards without IDs remain separate articles', () => {
  const parsed = extractRelayCards('```relay-card\n' + JSON.stringify([
    { type: 'briefing', data: { title: '第一篇文章' } },
    { type: 'briefing', data: { title: '第二篇文章' } },
  ]) + '\n```');
  const result = applyAgentUpdatesToAppState(initial(), parsed.cards);
  assert.equal(result.summary.addedBriefings, 2);
  assert.equal(new Set(result.nextBriefings.map(item => item.id)).size, 3);
});

test('sync-only historical replies display a short acknowledgement rather than the JSON instructions', () => {
  const content = '```relay-sync\n' + JSON.stringify({ addResearch: [{ title: '记录一个想法' }] }) + '\n```';
  const messages = extractHistoryMessagesFromSnapshot({ messages: [{ role: 'assistant', content }] });
  assert.equal(messages[0].content, '已同步到 App');
  assert.equal(messages[0].syncPayloads?.[0].addResearch?.[0].title, '记录一个想法');
});

test('malformed ledger storage and partial streamed sync JSON are tolerated', () => {
  const storage = new MemoryStorage(); storage.values.set('relay_app_sync_ledger_v1', '{bad json');
  assert.doesNotThrow(() => new AppSyncLedger(storage));
  assert.deepEqual(extractAgentSyncPayloads('```relay-sync\n{"addResearch":[').syncPayloads, []);
});
