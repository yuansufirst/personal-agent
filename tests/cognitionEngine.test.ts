import assert from 'node:assert/strict';
import test, { beforeEach, afterEach } from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { createEventsApi } from '../server/events-api.mjs';
import {
  createCognitionEngine,
  createOpenAICompatibleJudge,
  filterEventForCognition,
  parseTriageDecision,
} from '../server/cognition-engine.mjs';

let directory: string;
let eventsDir: string;

const makeEvent = (suffix: string, overrides: Record<string, any> = {}) => {
  const now = Date.now();
  return {
    event_id: 'evt_' + suffix.repeat(64).slice(0, 64),
    source: 'android',
    device_id: 'phone_0123456789abcdef',
    event_type: 'notification',
    timestamp: new Date(now - 1000).toISOString(),
    occurred_at: now - 1000,
    captured_at: now - 900,
    enqueued_at: now - 800,
    payload: {
      package_name: 'com.tencent.mm',
      app: '微信',
      title: '课题组群',
      content: '明天下午三点开组会，请大家准备本周进展',
    },
    ...overrides,
  };
};

async function startHttpServer(handler: (req: any, res: any) => Promise<boolean>) {
  const server = createServer((req, res) => {
    void handler(req, res).then(handled => {
      if (!handled) {
        res.writeHead(404);
        res.end();
      }
    });
  });
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
  const address = server.address() as any;
  return {
    server,
    base: `http://127.0.0.1:${address.port}`,
    async stop() {
      server.closeAllConnections();
      await new Promise<void>(r => server.close(() => r()));
    },
  };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'relay-cognition-test-'));
  eventsDir = await mkdtemp(join(tmpdir(), 'relay-cognition-events-'));
});

afterEach(async () => {
  assert.ok(resolve(directory).startsWith(resolve(tmpdir()) + sep + 'relay-cognition-test-'));
  assert.ok(resolve(eventsDir).startsWith(resolve(tmpdir()) + sep + 'relay-cognition-events-'));
  await rm(directory, { recursive: true, force: true });
  await rm(eventsDir, { recursive: true, force: true });
});

test('rule pre-filter isolates finance notices, strips OTP/promo/low-signal noise, and applies mute rules', () => {
  assert.equal(
    filterEventForCognition(makeEvent('1', {
      payload: { package_name: 'com.eg.android.AlipayGphone', app: '支付宝', title: '支付成功', content: '付款36.00元' },
    })).reason,
    'finance_isolated',
  );
  assert.equal(
    filterEventForCognition(makeEvent('2', {
      payload: { package_name: 'com.tencent.mm', app: '微信', title: '微信支付', content: '微信支付收款20元' },
    })).reason,
    'finance_isolated',
  );
  assert.equal(
    filterEventForCognition(makeEvent('3', {
      payload: { package_name: 'com.android.mms', app: '短信', title: '1069000', content: '您的验证码是 482910，5分钟内有效' },
    })).reason,
    'otp_noise',
  );
  assert.equal(
    filterEventForCognition(makeEvent('4', {
      payload: { package_name: 'com.tencent.mm', app: '微信', title: '课题组群', content: '收到' },
    })).reason,
    'low_signal_reply',
  );
  assert.equal(
    filterEventForCognition(
      makeEvent('5', {
        payload: { package_name: 'com.tencent.mm', app: '微信', title: '闲聊灌水群', content: '今晚一起吃火锅吗' },
      }),
      [{ package_name: 'com.tencent.mm', keyword: '闲聊灌水群' }],
    ).reason,
    'user_muted',
  );
  const ok = filterEventForCognition(makeEvent('6'));
  assert.equal(ok.admitted, true);
  assert.equal(ok.bucketKey, 'com.tencent.mm::课题组群');
});

