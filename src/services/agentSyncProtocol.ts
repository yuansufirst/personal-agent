import type {
  AgentAppSyncPayload,
  BriefingItem,
  GoalCategory,
  GoalItem,
  HealthConfig,
  HealthDailyLog,
  InteractiveCard,
  ReminderItem,
  ResearchItem,
} from '../types/relay';
import { parseScheduleTiming, pruneExpiredSchedules } from './scheduleCalendar';
import { briefingDeletionKeys } from './appSyncLedger';

const VALID_GOAL_CATEGORIES = new Set<GoalCategory>([
  'health',
  'productivity',
  'interest',
  'finance',
  'others',
]);

export function normalizeGoalCategory(raw?: unknown): GoalCategory | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase();
  if (VALID_GOAL_CATEGORIES.has(cleaned as GoalCategory)) {
    return cleaned as GoalCategory;
  }
  if (/^(健康|运动|睡眠|健身|体能|饮食|作息)$/.test(cleaned)) return 'health';
  if (/^(效率|工作|学习|科研|论文|项目|开发|生产力)$/.test(cleaned)) return 'productivity';
  if (/^(兴趣|阅读|爱好|电影|音乐|旅行|创作|游戏)$/.test(cleaned)) return 'interest';
  if (/^(财务|理财|投资|储蓄|预算|消费|经济)$/.test(cleaned)) return 'finance';
  if (/^(其他|综合|日常)$/.test(cleaned)) return 'others';
  return undefined;
}

/**
 * Classifies a goal into one of the 5 standard categories.
 * Prefers the explicit `category` assigned by the cloud Agent, then checks notes/title keywords.
 */
export function inferGoalCategory(
  goal: Pick<GoalItem, 'category' | 'title' | 'notes'>
): GoalCategory {
  const explicit = normalizeGoalCategory(goal.category);
  if (explicit) return explicit;

  const fromNotes = normalizeGoalCategory(goal.notes);
  if (fromNotes) return fromNotes;

  const haystack = `${goal.title || ''} ${goal.notes || ''}`.toLowerCase();
  if (
    /(health|sleep|run|gym|workout|walk|water|diet|weight|健康|睡眠|入睡|跑步|运动|健身|锻炼|饮水|步数|减脂|作息|体检)/i.test(
      haystack
    )
  ) {
    return 'health';
  }
  if (
    /(finance|invest|budget|saving|money|stock|fund|财务|理财|定投|储蓄|预算|记账|存款|基金|股票|收入)/i.test(
      haystack
    )
  ) {
    return 'finance';
  }
  if (
    /(interest|hobby|book|read|music|movie|travel|photo|draw|piano|guitar|兴趣|阅读|读书|看书|电影|音乐|摄影|旅行|画画|吉他|钢琴|游戏|爱好)/i.test(
      haystack
    )
  ) {
    return 'interest';
  }
  if (
    /(productivity|paper|research|experiment|code|project|work|study|thesis|career|deadline|效率|论文|科研|实验|工作|项目|代码|学习|复习|备考|报告|复盘|写作|开发)/i.test(
      haystack
    )
  ) {
    return 'productivity';
  }
  return 'others';
}

