import type { GoalItem, SessionRecord } from '../types/relay';

/** Give the real App a private, memory-only store before importing its module. */
export function installPreviewStorage(): Storage {
  const values = new Map<string, string>();
  const storage: Storage = {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(String(key)) ?? null,
    setItem: (key, value) => { values.set(String(key), String(value)); },
    removeItem: (key) => { values.delete(String(key)); },
    key: (index) => [...values.keys()][index] ?? null,
  };
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true });
  const put = (key: string, value: unknown) => storage.setItem(key, JSON.stringify(value));
  storage.setItem('relay_debug_cleared_v1', '1');
  put('relay_connection_config_v2', {
    mode: 'sandbox', serverUrl: '', wsEndpoint: '/api/remote.mux', token: '', model: '',
    workspace: '', sessionId: '', ntfyUrl: '', ntfyTopic: '',
  });
  put('relay_agent_profile_v1', { name: 'Muse', subtitle: '你的私人 AI 助理', avatarId: 'muse-pearl' });
  put('relay_theme_v2', 'light');
  const goals: GoalItem[] = [
    { id: 'sample-reading', title: '完成本周的文献阅读', category: 'productivity', status: 'active',
      notes: '把想法变成下一步行动', updatedAt: '刚刚', origin: 'user',
      milestones: [{ id: 'read-1', text: '整理三篇待读论文', done: true }, { id: 'read-2', text: '记录核心方法与启发', done: false }, { id: 'read-3', text: '完成组会分享', done: false }] },
    { id: 'sample-health', title: '每周跑步三次', category: 'health', status: 'active', notes: '保持自己的节奏', updatedAt: '今天', origin: 'user',
      milestones: [{ id: 'run-1', text: '周一轻松跑', done: true }, { id: 'run-2', text: '周三有氧训练', done: false }] },
    { id: 'sample-library', title: '整理个人知识库', category: 'productivity', status: 'active', notes: '让收藏的内容真正有用', updatedAt: '今天', origin: 'user',
      milestones: [{ id: 'lib-1', text: '归档最近的阅读笔记', done: false }, { id: 'lib-2', text: '建立主题索引', done: false }] },
  ];
  put('relay_goals_v1', goals);
  const session: SessionRecord = {
    id: 'studio-sample', title: '今天，也按自己的节奏来', source: 'local', updatedAt: '09:41', historyLoaded: true,
    messages: [
      { id: 'sample-user', role: 'user', content: '帮我安排一下今天的学习和运动吧。', timestamp: '09:41' },
      { id: 'sample-assistant', role: 'assistant', timestamp: '09:41', elapsedMs: 3200,
        content: '当然。今天不用排得太满，我们先完成三件重要的小事。\n\n**上午 · 留一段完整的专注时间**\n\n读完一篇论文，记下最有启发的方法。比起赶进度，先把问题想清楚。\n\n**下午 · 把想法往前推进一步**\n\n整理阅读笔记，完成今天最重要的一项任务。\n\n**傍晚 · 出门走走**\n\n留 30 分钟慢跑或散步，让自己从工作状态里慢慢切换出来。',
      },
    ],
  };
  put('relay_sessions_v1', [session]);
  put('relay_active_session_v1', session.id);
  const dateKey = new Date().toLocaleDateString('sv-SE');
  put('relay_reminders_v2', [
    { id: 'sample-reminder', title: '给自己留一段专注时间', dueLabel: '今天 15:00', dayGroup: 'today', priority: 'normal', channel: 'app', completed: false, note: '读完一篇论文，再记录一个值得继续想的问题。' },
  ]);
  put('relay_briefings_v2', [
    { id: 'sample-news', kind: 'news', title: '经济简报 · 每天看清一点变化', source: '示例简报', publishedAt: '今天 08:30', readMinutes: 2,
      summary: '从纷杂的信息里挑出值得关注的变化，留一点空间做自己的判断。', takeaways: ['关注长期趋势', '回到自己的目标', '保持独立思考'], relevanceNote: '为你整理的每日阅读', saved: false, url: '' },
    { id: 'sample-fashion', kind: 'news', title: '穿搭灵感 · 简单，也可以很有精神', source: '示例简报', publishedAt: '今天 08:30', readMinutes: 2,
      summary: '干净的配色、合适的版型，再加一件舒服的外套。找到适合自己的表达。', takeaways: ['少一点颜色', '多关注比例', '舒适优先'], relevanceNote: '日常生活里的小灵感', saved: true, url: '' },
  ]);
  put('relay_research_v1', [
    { id: 'sample-paper', title: '个人 Agent 的长期记忆与交互设计', category: 'paper', status: 'reading', progress: 45, venueOrSource: '阅读笔记 · 示例', notes: '从真实使用场景出发，记录值得验证的想法。', updatedAt: '今天' },
    { id: 'sample-idea', title: '让提醒变得更轻、更及时', category: 'idea', status: 'writing', progress: 25, notes: '把复杂的流程，变成舒服的日常体验。', updatedAt: '今天' },
  ]);
  put('relay_health_log_v1', { dateKey, sleepHours: 7.5, steps: 3600, waterCups: 4, exerciseMinutes: 25 });
  return storage;
}