test('P2 events-api connects cleanly into P3 debounce batching and stays isolated if P3 throws', async () => {
  const judgeCalls: any[] = [];
  const cognition = await createCognitionEngine({
    directory,
    authorize: async () => true,
    mode: 'shadow',
    debounceMs: 60_000,
    judge: async input => {
      judgeCalls.push(input);
      return {
        decision: 'propose_task',
        reason: '明天下午开组会，适合提前整理进度',
        task: {
          dedupe_key: 'group_meeting_2026_12_15',
          title: '整理明天组会汇报',
          goal: '回顾上周记录并梳理本周实验结果',
          urgency: 'normal',
          action_scope: 'read_and_draft',
        },
      };
    },
  });

  const eventsApi = await createEventsApi({
    directory: eventsDir,
    authorize: async () => true,
    onEventAccepted: (record: any) => cognition.enqueueEvent(record.event),
  });

  const http = await startHttpServer(async (req, res) => {
    if (await eventsApi.handler(req, res)) return true;
    return cognition.handler(req, res);
  });

  try {
    // Two messages in the same group should be debounced into ONE judge call
    const res = await fetch(http.base + '/api/events/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        schemaVersion: 1,
        events: [
          makeEvent('a', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '课题组群', content: '明天下午三点开组会' } }),
          makeEvent('b', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '课题组群', content: '记得带上最新实验曲线图' } }),
        ],
      }),
    });
    assert.equal(res.status, 202);
    assert.equal(judgeCalls.length, 0);

    // Manual tick flushes debounce bucket immediately
    const tickRes = await fetch(http.base + '/api/cognition/tick', { method: 'POST' });
    assert.equal(tickRes.status, 200);
    assert.equal(judgeCalls.length, 1);
    assert.equal(judgeCalls[0].events.length, 2);

    const tasksBody = (await (await fetch(http.base + '/api/cognition/tasks')).json()) as any;
    // Even a legacy task proposal cannot create a task without review in shadow mode.
    assert.equal(tasksBody.count, 0);
    const decisions = await (await fetch(http.base + '/api/cognition/decisions')).json();
    assert.equal(decisions.items[0].skipped, 'shadow');
  } finally {
    await http.stop();
    await eventsApi.close();
    await cognition.close();
  }

  // Verify P2 ingest still returns 202 if onEventAccepted throws
  const brokenEventsApi = await createEventsApi({
    directory: eventsDir,
    authorize: async () => true,
    onEventAccepted: async () => {
      throw new Error('simulated P3 failure');
    },
  });
  const http2 = await startHttpServer(brokenEventsApi.handler);
  try {
    const res = await fetch(http2.base + '/api/events/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ schemaVersion: 1, event: makeEvent('c') }),
    });
    assert.equal(res.status, 202);
  } finally {
    await http2.stop();
    await brokenEventsApi.close();
  }
});

test('permission grading: read_and_draft runs silently while external_confirm requires explicit user confirmation', async () => {
  const mainAgentCalls: any[] = [];
  const memorySaves: any[] = [];
  let step = 0; let clock=Date.now();

  const cognition = await createCognitionEngine({
    directory, nowFn:()=>clock,
    authorize: async () => true,
    mode: 'silent_act',
    debounceMs: 0,
    saveMemory: async entry => {
      memorySaves.push(entry);
    },
    runMainAgent: async args => {
      mainAgentCalls.push(args);
      return { summary: `已完成：${args.task.title}` };
    },
    judge: async () => ({ decision: 'review' }),
    reviewEvent: async () => {
      step += 1;
      if (step === 1) {
        return {
          decision: 'remember',
          reason: '记录导师出差安排',
          memory_note: '导师下周二至周四去上海参会',
        };
      }
      if (step === 2) {
        return {
          decision: 'propose_task',
          reason: '只读查资料',
          task: {
            dedupe_key: 'lit_review_transformer',
            title: '检索相关论文',
            goal: '查找近期 3 篇稀疏注意力论文摘要',
            urgency: 'normal',
            action_scope: 'read_and_draft',
          },
        };
      }
      return {
        decision: 'propose_task',
        reason: '涉及对外发消息',
        task: {
          dedupe_key: 'reply_advisor_email',
          title: '给导师发确认邮件',
          goal: '发送下周组会改期确认邮件',
          urgency: 'high',
          action_scope: 'external_confirm',
        },
      };
    },
  });

  const http = await startHttpServer(cognition.handler);
  try {
    cognition.enqueueEvent(makeEvent('1', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '导师', content: '我下周去上海开会' } }));
    await cognition.flushPendingBatches();
    assert.equal(memorySaves.length, 1);

    cognition.enqueueEvent(makeEvent('2', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '论文群', content: '看看稀疏注意力最新论文' } }));
    await cognition.flushPendingBatches();
    cognition.enqueueEvent(makeEvent('3', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '邮件提醒', content: '请尽快回复导师邮件' } }));
    await cognition.flushPendingBatches();

    // Tick executes read_and_draft automatically, but MUST NOT execute external_confirm
    await cognition.tick();
    assert.equal(mainAgentCalls.length, 1);
    assert.equal(mainAgentCalls[0].permission, 'read_and_draft');
    assert.equal(mainAgentCalls[0].userConfirmed, false);

    const tasksBody = (await (await fetch(http.base + '/api/cognition/tasks')).json()) as any;
    const confirmTask = tasksBody.items.find((t: any) => t.dedupe_key === 'reply_advisor_email');
    assert.equal(confirmTask.status, 'awaiting_confirm');


    const confirm=(task:any,version:any)=>fetch(http.base + '/api/cognition/tasks/confirm',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({taskId:task.task_id,confirmationVersion:version})
    });
    assert.equal((await confirm(confirmTask,undefined)).status,409);
    assert.equal((await confirm(confirmTask,'stale')).status,409);
    assert.equal((await confirm(tasksBody.items.find((t:any)=>t.action_scope==='read_and_draft'),confirmTask.confirmationVersion)).status,409);
    clock+=601000;
    assert.equal((await confirm(confirmTask,confirmTask.confirmationVersion)).status,409);
    const refreshed=(await (await fetch(http.base+'/api/cognition/tasks')).json() as any).items.find((t:any)=>t.task_id===confirmTask.task_id);
    assert.equal(mainAgentCalls.length,1);
    cognition.enqueueEvent(makeEvent('4',{payload:{package_name:'com.tencent.mm',app:'微信',title:'邮件提醒',content:'另有一封邮件'}}));
    await cognition.flushPendingBatches();
    assert.equal((await confirm(refreshed,refreshed.confirmationVersion)).status,409);
    const latest=(await (await fetch(http.base+'/api/cognition/tasks')).json() as any).items.find((t:any)=>t.task_id===confirmTask.task_id);
    const confirmRes=await confirm(latest,latest.confirmationVersion);
    assert.equal((await confirm(latest,latest.confirmationVersion)).status,409);
    assert.equal((await confirm(refreshed,refreshed.confirmationVersion)).status,409);
    assert.equal(confirmRes.status, 200);
    assert.equal(mainAgentCalls.length, 2);
    assert.equal(mainAgentCalls[1].permission, 'external_confirm');
    assert.equal(mainAgentCalls[1].userConfirmed, true);
  } finally {
    await http.stop();
    await cognition.close();
  }
});