function nowHHMM(): string {
  return new Date().toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function normTitle(s: string): string {
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function matchesIdentifierOrTitle(
  itemId: string,
  itemTitle: string,
  targets: string[]
): boolean {
  const nId = normTitle(itemId);
  const nTitle = normTitle(itemTitle);
  for (const raw of targets) {
    const q = normTitle(String(raw || ''));
    if (!q) continue;
    if (nId === q || nTitle === q) return true;
    if (q.length >= 3 && (nTitle.includes(q) || q.includes(nTitle))) return true;
  }
  return false;
}

/**
 * Extracts ```relay-sync ... ``` blocks emitted by the cloud Agent and returns
 * the cleaned user-facing message text + parsed sync payloads.
 */
export function extractAgentSyncPayloads(rawText: string): {
  cleanText: string;
  syncPayloads: AgentAppSyncPayload[];
} {
  const syncPayloads: AgentAppSyncPayload[] = [];
  const blocksToStrip: string[] = [];

  const syncRegex = /```relay[-_]sync\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;

  while ((match = syncRegex.exec(rawText)) !== null) {
    blocksToStrip.push(match[0]);
    const body = match[1].trim();
    try {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item && typeof item === 'object') {
          syncPayloads.push(item as AgentAppSyncPayload);
        }
      }
    } catch {
      // Ignore partial JSON while streaming
    }
  }

  let cleanText = rawText;
  for (const block of blocksToStrip) {
    cleanText = cleanText.replace(block, '');
  }
  cleanText = cleanText.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, syncPayloads };
}

export interface AppStateSnapshotInput {
  goals: GoalItem[];
  reminders: ReminderItem[];
  briefings: BriefingItem[];
  researchItems?: ResearchItem[];
  healthLog: HealthDailyLog;
  healthConfig: HealthConfig;
}

/**
 * Compact, hidden context block appended when App state initializes or changes
 * so the cloud Agent knows the user's latest Goals, Calendar/Reminders,
 * Research items, Feed items, and Health progress without breaking KV prefix caches
 * with per-second timestamps or redundant identical snapshots.
 */
export function buildAppStateContextHeader(input: AppStateSnapshotInput): string {
  const { goals, briefings, healthLog, healthConfig, researchItems = [] } = input;
  const activeReminders = pruneExpiredSchedules(input.reminders).items;

  const pendingReminders = activeReminders.filter((r) => !r.completed);
  const doneReminders = activeReminders.filter((r) => r.completed);

  // Static header & instructions FIRST so any shared prefix remains cache-stable
  const lines: string[] = [
    '[Relay App 自动状态同步]',
    '科研写入规则: 用户提出或补充需要保留的科研想法、实验方案、论文笔记时，写入 Research：addResearch（category: idea | experiment | paper），修改已有条目用 updateResearch（优先 id，或 matchTitle 精确标题），删除用 deleteResearchIds（精确 id 或标题）。新增时 notes 写入实际内容；补充已有笔记用 appendNotes，不覆盖原文。只有明确重写完整笔记时才用 notes；notesTruncated=true 表示这里只展示了部分原文，不能用摘要覆盖完整笔记。科研条目与 Goals 目标、Feeds 文献简报分别维护，不能仅在聊天中声称已保存。普通问答不必创建条目。',
    '科研同步示例: ```relay-sync {"addResearch":[{"title":"待验证的科研想法","category":"idea","notes":"研究问题、假设和验证方法"}],"updateResearch":[{"id":"已有条目id","appendNotes":"新增对照实验的设计和下一步验证方法","progress":25}],"deleteResearchIds":[]} ```',
    '写入与删改指令: 如需自动向 App 新增/修改/删除提醒或日程、目标、科研条目、论文简报，请在回复末尾附带 ```relay-sync JSON 块（支持 addResearch / updateResearch / deleteResearchIds / addReminders / updateReminders / deleteReminderIds / completeReminderIds / addGoals / updateGoals / deleteGoalIds / completeMilestoneMatches / addBriefings / deleteBriefingIds / updateHealth）。新增或修改目标时请自动归类并设置 category（取值 health | productivity | interest | finance | others）。日程请尽量附带标准 ISO startTime/endTime，日历时间一过前端会自动移除，新增提醒会自动安排手机通知栏提醒。',
  ];

  // Calendar Schedules & Reminders
  if (pendingReminders.length > 0) {
    lines.push(
      `当前日程与提醒(${pendingReminders.length}): ` +
        pendingReminders
          .slice(0, 12)
          .map((r) => {
            const tag = r.source === 'calendar' ? '日历' : '提醒';
            const loc = r.location ? `, @${r.location}` : '';
            return `[ ] [${tag}] ${r.title} (${r.dueLabel}${loc}, id:${r.id}${r.priority === 'high' ? ', 重要' : ''})`;
          })
          .join(' | ')
    );
  } else {
    lines.push('当前日程与提醒(0): 无');
  }

  if (doneReminders.length > 0) {
    lines.push(
      `已完成提醒(${doneReminders.length}): ` +
        doneReminders
          .slice(0, 6)
          .map((r) => `[x] ${r.title} (id:${r.id})`)
          .join(' | ')
    );
  }

  // Goals & Milestones completion progress
  if (goals.length > 0) {
    const goalSummaries = goals.slice(0, 8).map((g) => {
      const done = g.milestones.filter((m) => m.done).length;
      const total = g.milestones.length;
      const cat = inferGoalCategory(g);
      const msStr =
        total > 0
          ? ` {${g.milestones.map((m) => `${m.done ? '[x]' : '[ ]'}${m.text}`).join('; ')}}`
          : '';
      return `[${cat}] ${g.title} (${done}/${total}, id:${g.id})${msStr}`;
    });
    lines.push(`当前目标(${goals.length}): ${goalSummaries.join(' | ')}`);
  } else {
    lines.push('当前目标(0): 无');
  }

  // Recent Feeds / Briefings
  if (briefings.length > 0) {
    lines.push(
      `已有简报(${briefings.length}, 收藏${briefings.filter((b) => b.saved).length}): ` +
        briefings
          .slice(0, 5)
          .map((b) => `${b.saved ? '★' : ''}${b.title.slice(0, 28)} (id:${b.id})`)
          .join(' | ')
    );
  }

  lines.push(`科研工作台 Research(${researchItems.length}): ` + (researchItems.length
    ? researchItems.slice(0, 20).map(item => JSON.stringify({ id: item.id, title: item.title,
      category: item.category, status: item.status, progress: item.progress,
      notes: item.notes.slice(0, 3000), notesTruncated: item.notes.length > 3000, venueOrSource: item.venueOrSource, url: item.url })).join(' | ')
    : '无'));

  // Today's health snapshot
  lines.push(
    `今日健康(${healthLog.dateKey}): 睡眠 ${healthLog.sleepHours.toFixed(1)}/${healthConfig.sleepGoalHours}h, 步数 ${healthLog.steps}/${healthConfig.stepsGoal}, 饮水 ${healthLog.waterCups}/${healthConfig.waterGoalCups}杯, 运动 ${healthLog.exerciseMinutes}m`
  );

  lines.push('[/Relay App 自动状态同步]');
  return lines.join('\n');
}

export interface AppliedSyncSummary {
  addedResearch: number;
  updatedResearch: number;
  deletedResearch: number;
  addedBriefings: number;
  deletedBriefings: number;
  addedReminders: number;
  updatedReminders: number;
  deletedReminders: number;
  completedReminders: number;
  addedGoals: number;
  updatedGoals: number;
  deletedGoals: number;
  updatedHealth: boolean;
}

export interface AppSyncApplyResult {
  nextBriefings: BriefingItem[];
  nextReminders: ReminderItem[];
  nextGoals: GoalItem[];
  nextResearchItems: ResearchItem[];
  deletedBriefingItems: BriefingItem[];
  nextHealthLog: HealthDailyLog;
  addedReminderItems: ReminderItem[];
  updatedReminderItems: ReminderItem[];
  deletedReminderIds: string[];
  summary: AppliedSyncSummary;
  changed: boolean;
}

/**
 * Applies structured cards (`briefing`, `reminder`, `goal`) and `relay-sync` payloads
 * (including create, update, complete, and delete) automatically into App state.
 */
export function applyAgentUpdatesToAppState(
  current: {
    briefings: BriefingItem[];
    reminders: ReminderItem[];
    goals: GoalItem[];
    researchItems?: ResearchItem[];
    deletedBriefingKeys?: ReadonlySet<string>;
    healthLog: HealthDailyLog;
  },
  cards: InteractiveCard[] = [],
  syncPayloads: AgentAppSyncPayload[] = []
): AppSyncApplyResult {
  const nowMs = Date.now();
  let nextBriefings = [...current.briefings];
  let nextReminders = [...current.reminders];
  let nextGoals = [...current.goals];
  let nextResearchItems = [...(current.researchItems || [])];
  const deletedBriefingItems: BriefingItem[] = [];
  let nextHealthLog = { ...current.healthLog };

  const addedReminderItems: ReminderItem[] = [];
  const updatedReminderItems: ReminderItem[] = [];
  const deletedReminderIds: string[] = [];

  const summary: AppliedSyncSummary = {
    addedResearch: 0, updatedResearch: 0, deletedResearch: 0,
    addedBriefings: 0,
    deletedBriefings: 0,
    addedReminders: 0,
    updatedReminders: 0,
    deletedReminders: 0,
    completedReminders: 0,
    addedGoals: 0,
    updatedGoals: 0,
    deletedGoals: 0,
    updatedHealth: false,
  };

  const upsertBriefing = (item: BriefingItem) => {
    if (briefingDeletionKeys(item).some(key => current.deletedBriefingKeys?.has(key))) return;
    const key = normTitle(item.title);
    if (!key) return;
    const exists = nextBriefings.some((b) => b.id === item.id || normTitle(b.title) === key);
    if (!exists) {
      nextBriefings = [{ ...item, origin: 'agent' }, ...nextBriefings];
      summary.addedBriefings += 1;
    }
  };

  const upsertReminder = (item: ReminderItem) => {
    const key = normTitle(item.title);
    if (!key) return;
    const existsIdx = nextReminders.findIndex(
      (r) => r.id === item.id || (normTitle(r.title) === key && !r.completed)
    );
    if (existsIdx === -1) {
      const normalizedItem: ReminderItem = { ...item, origin: item.origin || 'agent' };
      nextReminders = [normalizedItem, ...nextReminders];
      addedReminderItems.push(normalizedItem);
      summary.addedReminders += 1;
    } else {
      // Update timing/note if agent re-emitted the same reminder with updated details
      const existing = nextReminders[existsIdx];
      const merged: ReminderItem = {
        ...existing,
        dueLabel: item.dueLabel || existing.dueLabel,
        dayGroup: item.dayGroup || existing.dayGroup,
        startAtMs: item.startAtMs ?? existing.startAtMs,
        endAtMs: item.endAtMs ?? existing.endAtMs,
        allDay: item.allDay ?? existing.allDay,
        location: item.location ?? existing.location,
        priority: item.priority || existing.priority,
        note: item.note ?? existing.note,
        repeat: item.repeat ?? existing.repeat,
      };
      if (
        merged.dueLabel !== existing.dueLabel ||
        merged.startAtMs !== existing.startAtMs ||
        merged.note !== existing.note ||
        merged.priority !== existing.priority
      ) {
        nextReminders = nextReminders.map((r, i) => (i === existsIdx ? merged : r));
        updatedReminderItems.push(merged);
        summary.updatedReminders += 1;
      }
    }
  };

  const upsertGoal = (item: GoalItem) => {
    const key = normTitle(item.title);
    if (!key) return;
    const resolvedCategory = inferGoalCategory(item);
    const existsIdx = nextGoals.findIndex(
      (g) => g.id === item.id || normTitle(g.title) === key
    );
    if (existsIdx === -1) {
      nextGoals = [{ ...item, category: resolvedCategory, origin: 'agent' }, ...nextGoals];
      summary.addedGoals += 1;
    } else {
      const existing = nextGoals[existsIdx];
      const existingSet = new Set(existing.milestones.map((m) => normTitle(m.text)));
      const extraMs = item.milestones.filter((m) => !existingSet.has(normTitle(m.text)));
      const nextCat = normalizeGoalCategory(item.category) ?? existing.category ?? resolvedCategory;
      if (extraMs.length > 0 || nextCat !== existing.category) {
        nextGoals = nextGoals.map((g, idx) =>
          idx === existsIdx
            ? {
                ...g,
                category: nextCat,
                updatedAt: nowHHMM(),
                milestones: [...g.milestones, ...extraMs],
              }
            : g
        );
        summary.updatedGoals += 1;
      }
    }
  };

  // 1. Auto-ingest InteractiveCards emitted in the reply
  for (const card of cards) {
    if (card.type === 'briefing') {
      upsertBriefing(card.data);
    } else if (card.type === 'reminder') {
      const timing = parseScheduleTiming(
        {
          startAtMs: card.data.startAtMs,
          endAtMs: card.data.endAtMs,
          dueLabel: card.data.dueLabel,
          dayGroup: card.data.dayGroup,
          allDay: card.data.allDay,
        },
        nowMs
      );
      upsertReminder({
        ...card.data,
        dueLabel: timing.dueLabel,
        dayGroup: timing.dayGroup,
        startAtMs: timing.startAtMs,
        endAtMs: timing.endAtMs,
        allDay: timing.allDay,
      });
    } else if (card.type === 'goal') {
      upsertGoal(card.data);
    }
  }

  // 2. Auto-ingest explicit ```relay-sync payloads
  for (const payload of syncPayloads) {
    if (!payload || typeof payload !== 'object') continue;
    const researchPatch = (raw: Record<string, unknown>): Partial<ResearchItem> => {
      const patch: Partial<ResearchItem> = {};
      if (typeof raw.title === 'string' && raw.title.trim()) patch.title = raw.title.trim();
      if (['paper', 'experiment', 'idea'].includes(String(raw.category))) patch.category = raw.category as ResearchItem['category'];
      if (['reading', 'running', 'writing', 'archived'].includes(String(raw.status))) patch.status = raw.status as ResearchItem['status'];
      if (typeof raw.progress === 'number' && Number.isFinite(raw.progress)) patch.progress = Math.max(0, Math.min(100, Math.round(raw.progress)));
      for (const key of ['notes', 'venueOrSource', 'url'] as const) if (typeof raw[key] === 'string') patch[key] = raw[key].trim();
      return patch;
    };
    const researchIndex = (raw: { id?: string; matchTitle?: string }) => {
      if (typeof raw.id === 'string' && raw.id.trim()) return nextResearchItems.findIndex(item => item.id === raw.id!.trim());
      if (typeof raw.matchTitle === 'string' && raw.matchTitle.trim()) return nextResearchItems.findIndex(item => normTitle(item.title) === normTitle(raw.matchTitle!));
      return -1;
    };
    const updateResearch = (index: number, patch: Partial<ResearchItem>) => {
      if (index < 0) return;
      const existing = nextResearchItems[index];
      if (!Object.entries(patch).some(([key, value]) => existing[key as keyof ResearchItem] !== value)) return;
      nextResearchItems[index] = { ...existing, ...patch, updatedAt: nowHHMM() };
      summary.updatedResearch++;
    };
    if (Array.isArray(payload.addResearch)) for (const raw of payload.addResearch) {
      if (!raw || typeof raw.title !== 'string' || !raw.title.trim()) continue;
      const patch = researchPatch(raw);
      let index = researchIndex(raw);
      if (index < 0) index = researchIndex({ matchTitle: raw.title });
      if (index >= 0) updateResearch(index, patch);
      else {
        const category = patch.category || 'idea';
        nextResearchItems.unshift({ id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim()
          : `res-ag-${globalThis.crypto?.randomUUID?.() || `${nowMs.toString(36)}-${Math.random().toString(36).slice(2)}`}`,
          title: raw.title.trim(), category, status: patch.status || (category === 'paper' ? 'reading' : 'running'),
          progress: patch.progress ?? 0, notes: patch.notes || '', venueOrSource: patch.venueOrSource, url: patch.url, updatedAt: nowHHMM() });
        summary.addedResearch++;
      }
    }
    if (Array.isArray(payload.updateResearch)) for (const raw of payload.updateResearch) {
      if (raw && typeof raw === 'object') {
        const index = researchIndex(raw);
        const patch = researchPatch(raw);
        if (index >= 0 && typeof raw.appendNotes === 'string' && raw.appendNotes.trim()) {
          const base = patch.notes ?? nextResearchItems[index].notes;
          const added = raw.appendNotes.trim();
          patch.notes = base.includes(added) ? base : [base, added].filter(Boolean).join('\n\n');
        }
        updateResearch(index, patch);
      }
    }
    if (Array.isArray(payload.deleteResearchIds)) {
      const targets = new Set(payload.deleteResearchIds.filter(value => typeof value === 'string' && value.trim()).map(normTitle));
      const before = nextResearchItems.length;
      nextResearchItems = nextResearchItems.filter(item => !targets.has(normTitle(item.id)) && !targets.has(normTitle(item.title)));
      summary.deletedResearch += before - nextResearchItems.length;
    }
    if (Array.isArray(payload.addBriefings)) {
      payload.addBriefings.forEach((b, idx) => {
        if (!b || typeof b.title !== 'string' || !b.title.trim()) return;
        upsertBriefing({
          id: b.id || `brief-ag-${Date.now().toString(36)}-${idx}`,
          kind: b.kind === 'news' ? 'news' : 'paper',
          title: b.title.trim(),
          source: b.source?.trim() || 'AI 助理汇报',
          identifier: b.identifier,
          publishedAt: b.publishedAt || `今天 ${nowHHMM()}`,
          readMinutes: typeof b.readMinutes === 'number' ? b.readMinutes : 3,
          summary: b.summary?.trim() || b.title.trim(),
          takeaways: Array.isArray(b.takeaways) ? b.takeaways.filter(Boolean) : [],
          relevanceNote: b.relevanceNote || '',
          saved: false,
          url: b.url || '',
          origin: 'agent',
        });
      });
    }

    if (Array.isArray(payload.deleteBriefingIds) && payload.deleteBriefingIds.length > 0) {
      const targets = payload.deleteBriefingIds.map(String);
      const before = nextBriefings.length;
      deletedBriefingItems.push(...nextBriefings.filter(b => matchesIdentifierOrTitle(b.id, b.title, targets)));
      nextBriefings = nextBriefings.filter(
        (b) => !matchesIdentifierOrTitle(b.id, b.title, targets)
      );
      summary.deletedBriefings += before - nextBriefings.length;
    }

    if (Array.isArray(payload.addReminders)) {
      payload.addReminders.forEach((r, idx) => {
        if (!r || typeof r.title !== 'string' || !r.title.trim()) return;
        const timing = parseScheduleTiming(
          {
            startAtMs: r.startAtMs,
            endAtMs: r.endAtMs,
            startTime: r.startTime,
            endTime: r.endTime,
            dueLabel: r.dueLabel,
            dayGroup: r.dayGroup,
            allDay: r.allDay,
          },
          nowMs
        );
        upsertReminder({
          id: r.id || `rem-ag-${Date.now().toString(36)}-${idx}`,
          title: r.title.trim(),
          dueLabel: timing.dueLabel,
          dayGroup: timing.dayGroup,
          startAtMs: timing.startAtMs,
          endAtMs: timing.endAtMs,
          allDay: timing.allDay,
          location: r.location?.trim() || undefined,
          source: r.isCalendarEvent ? 'calendar' : 'reminder',
          priority: r.priority === 'high' ? 'high' : 'normal',
          channel:
            r.channel === 'ntfy' || r.channel === 'browser' ? r.channel : 'app',
          completed: false,
          note: r.note,
          repeat: r.repeat,
          origin: 'agent',
        });
      });
    }

    if (Array.isArray(payload.updateReminders) && payload.updateReminders.length > 0) {
      for (const patch of payload.updateReminders) {
        if (!patch || typeof patch !== 'object') continue;
        const matchTargets: string[] = [];
        if (patch.id) matchTargets.push(patch.id);
        if (patch.matchTitle) matchTargets.push(patch.matchTitle);
        if (!patch.id && !patch.matchTitle && patch.title) matchTargets.push(patch.title);
        if (matchTargets.length === 0) continue;

        let idx = nextReminders.findIndex(
          (r) =>
            (patch.id && normTitle(r.id) === normTitle(patch.id)) ||
            (patch.matchTitle && normTitle(r.title) === normTitle(patch.matchTitle))
        );
        if (idx === -1) {
          idx = nextReminders.findIndex((r) =>
            matchesIdentifierOrTitle(r.id, r.title, matchTargets)
          );
        }
        if (idx === -1) continue;

        const existing = nextReminders[idx];
        const hasTimingPatch =
          patch.startAtMs !== undefined ||
          patch.endAtMs !== undefined ||
          patch.startTime !== undefined ||
          patch.endTime !== undefined ||
          patch.dueLabel !== undefined ||
          patch.dayGroup !== undefined ||
          patch.allDay !== undefined;

        const timing = hasTimingPatch
          ? parseScheduleTiming(
              {
                startAtMs: patch.startAtMs,
                endAtMs: patch.endAtMs,
                startTime: patch.startTime,
                endTime: patch.endTime,
                dueLabel: patch.dueLabel,
                dayGroup: patch.dayGroup ?? existing.dayGroup,
                allDay: patch.allDay ?? existing.allDay,
              },
              nowMs
            )
          : null;

        const updated: ReminderItem = {
          ...existing,
          title: patch.title?.trim() || existing.title,
          dueLabel: timing ? timing.dueLabel : existing.dueLabel,
          dayGroup: timing ? timing.dayGroup : existing.dayGroup,
          startAtMs: timing ? timing.startAtMs : existing.startAtMs,
          endAtMs: timing ? timing.endAtMs : existing.endAtMs,
          allDay: timing ? timing.allDay : existing.allDay,
          location: patch.location !== undefined ? patch.location.trim() || undefined : existing.location,
          priority:
            patch.priority === 'high' || patch.priority === 'normal'
              ? patch.priority
              : existing.priority,
          channel:
            patch.channel === 'app' || patch.channel === 'browser' || patch.channel === 'ntfy'
              ? patch.channel
              : existing.channel,
          note: patch.note !== undefined ? patch.note : existing.note,
          repeat: patch.repeat !== undefined ? patch.repeat : existing.repeat,
          completed: patch.completed !== undefined ? Boolean(patch.completed) : existing.completed,
        };

        nextReminders = nextReminders.map((r, i) => (i === idx ? updated : r));
        updatedReminderItems.push(updated);
        summary.updatedReminders += 1;
      }
    }

    if (Array.isArray(payload.completeReminderIds) && payload.completeReminderIds.length > 0) {
      const targets = payload.completeReminderIds.map(String);
      nextReminders = nextReminders.map((r) => {
        if (!r.completed && matchesIdentifierOrTitle(r.id, r.title, targets)) {
          summary.completedReminders += 1;
          deletedReminderIds.push(r.id);
          return { ...r, completed: true };
        }
        return r;
      });
    }

    const deleteTargets = [
      ...(Array.isArray(payload.deleteReminderIds) ? payload.deleteReminderIds : []),
      ...(Array.isArray(payload.removeReminders) ? payload.removeReminders : []),
    ].map(String);

    if (deleteTargets.length > 0) {
      const kept: ReminderItem[] = [];
      for (const r of nextReminders) {
        if (matchesIdentifierOrTitle(r.id, r.title, deleteTargets)) {
          deletedReminderIds.push(r.id);
          summary.deletedReminders += 1;
        } else {
          kept.push(r);
        }
      }
      nextReminders = kept;
    }

    if (Array.isArray(payload.addGoals)) {
      payload.addGoals.forEach((g, idx) => {
        if (!g || typeof g.title !== 'string' || !g.title.trim()) return;
        const milestones = Array.isArray(g.milestones)
          ? g.milestones
              .map((m, mIdx) => {
                if (typeof m === 'string') {
                  return m.trim()
                    ? {
                        id: `ms-ag-${Date.now().toString(36)}-${idx}-${mIdx}`,
                        text: m.trim(),
                        done: false,
                      }
                    : null;
                }
                if (m && typeof m === 'object' && typeof m.text === 'string' && m.text.trim()) {
                  return {
                    id: m.id || `ms-ag-${Date.now().toString(36)}-${idx}-${mIdx}`,
                    text: m.text.trim(),
                    done: Boolean(m.done),
                  };
                }
                return null;
              })
              .filter((x): x is { id: string; text: string; done: boolean } => Boolean(x))
          : [];
        upsertGoal({
          id: g.id || `goal-ag-${Date.now().toString(36)}-${idx}`,
          title: g.title.trim(),
          category:
            normalizeGoalCategory(g.category) ||
            inferGoalCategory({ title: g.title.trim(), notes: g.notes?.trim() }),
          notes: g.notes?.trim() || undefined,
          status: 'active',
          updatedAt: nowHHMM(),
          milestones,
          origin: 'agent',
        });
      });
    }

    if (Array.isArray(payload.updateGoals) && payload.updateGoals.length > 0) {
      for (const patch of payload.updateGoals) {
        if (!patch || typeof patch !== 'object') continue;
        const targets = [patch.id, patch.matchTitle, patch.title].filter(Boolean) as string[];
        if (targets.length === 0) continue;
        const idx = nextGoals.findIndex((g) =>
          matchesIdentifierOrTitle(g.id, g.title, targets)
        );
        if (idx === -1) continue;
        const existing = nextGoals[idx];
        const extraMs = Array.isArray(patch.addMilestones)
          ? patch.addMilestones
              .filter((t) => typeof t === 'string' && t.trim())
              .filter((t) => !existing.milestones.some((m) => normTitle(m.text) === normTitle(t)))
              .map((t, mIdx) => ({
                id: `ms-up-${Date.now().toString(36)}-${mIdx}`,
                text: t.trim(),
                done: false,
              }))
          : [];
        const patchedCat = normalizeGoalCategory(patch.category);
        nextGoals = nextGoals.map((g, i) =>
          i === idx
            ? {
                ...g,
                title: patch.title?.trim() || g.title,
                category: patchedCat ?? g.category,
                notes: patch.notes !== undefined ? patch.notes : g.notes,
                status:
                  patch.status === 'active' ||
                  patch.status === 'paused' ||
                  patch.status === 'completed'
                    ? patch.status
                    : g.status,
                milestones: [...g.milestones, ...extraMs],
                updatedAt: nowHHMM(),
              }
            : g
        );
        summary.updatedGoals += 1;
      }
    }

    if (Array.isArray(payload.deleteGoalIds) && payload.deleteGoalIds.length > 0) {
      const targets = payload.deleteGoalIds.map(String);
      const before = nextGoals.length;
      nextGoals = nextGoals.filter((g) => !matchesIdentifierOrTitle(g.id, g.title, targets));
      summary.deletedGoals += before - nextGoals.length;
    }

    if (Array.isArray(payload.completeMilestoneMatches) && payload.completeMilestoneMatches.length > 0) {
      for (const rule of payload.completeMilestoneMatches) {
        if (!rule || !rule.milestoneText) continue;
        const targetMs = normTitle(rule.milestoneText);
        const targetDone = rule.done !== undefined ? Boolean(rule.done) : true;
        nextGoals = nextGoals.map((g) => {
          const matchesGoal =
            (!rule.goalId && !rule.goalTitle) ||
            (rule.goalId && g.id === rule.goalId) ||
            (rule.goalTitle && normTitle(g.title).includes(normTitle(rule.goalTitle)));
          if (!matchesGoal) return g;
          let touched = false;
          const nextMs = g.milestones.map((m) => {
            if (normTitle(m.text).includes(targetMs) && m.done !== targetDone) {
              touched = true;
              return { ...m, done: targetDone };
            }
            return m;
          });
          if (touched) {
            summary.updatedGoals += 1;
            return { ...g, updatedAt: nowHHMM(), milestones: nextMs };
          }
          return g;
        });
      }
    }

    if (payload.updateHealth && typeof payload.updateHealth === 'object') {
      const uh = payload.updateHealth;
      if (typeof uh.sleepHours === 'number' && Number.isFinite(uh.sleepHours)) {
        nextHealthLog.sleepHours = Math.max(0, Math.min(16, uh.sleepHours));
        summary.updatedHealth = true;
      }
      if (typeof uh.steps === 'number' && Number.isFinite(uh.steps)) {
        nextHealthLog.steps = Math.max(0, Math.min(100000, Math.round(uh.steps)));
        summary.updatedHealth = true;
      }
      if (typeof uh.waterCups === 'number' && Number.isFinite(uh.waterCups)) {
        nextHealthLog.waterCups = Math.max(0, Math.min(30, Math.round(uh.waterCups)));
        summary.updatedHealth = true;
      }
      if (typeof uh.exerciseMinutes === 'number' && Number.isFinite(uh.exerciseMinutes)) {
        nextHealthLog.exerciseMinutes = Math.max(0, Math.min(480, Math.round(uh.exerciseMinutes)));
        summary.updatedHealth = true;
      }
    }
  }

  // Prune any schedules that already expired
  const pruned = pruneExpiredSchedules(nextReminders, nowMs);
  nextReminders = pruned.items;
  if (pruned.removedIds.length > 0) {
    deletedReminderIds.push(...pruned.removedIds);
  }

  const changed =
    summary.addedResearch > 0 || summary.updatedResearch > 0 || summary.deletedResearch > 0 ||
    summary.addedBriefings > 0 ||
    summary.deletedBriefings > 0 ||
    summary.addedReminders > 0 ||
    summary.updatedReminders > 0 ||
    summary.deletedReminders > 0 ||
    summary.completedReminders > 0 ||
    summary.addedGoals > 0 ||
    summary.updatedGoals > 0 ||
    summary.deletedGoals > 0 ||
    summary.updatedHealth ||
    pruned.removedIds.length > 0;

  return {
    nextBriefings,
    nextReminders,
    nextGoals,
    nextResearchItems,
    deletedBriefingItems,
    nextHealthLog,
    addedReminderItems,
    updatedReminderItems,
    deletedReminderIds: Array.from(new Set(deletedReminderIds)),
    summary,
    changed,
  };
}

export function formatSyncToast(summary: AppliedSyncSummary): string {
  const parts: string[] = [];
  if (summary.addedResearch > 0) parts.push(`新增 ${summary.addedResearch} 条科研记录`);
  if (summary.updatedResearch > 0) parts.push(`修改 ${summary.updatedResearch} 条科研记录`);
  if (summary.deletedResearch > 0) parts.push(`删除 ${summary.deletedResearch} 条科研记录`);
  if (summary.addedBriefings > 0) parts.push(`新增 ${summary.addedBriefings} 条汇报`);
  if (summary.deletedBriefings > 0) parts.push(`删除 ${summary.deletedBriefings} 条汇报`);
  if (summary.addedReminders > 0) parts.push(`新增 ${summary.addedReminders} 条提醒`);
  if (summary.updatedReminders > 0) parts.push(`修改 ${summary.updatedReminders} 条提醒`);
  if (summary.deletedReminders > 0) parts.push(`删除 ${summary.deletedReminders} 条提醒`);
  if (summary.completedReminders > 0) parts.push(`完成 ${summary.completedReminders} 条提醒`);
  if (summary.addedGoals > 0) parts.push(`新增 ${summary.addedGoals} 个目标`);
  if (summary.updatedGoals > 0) parts.push(`更新 ${summary.updatedGoals} 个目标`);
  if (summary.deletedGoals > 0) parts.push(`删除 ${summary.deletedGoals} 个目标`);
  if (summary.updatedHealth) parts.push('健康记录');
  return parts.length > 0 ? `已自动同步：${parts.join('、')}` : '';
}
