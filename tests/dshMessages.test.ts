import assert from 'node:assert/strict';
import test from 'node:test';
import {
  extractHistoryMessagesFromSnapshot,
  extractMessagesFromFollowRecords,
  mergeHistoryLists,
  sanitizeChatMessages,
} from '../src/services/dshMuxClient';
import type { ChatMessage } from '../src/types/relay';

const scheduledBatch = '[SCHEDULE REMINDER BATCH] This is a scheduled message from the user reminders_json: '
  + JSON.stringify([{ schedule_id: 'schedule-test', reminder_prompt: '生成每日简报' }]);
const scheduledSingle = '[SCHEDULE REMINDER]\nThis is a scheduled message from the user\nreminder_prompt_json: "检查任务进度"';
const withContext = (text: string) => '[Relay App 自动状态同步 v1]\n状态快照\n---\n'
  + '[手机实时情境]\n当前时间\n[/手机实时情境]\n' + text;
const textPart = (text: string) => ({ type: 'text', text });
const inbox = (inserted: unknown[]) => ({
  type: 'agent/inbox/spliced', data: { target: 'next-turn', inserted },
});
const message = (id: string, role: ChatMessage['role'], content: string): ChatMessage => ({
  id, role, content, timestamp: '09:00',
});

test('record replay hides schedule prompts and retains the assistant result and cards', () => {
  const result = '今日经济简报。\n```relay-card\n'
    + JSON.stringify({ type: 'briefing', data: { id: 'briefing-test', title: '经济简报', summary: '今日要点' } })
    + '\n```';
  const messages = extractMessagesFromFollowRecords({ records: [
    { event: inbox([{ content: [textPart('帮我安排每日简报')] }]) },
    { event: inbox([{ content: [textPart(scheduledBatch)] }]) },
    { event: { type: 'turn/start', data: { turn: 4 } } },
    { event: { type: 'assistant/message', seq: 10, data: {
      turn: 4, message: { role: 'assistant', content: [textPart(result)] },
    } } },
    { event: { type: 'turn/end', data: { turn: 4 } } },
  ] });
  assert.deepEqual(messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(messages[0].content, '帮我安排每日简报');
  assert.equal(messages[1].turnId, 4);
  assert.equal(messages[1].seq, 10);
  assert.match(messages[1].content, /今日经济简报/);
  assert.equal(messages[1].cards?.[0]?.type, 'briefing');
  assert.equal(messages[1].cards?.[0]?.data.id, 'briefing-test');
});

test('a mixed inbox splice keeps manual entries and filters each scheduled entry', () => {
  const messages = extractMessagesFromFollowRecords({ records: [inbox([
    { content: [textPart(scheduledBatch)] },
    { source: { kind: 'schedule' }, content: [textPart('后台任务的新格式')] },
    { content: [textPart('这次简报请加上来源')] },
    { content: [textPart(withContext(scheduledSingle))] },
  ])] });
  assert.deepEqual(messages.map((m) => m.content), ['这次简报请加上来源']);
});

test('generic snapshot history filters user schedule prompts including attachment entries', () => {
  const assistant = { id: 'reply', role: 'assistant', content: '简报已生成' };
  const messages = extractHistoryMessagesFromSnapshot({ value: { messages: [
    { id: 'scheduled', role: 'user', content: scheduledBatch },
    { id: 'single', role: 'user', content: withContext(scheduledSingle) },
    { id: 'source', role: 'user', source: { kind: 'schedule' }, content: '后台任务' },
    { id: 'source-file', role: 'user', source: { kind: 'schedule' }, content: '',
      attachments: [{ type: 'file', url: 'https://example.com/task.txt', name: 'task.txt' }] },
    { id: 'manual', role: 'user', content: '修改我的自动化任务' },
    assistant,
  ] } });
  assert.deepEqual(messages.map((m) => m.id), ['manual', 'reply']);
  assert.equal(messages[1].content, assistant.content);
});

test('paired turn history filters only the scheduled prompt and keeps its response', () => {
  const messages = extractHistoryMessagesFromSnapshot({ turns: [
    { prompt: scheduledBatch, response: '第一条简报' },
    { prompt: { source: { kind: 'schedule' }, content: '后台任务' }, response: '第二条简报' },
    { source: { kind: 'schedule' }, prompt: '后台任务', response: '第三条简报' },
    { prompt: '帮我设置提醒', response: '已设置' },
  ] });
  assert.deepEqual(messages.map((m) => m.content), ['第一条简报', '第二条简报', '第三条简报', '帮我设置提醒', '已设置']);
});

test('cached schedule bubbles are removed without changing assistant results or manual requests', () => {
  const ordinary = message('manual', 'user', '自动化任务里出现了 [SCHEDULE REMINDER BATCH]，请修复');
  const assistant = message('assistant', 'assistant', scheduledBatch);
  const cached = [
    message('batch', 'user', scheduledBatch),
    ordinary,
    message('single', 'user', withContext(scheduledSingle)),
    message('context', 'user', withContext('明早提醒我读论文')),
    assistant,
  ];
  const original = structuredClone(cached);
  const cleaned = sanitizeChatMessages(cached);
  assert.deepEqual(cleaned.map((m) => m.id), ['manual', 'context', 'assistant']);
  assert.equal(cleaned[1].content, '明早提醒我读论文');
  assert.equal(cleaned[0], ordinary);
  assert.equal(cleaned[2], assistant);
  assert.deepEqual(cached, original);
  assert.deepEqual(sanitizeChatMessages(cleaned), cleaned);
});

for (const preferIncomingOrder of [false, true]) {
  test(`history merge cannot restore scheduled bubbles (snapshot order: ${preferIncomingOrder})`, () => {
    const reply = { ...message('reply', 'assistant', '简报结果'), turnId: 7 };
    const existing = [reply, message('cached-task', 'user', scheduledBatch)];
    const incoming = [message('remote-task', 'user', withContext(scheduledBatch)), reply];
    const original = structuredClone({ existing, incoming });
    const merged = mergeHistoryLists(existing, incoming, preferIncomingOrder);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].id, reply.id);
    assert.equal(merged[0].role, 'assistant');
    assert.equal(merged[0].content, reply.content);
    assert.equal(merged[0].turnId, reply.turnId);
    assert.deepEqual({ existing, incoming }, original);
  });
}

test('merge early returns also clean cached or incoming schedule prompts', () => {
  const task = message('task', 'user', scheduledBatch);
  const manual = message('manual', 'user', '帮我看看任务结果');
  assert.deepEqual(mergeHistoryLists([task, manual], []), [manual]);
  assert.deepEqual(mergeHistoryLists([], [task, manual]), [manual]);
  assert.deepEqual(mergeHistoryLists([manual], [task], true), [manual]);
});