test('QQ outreach enforces per-topic cooldown while allowing unrestricted sending across distinct topics', async () => {
  let fakeNow = Date.parse('2026-12-15T15:30:00.000Z');
  const notifications: any[] = [];
  let callIndex = 0;

  const cognition = await createCognitionEngine({
    directory,
    authorize: async () => true,
    mode: 'active',
    debounceMs: 0,
    topicCooldownMs: 6 * 3600_000,
    nowFn: () => fakeNow,
    runMainAgent: async ({ task }) => ({ summary: `已整理 ${task.title}` }),
    sendNotification: async payload => {
      notifications.push(payload);
    },
    judge: async () => ({ decision: 'review' }),
    reviewEvent: async () => {
      callIndex += 1;
      // Calls 1 and 2 share the same dedupe_key (after task 1 is dismissed); call 3 is a distinct topic
      const dedupeKey = callIndex <= 2 ? 'same_meeting_topic' : 'another_topic';
      return {
        decision: 'propose_task',
        reason: '需要准备',
        task: {
          dedupe_key: dedupeKey,
          title: `事项 ${callIndex}`,
          goal: `处理事项 ${callIndex}`,
          urgency: 'normal',
          action_scope: 'read_and_draft',
        },
      };
    },
  });

  const http = await startHttpServer(cognition.handler);
  try {
    // First notification sends immediately (even late at night; phone handles DND)
    cognition.enqueueEvent(makeEvent('1', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '群1', content: '任务一' } }));
    await cognition.tick();
    assert.equal(notifications.length, 1);

    // Dismiss task 1 so a new task with the same dedupe_key can be created within cooldown window
    const tasksBody = (await (await fetch(http.base + '/api/cognition/tasks')).json()) as any;
    await fetch(http.base + '/api/cognition/tasks/dismiss', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ taskId: tasksBody.items[0].task_id }),
    });

    // 1 hour later: same topic is still inside 6h cooldown -> blocked
    fakeNow += 3600_000;
    cognition.enqueueEvent(makeEvent('2', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '群1', content: '任务一更新' } }));
    await cognition.tick();
    assert.equal(notifications.length, 1);

    // Different topic notifies immediately without a daily cap
    cognition.enqueueEvent(makeEvent('3', { payload: { package_name: 'com.tencent.mm', app: '微信', title: '群2', content: '任务二' } }));
    await cognition.tick();
    assert.equal(notifications.length, 2);

    // After 6h cooldown expires, the cooled-down topic can notify
    fakeNow += 6 * 3600_000;
    await cognition.tick();
    assert.equal(notifications.length, 3);
  } finally {
    await http.stop();
    await cognition.close();
  }
});

test('auth is fail-closed, feedback mute rules persist across restart, and OpenAI judge validates URLs & JSON', async () => {
  await assert.rejects(createCognitionEngine({ directory } as any), /authorize/);
  assert.throws(
    () => createOpenAICompatibleJudge({ baseUrl: 'http://169.254.169.254/latest', apiKey: 'test' }),
    /blocked/,
  );
  assert.throws(
    () => createOpenAICompatibleJudge({ baseUrl: 'http://example.com/v1', apiKey: 'test' }),
    /https/,
  );

  // OpenAI judge parses markdown-fenced JSON cleanly
  const mockJudge = createOpenAICompatibleJudge({
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'unit-test-token',
    model: 'deepseek-chat',
    fetchImpl: (async () => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            message: {
              content: '```json\n{"decision":"remember","reason":"长期信息","memory_note":"周五截稿"}\n```',
            },
          },
        ],
      }),
    })) as any,
  });
  const parsed = await mockJudge({
    events: [makeEvent('a')],
    context: null,
    activeTasks: [],
    waitingClues: [],
    feedbackHints: [],
    now: Date.now(),
  });
  assert.equal(parsed.decision, 'remember');
  assert.equal(parsed.memory_note, '周五截稿');
  assert.equal(parseTriageDecision('not-json').decision, 'ignore');

  // Auth + feedback mute rule persistence across restart
  let allow = false;
  let engine = await createCognitionEngine({
    directory,
    authorize: async () => allow,
    mode: 'shadow',
  });
  let http = await startHttpServer(engine.handler);
  try {
    assert.equal((await fetch(http.base + '/api/cognition/status')).status, 403);
    assert.equal((await fetch(http.base + '/api/cognition/decisions')).status, 403);

    allow = true;
    const modeRes = await fetch(http.base + '/api/cognition/mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'silent_act' }),
    });
    assert.equal(modeRes.status, 200);

    const fbRes = await fetch(http.base + '/api/cognition/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rating: 'mute_similar',
        muteRule: { package_name: 'com.tencent.mm', keyword: '广告推广群' },
      }),
    });
    assert.equal(fbRes.status, 200);
  } finally {
    await http.stop();
    await engine.close();
  }

  // Reload engine from disk and confirm mode & mute rule persisted
  engine = await createCognitionEngine({
    directory,
    authorize: async () => true,
    mode: 'shadow',
  });
  http = await startHttpServer(engine.handler);
  try {
    const status = (await (await fetch(http.base + '/api/cognition/status')).json()) as any;
    assert.equal(status.mode, 'silent_act');
    assert.equal(status.muteRulesCount, 1);

    const suppressed = engine.enqueueEvent(
      makeEvent('z', {
        payload: { package_name: 'com.tencent.mm', app: '微信', title: '广告推广群', content: '明天有活动' },
      }),
    ) as any;
    assert.equal(suppressed.admitted, false);
    assert.equal(suppressed.reason, 'user_muted');
  } finally {
    await http.stop();
    await engine.close();
  }
});

test('a group request can be vetoed even when the screener tried to assign it to the user', async () => {
  const event = makeEvent('b', { payload: { app: '微信', title: '科技组织群', content: '小李，请把报名表交给我' } });
  const calls: any[] = [];
  const engine = await createCognitionEngine({
    directory, authorize: () => true, mode: 'active',
    judge: () => ({ decision: 'propose_task', reason: '报名', task: { title: '报名', goal: '填表', urgency: 'high' } }),
    getContext: () => '用户没有参加这次活动',
    runMainAgent: input => {
      calls.push(input);
      return '{"decision":"ignore","reason":"他人的任务"}';
    },
    sendNotification: value => calls.push(value),
  });
  try {
    engine.enqueueEvent(event);
    const [result] = (await engine.flushPendingBatches()) as Array<{ decision?: string } | null>;
    await engine.tick();
    assert.ok(result);
    assert.equal(result.decision, 'ignore');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].phase, 'review');
    assert.equal(calls[0].events[0].payload.content, event.payload.content);
    assert.equal(calls[0].context, '用户没有参加这次活动');
    assert.equal(calls[0].screeningReason, '报名');
    assert.equal(calls[0].userConfirmed, false);
  } finally { await engine.close(); }
});

test('review defines the actual task, preserves evidence across restart and honors silent completion', async () => {
  const event = makeEvent('a');
  const calls: any[] = [];
  const options = {
    directory, authorize: () => true, mode: 'active',
    judge: () => ({ decision: 'review', reason: '全员会议' }),
    reviewEvent: () => ({ decision: 'propose_task', reason: '用户需要汇报',
      task: { title: '准备材料', goal: '草拟提纲', action_scope: 'read_and_draft' } }),
    getContext: ({ events }: any) => events[0].payload.content,
    runMainAgent: (input: any) => { calls.push(input); return { notify_user: false, summary: '静默准备' }; },
    sendNotification: (input: any) => calls.push(input),
  };
  const first = await createCognitionEngine(options);
  try {
    first.enqueueEvent(event);
    await first.flushPendingBatches();
    assert.equal(calls.length, 0);
  } finally { await first.close(); }
  const second = await createCognitionEngine(options);
  try {
    await second.tick();
    await second.tick();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].phase, 'execute');
    assert.equal(calls[0].task.goal, '草拟提纲');
    assert.equal(calls[0].context, event.payload.content);
    assert.equal(calls[0].events[0].event_id, event.event_id);
  } finally { await second.close(); }
});
