import type { AgentAppSyncPayload, InteractiveCard, MapCardItem } from '../types/relay';
import {
  extractAgentSyncPayloads,
  inferGoalCategory,
  normalizeGoalCategory,
} from './agentSyncProtocol';
import {
  buildA2UIInlineShowcaseMessage,
  buildA2UIReadingShowcase,
  extractA2UISurfacesFromText,
  parseA2UISurfaces,
} from './a2uiProtocol';
import { parseScheduleTiming } from './scheduleCalendar';

/**
 * Full protocol prompt for teaching a live cloud Agent (DeepSeek Harness / OpenAI-compatible)
 * to output structured ```relay-card and ```relay-sync blocks that Relay renders & applies automatically.
 */
export const RELAY_CARDS_PROTOCOL_PROMPT = `请将以下「Relay 移动端卡片与自动同步协议」记住并写入长期偏好：
1) 会话首次对话或状态发生变化时，系统会在消息末尾自动附带 [Relay App 自动状态同步] 快照（未变化时不重复发送），你可以直接读取我最新的科研条目（Research，含 id 和笔记）、日历日程、提醒、目标、简报和健康进度。用户提出或补充需要保留的科研想法、实验方案、论文笔记时，写入 Research；同一条目优先按 id 用 appendNotes 追加补充，完整重写才用 notes，不能用截断的摘要覆盖完整笔记。科研想法属于 category: idea，实验属于 experiment，论文笔记属于 paper；不能仅在聊天里声称已保存，也不要用 Goals 或简报代替科研条目。
2) 当你要自动帮我新增、修改、删除科研条目、提醒/日程、目标、论文汇报，或更新已有条目的完成状态时，请在回复末尾附带 \`\`\`relay-sync 代码块（合法 JSON），App 会自动同步并在手机通知栏定时提醒（日程过点后会自动移除）：
\`\`\`relay-sync
{
  "addResearch": [
    { "title": "待验证的科研想法", "category": "idea", "status": "running", "notes": "研究问题、假设、关键变量和验证方案", "progress": 0 }
  ],
  "updateResearch": [
    { "id": "已有科研条目id，或省略id使用matchTitle精确标题", "appendNotes": "新增的验证方案与下一步实验", "progress": 25 }
  ],
  "deleteResearchIds": [],
  "addReminders": [
    { "title": "提交实验周报", "startTime": "2026-11-29T09:30:00+08:00", "dueLabel": "明天 09:30", "dayGroup": "tomorrow", "priority": "high" }
  ],
  "updateReminders": [
    { "id": "已有提醒id或省略改用matchTitle", "matchTitle": "旧标题", "title": "修改后的标题", "startTime": "2026-11-29T14:00:00+08:00", "dueLabel": "明天 14:00" }
  ],
  "deleteReminderIds": ["要删除的提醒 id 或标题"],
  "completeReminderIds": [],
  "addGoals": [
    { "title": "完成论文初稿", "category": "productivity", "notes": "实验与撰写", "milestones": ["整理消融实验表格", "撰写 Method 章节"] }
  ],
  "updateGoals": [],
  "deleteGoalIds": [],
  "completeMilestoneMatches": [
    { "goalTitle": "完成论文初稿", "milestoneText": "整理消融实验表格", "done": true }
  ],
  "addBriefings": [
    { "kind": "paper", "title": "论文或简报标题", "source": "arXiv cs.AI", "summary": "核心结论摘要", "takeaways": ["要点 1", "要点 2"] }
  ],
  "deleteBriefingIds": []
}
\`\`\`
3) 当回复涉及交互卡片时，请在末尾附带 \`\`\`relay-card 代码块（合法 JSON，支持单个对象或数组）：

1. 高德地图与出行路线卡片（用户问想去哪里、查地点、查路线、高德 POI 规划时优先输出，坐标请直接使用高德 GCJ-02 经纬度）：
\`\`\`relay-card
{
  "type": "map",
  "data": {
    "id": "map-001",
    "title": "目的地名称",
    "address": "高德详细地址",
    "lat": 31.2397,
    "lng": 121.4998,
    "zoom": 14,
    "coordSystem": "gcj02",
    "origin": { "label": "出发点（可选）", "lat": 31.2304, "lng": 121.4737 },
    "travelMode": "transit",
    "distanceText": "4.2 km",
    "durationText": "18 分钟",
    "routeSummary": "地铁 2 号线直达 · 陆家嘴站 1 号口步行 400m",
    "overview": "简要概括该地点环境、周边特点与路线情况",
    "highlights": ["高德实时路况畅通", "地铁口步行 5 分钟"],
    "openHours": "全天开放"
  }
}
\`\`\`

2. 论文 / 新闻简报卡片（type: "briefing"）：
\`\`\`relay-card
{
  "type": "briefing",
  "data": {
    "id": "brief-001",
    "kind": "paper",
    "title": "标题",
    "source": "arXiv cs.AI",
    "identifier": "arXiv:2611.04821",
    "publishedAt": "今天 08:30",
    "readMinutes": 4,
    "summary": "一句话核心结论",
    "takeaways": ["要点 1", "要点 2"],
    "relevanceNote": "与当前研究的关联",
    "saved": false,
    "url": "https://arxiv.org/abs/..."
  }
}
\`\`\`

3. 日常提醒 / 日程卡片（type: "reminder"）：
\`\`\`relay-card
{
  "type": "reminder",
  "data": {
    "id": "rem-001",
    "title": "提醒事项",
    "dueLabel": "明天 09:00",
    "dayGroup": "tomorrow",
    "priority": "high",
    "channel": "ntfy",
    "completed": false,
    "note": "补充说明"
  }
}
\`\`\`

4. 远程指令审批卡片（需要经云端 → Tailscale 下发至个人电脑执行命令前确认，type: "approval"）：
\`\`\`relay-card
{
  "type": "approval",
  "data": {
    "id": "appr-001",
    "title": "在个人电脑执行整理任务",
    "targetDevice": "个人工作站 PC (Tailscale)",
    "commandPreview": "ls -la ~/Downloads",
    "impactNote": "仅读取目录，不删除文件",
    "status": "pending"
  }
}
\`\`\`

5. 跨设备文件 / 图片回传卡片（云端或电脑发送任意文件或图片到手机预览与一键下载保存，type: "file"）：
\`\`\`relay-card
{
  "type": "file",
  "data": {
    "id": "file-001",
    "name": "weekly_report.pdf",
    "size": "320 KB",
    "mimeType": "application/pdf",
    "sourceNode": "cloud",
    "targetNode": "android",
    "path": "/root/workspace/weekly_report.pdf",
    "downloadUrl": "/api/relay/files/rf_xxx",
    "receiptId": "可选：dsh 或 /api/relay/files 的文件 ID",
    "updatedAt": "刚刚",
    "status": "ready",
    "previewText": "文件摘要或前几行内容（可选）"
  }
}
\`\`\`
（说明：当你要把云端生成的图片或任意文件发给我时，推荐优先通过云端 \`/api/relay/files\` 发布拿到 \`/api/relay/files/<id>\`，然后在回复中直接输出 Markdown 图片 \`![说明](/api/relay/files/<id>)\` / 下载链接 \`[文件名](/api/relay/files/<id>)\`，或输出上面的 \`type: "file"\` 卡片并填入 \`downloadUrl\` / \`path\` / \`dataUrl\`；小图也支持直接内联 \`data:image/png;base64,...\`。手机端会自动拉取渲染图片/音视频预览；若我已授权手机指定文件夹，保存的文件会优先写入该目录，你也可以直接通过 \`relay-action\` 的 \`save_file\` / \`list_files\` / \`read_file\` 静默读写我的指定文件夹。）

6. P1 动态阅读卡片（Google A2UI 声明式协议，纯展示 + 标签切换 + 表格 + 轻量图表 + 本地勾选清单 + 横向滑卡；支持直接穿插在正文段落之间内嵌展示，日常闲聊直接发纯文本即可；暂不使用滑块、动态计算器或复杂表单）：
\`\`\`a2ui
{
  "surfaceId": "summary-001",
  "title": "卡片标题",
  "subtitle": "简短副标题（可选）",
  "frameless": false,
  "root": "root",
  "dataModel": { "progress": 80 },
  "components": [
    { "id": "root", "type": "Tabs", "tabItems": [
      { "title": "结论", "child": "tab1" },
      { "title": "清单", "child": "tab2" }
    ]},
    { "id": "tab1", "type": "Column", "children": ["t1", "kv1", "p1"] },
    { "id": "t1", "type": "Text", "usageHint": "body", "text": "核心结论正文" },
    { "id": "kv1", "type": "KeyValue", "items": [{ "label": "时间", "value": "明天 15:00" }] },
    { "id": "p1", "type": "Progress", "label": "准备进度", "value": { "path": "/progress" }, "max": 100 },
    { "id": "tab2", "type": "Checklist", "items": [{ "title": "条目一", "checked": false }] }
  ]
}
\`\`\`
（可用组件目录：Card / Column / Row / Tabs / Text / Metric / KeyValue / List / Checklist / Table / Carousel / Chart / Progress / Image / Divider；把 \`\`\`a2ui 代码块写在正文段落中间即可按位置内嵌渲染；设置 frameless: true 可让 2×2 Metric 网格或 Carousel 直接平铺在画布中；同样兼容标准 A2UI JSONL 消息 surfaceUpdate + dataModelUpdate + beginRendering。）

规则：JSON 必须严格合法、不含注释；每次可按需输出 1 张或多张卡片。`;

const VALID_CARD_TYPES = new Set([
  'briefing',
  'reminder',
  'goal',
  'approval',
  'file',
  'map',
  'device-action',
  'a2ui',
]);

function normalizeCard(raw: unknown): InteractiveCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type.trim() : '';
  if (!VALID_CARD_TYPES.has(type) || !obj.data || typeof obj.data !== 'object') {
    return null;
  }

  if (type === 'a2ui') {
    const surfaces = parseA2UISurfaces(obj.data);
    return surfaces.length ? { type: 'a2ui', data: surfaces[0] } : null;
  }

  if (type === 'briefing') {
    const d = obj.data as Record<string, unknown>;
    const title = typeof d.title === 'string' ? d.title.trim() : '';
    if (!title) return null;
    const text = (key: string, fallback = '') => typeof d[key] === 'string' ? d[key] as string : fallback;
    return { type: 'briefing', data: {
      id: text('id') || `brief-${globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`}`,
      title, kind: d.kind === 'news' ? 'news' : 'paper', source: text('source', 'AI 助理汇报'),
      summary: text('summary', title), publishedAt: text('publishedAt', '刚刚'),
      readMinutes: typeof d.readMinutes === 'number' && Number.isFinite(d.readMinutes) ? Math.max(0, d.readMinutes) : 3,
      takeaways: Array.isArray(d.takeaways) ? d.takeaways.filter((value): value is string => typeof value === 'string') : [],
      relevanceNote: text('relevanceNote'), url: text('url'), identifier: text('identifier') || undefined,
      imageUrl: text('imageUrl') || undefined, saved: d.saved === true, origin: 'agent',
    } };
  }

  if (type === 'goal') {
    const d = obj.data as Record<string, unknown>;
    const title = String(d.title || '').trim();
    if (!title) return null;
    const rawMilestones = Array.isArray(d.milestones) ? d.milestones : [];
    const milestones = rawMilestones
      .map((m, idx) => {
        if (typeof m === 'string' && m.trim()) {
          return { id: `ms-${Date.now().toString(36)}-${idx}`, text: m.trim(), done: false };
        }
        if (m && typeof m === 'object') {
          const mo = m as Record<string, unknown>;
          const text = String(mo.text || mo.title || '').trim();
          if (!text) return null;
          return {
            id: String(mo.id || `ms-${Date.now().toString(36)}-${idx}`),
            text,
            done: Boolean(mo.done || mo.completed),
          };
        }
        return null;
      })
      .filter((x): x is { id: string; text: string; done: boolean } => Boolean(x));

    const notes = typeof d.notes === 'string' ? d.notes : undefined;
    return {
      type: 'goal',
      data: {
        id: String(d.id || `goal-${Date.now().toString(36)}`),
        title,
        category: normalizeGoalCategory(d.category) || inferGoalCategory({ title, notes }),
        notes,
        status:
          d.status === 'paused' || d.status === 'completed' ? d.status : 'active',
        milestones,
        updatedAt: String(d.updatedAt || '刚刚'),
        origin: 'agent',
      },
    };
  }

  if (type === 'reminder') {
    const d = obj.data as Record<string, unknown>;
    const title = String(d.title || '').trim();
    if (!title) return null;
    const timing = parseScheduleTiming({
      startAtMs: typeof d.startAtMs === 'number' ? d.startAtMs : undefined,
      endAtMs: typeof d.endAtMs === 'number' ? d.endAtMs : undefined,
      startTime: typeof d.startTime === 'string' ? d.startTime : undefined,
      endTime: typeof d.endTime === 'string' ? d.endTime : undefined,
      dueLabel: typeof d.dueLabel === 'string' ? d.dueLabel : undefined,
      dayGroup:
        d.dayGroup === 'tomorrow' || d.dayGroup === 'week' ? d.dayGroup : 'today',
      allDay: Boolean(d.allDay),
    });
    return {
      type: 'reminder',
      data: {
        id: String(d.id || `rem-${Date.now().toString(36)}`),
        title,
        dueLabel: timing.dueLabel,
        dayGroup: timing.dayGroup,
        startAtMs: timing.startAtMs,
        endAtMs: timing.endAtMs,
        allDay: timing.allDay,
        location: typeof d.location === 'string' ? d.location : undefined,
        source: d.source === 'calendar' ? 'calendar' : 'reminder',
        repeat: typeof d.repeat === 'string' ? d.repeat : undefined,
        priority: d.priority === 'high' ? 'high' : 'normal',
        channel:
          d.channel === 'ntfy' || d.channel === 'browser' ? d.channel : 'app',
        completed: Boolean(d.completed),
        note: typeof d.note === 'string' ? d.note : undefined,
        origin: 'agent',
      },
    };
  }

  if (type === 'map') {
    const d = obj.data as Record<string, unknown>;
    const lat = Number(d.lat);
    const lng = Number(d.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
    const normalized: MapCardItem = {
      id: String(d.id || `map-${Date.now().toString(36)}`),
      title: String(d.title || '目标地点'),
      address: typeof d.address === 'string' ? d.address : undefined,
      lat,
      lng,
      zoom: typeof d.zoom === 'number' && Number.isFinite(d.zoom) ? d.zoom : 14,
      coordSystem: d.coordSystem === 'wgs84' ? 'wgs84' : 'gcj02',
      origin:
        d.origin &&
        typeof d.origin === 'object' &&
        Number.isFinite(Number((d.origin as Record<string, unknown>).lat)) &&
        Number.isFinite(Number((d.origin as Record<string, unknown>).lng))
          ? {
              label: String((d.origin as Record<string, unknown>).label || '出发地'),
              lat: Number((d.origin as Record<string, unknown>).lat),
              lng: Number((d.origin as Record<string, unknown>).lng),
            }
          : undefined,
      waypoints: Array.isArray(d.waypoints)
        ? d.waypoints
            .filter(
              (w): w is Record<string, unknown> =>
                Boolean(w && typeof w === 'object') &&
                Number.isFinite(Number((w as Record<string, unknown>).lat)) &&
                Number.isFinite(Number((w as Record<string, unknown>).lng))
            )
            .map((w) => ({
              label: String(w.label || '途经点'),
              lat: Number(w.lat),
              lng: Number(w.lng),
              kind:
                w.kind === 'origin' || w.kind === 'destination' || w.kind === 'stop'
                  ? w.kind
                  : 'stop',
              note: typeof w.note === 'string' ? w.note : undefined,
            }))
        : undefined,
      polyline: Array.isArray(d.polyline)
        ? d.polyline.filter(
            (pt): pt is [number, number] =>
              Array.isArray(pt) &&
              pt.length >= 2 &&
              Number.isFinite(Number(pt[0])) &&
              Number.isFinite(Number(pt[1]))
          )
        : undefined,
      travelMode:
        d.travelMode === 'transit' ||
        d.travelMode === 'driving' ||
        d.travelMode === 'walking' ||
        d.travelMode === 'cycling'
          ? d.travelMode
          : 'transit',
      distanceText: typeof d.distanceText === 'string' ? d.distanceText : undefined,
      durationText: typeof d.durationText === 'string' ? d.durationText : undefined,
      routeSummary: typeof d.routeSummary === 'string' ? d.routeSummary : undefined,
      overview: String(d.overview || d.description || d.summary || '高德地点与路线概览'),
      highlights: Array.isArray(d.highlights)
        ? d.highlights.map((h) => String(h)).filter(Boolean)
        : undefined,
      openHours: typeof d.openHours === 'string' ? d.openHours : undefined,
    };
    return { type: 'map', data: normalized };
  }

  if (type === 'file') {
    const d = obj.data as Record<string, unknown>;
    const rawSource = String(d.sourceNode || 'cloud');
    const sourceNode: 'cloud' | 'pc' | 'android' =
      rawSource === 'pc' || rawSource === 'android' ? rawSource : 'cloud';
    const rawTarget = d.targetNode ? String(d.targetNode) : 'android';
    const targetNode: 'cloud' | 'pc' | 'android' =
      rawTarget === 'cloud' || rawTarget === 'pc' ? rawTarget : 'android';
    return {
      type: 'file',
      data: {
        id: String(d.id || `file-${Date.now().toString(36)}`),
        name: String(d.name || d.filename || '未命名文件'),
        size: String(d.size || '未知大小'),
        mimeType: typeof d.mimeType === 'string' ? d.mimeType : typeof d.mediaType === 'string' ? d.mediaType : undefined,
        sourceNode,
        targetNode,
        path: String(d.path || d.filePath || d.downloadUrl || d.url || ''),
        updatedAt: String(d.updatedAt || '刚刚'),
        status: d.status === 'synced' || d.status === 'transferring' ? d.status : 'ready',
        previewText: typeof d.previewText === 'string' ? d.previewText : undefined,
        downloadUrl:
          typeof d.downloadUrl === 'string'
            ? d.downloadUrl
            : typeof d.url === 'string'
              ? d.url
              : undefined,
        receiptId:
          typeof d.receiptId === 'string'
            ? d.receiptId
            : typeof d.fileId === 'string'
              ? d.fileId
              : undefined,
        dataUrl: typeof d.dataUrl === 'string' ? d.dataUrl : undefined,
        base64Data: typeof d.base64Data === 'string' ? d.base64Data : undefined,
      },
    };
  }

  return obj as unknown as InteractiveCard;
}

/**
 * Parses ```relay-card ... ``` (and forgiving ```relay_card / structured ```json card blocks)
 * plus ```relay-action ... ``` blocks returned by a live DeepSeek Harness or OpenAI-compatible agent.
 */
export function extractRelayCards(rawText: string): {
  cleanText: string;
  cards: InteractiveCard[];
  syncPayloads: AgentAppSyncPayload[];
} {
  if (!rawText.includes('```')) {
    return {
      cleanText: rawText.replace(/\n{3,}/g, '\n\n').trim(),
      cards: [],
      syncPayloads: [],
    };
  }
  const { cleanText: afterSyncText, syncPayloads } = extractAgentSyncPayloads(rawText);
  const { cleanText: afterA2UIText, surfaces: a2uiSurfaces } =
    extractA2UISurfacesFromText(afterSyncText);
  const cards: InteractiveCard[] = a2uiSurfaces.map((surface) => ({
    type: 'a2ui',
    data: surface,
  }));
  const blocksToStrip: string[] = [];

  const cardRegex = /```(?:relay[-_]card|json)\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;

  while ((match = cardRegex.exec(afterA2UIText)) !== null) {
    const fullMatch = match[0];
    const isExplicitRelayBlock = /^```relay[-_]card/i.test(fullMatch);
    const body = match[1].trim();
    try {
      const parsed = JSON.parse(body);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      let matchedAny = false;
      for (const item of items) {
        const normalized = normalizeCard(item);
        if (normalized) {
          cards.push(normalized);
          matchedAny = true;
        }
      }
      if (matchedAny || isExplicitRelayBlock) {
        blocksToStrip.push(fullMatch);
      }
    } catch {
      // Ignore incomplete JSON while streaming, but hide explicit relay-card fence once started
      if (isExplicitRelayBlock) {
        blocksToStrip.push(fullMatch);
      }
    }
  }

  const actionRegex = /```relay[-_]action\s*([\s\S]*?)```/gi;
  let actionIdx = 0;
  while ((match = actionRegex.exec(afterA2UIText)) !== null) {
    blocksToStrip.push(match[0]);
    try {
      const parsed = JSON.parse(match[1].trim());
      if (parsed && typeof parsed === 'object' && typeof parsed.action === 'string') {
        cards.push({
          type: 'device-action',
          data: {
            id: `dev-act-${actionIdx++}-${parsed.action}`,
            action: parsed.action,
            title: String(parsed.title || '手机设备操作'),
            summary: String(parsed.summary || ''),
            params:
              parsed.params && typeof parsed.params === 'object'
                ? (parsed.params as Record<string, unknown>)
                : {},
            status: 'pending',
          },
        });
      }
    } catch {
      // Ignore partial JSON while streaming
    }
  }

  let cleanText = afterA2UIText;
  for (const block of blocksToStrip) {
    cleanText = cleanText.replace(block, '');
  }
  cleanText = cleanText.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, cards, syncPayloads };
}

export interface CardQuickTrigger {
  key: 'map' | 'briefing' | 'reminder' | 'file' | 'approval';
  label: string;
  shortHint: string;
  tint: string;
  promptPrefix: string;
  protocolHint: string;
}

export const INTERACTIVE_CARD_TRIGGERS: CardQuickTrigger[] = [
  {
    key: 'map',
    label: '高德地图',
    shortHint: '地点与路线概览',
    tint: 'var(--tint-cyan)',
    promptPrefix: '我想去 ',
    protocolHint:
      '请结合高德地图 POI 与路线信息回答，并在末尾附带一个 ```relay-card (type: "map", coordSystem: "gcj02") JSON 卡片，包含 lat/lng、路线耗时距离和简明地图概览。',
  },
  {
    key: 'briefing',
    label: '论文简报',
    shortHint: '精读要点卡片',
    tint: 'var(--tint-blue)',
    promptPrefix: '帮我整理今天的论文/新闻简报：',
    protocolHint:
      '请在回复末尾附带 ```relay-card (type: "briefing") JSON 卡片。',
  },
  {
    key: 'reminder',
    label: '日程提醒',
    shortHint: '可勾选与延后',
    tint: 'var(--tint-amber)',
    promptPrefix: '提醒我 ',
    protocolHint:
      '请在回复末尾附带 ```relay-card (type: "reminder") JSON 卡片。',
  },
  {
    key: 'file',
    label: '设备文件',
    shortHint: '电脑/云端预览',
    tint: 'var(--tint-emerald)',
    promptPrefix: '读取我电脑(Tailscale)上的文件：',
    protocolHint:
      '请在回复末尾附带 ```relay-card (type: "file") JSON 卡片。',
  },
  {
    key: 'approval',
    label: '电脑审批',
    shortHint: '确认后远程执行',
    tint: 'var(--tint-rose)',
    promptPrefix: '准备在我的电脑(Tailscale)上执行：',
    protocolHint:
      '执行前请先在回复末尾附带 ```relay-card (type: "approval") JSON 审批卡片待我确认。',
  },
];

/**
 * Generates an instant local preview set containing all 5 interactive cards
 * (Briefing, Reminder, Approval, File, and Amap Map) so the user can inspect and test them anytime.
 */
export function buildFiveCardsShowcase(): InteractiveCard[] {
  const ts = Date.now().toString(36);
  const a2uiCards: InteractiveCard[] = buildA2UIReadingShowcase().map((surface) => ({
    type: 'a2ui',
    data: surface,
  }));
  return [
    ...a2uiCards,
    {
      type: 'map',
      data: {
        id: `map-demo-${ts}`,
        title: '上海外滩 · 观景平台',
        address: '上海市黄浦区中山东一路（近南京东路）',
        lat: 31.2397,
        lng: 121.4906,
        zoom: 14,
        coordSystem: 'gcj02',
        origin: {
          label: '人民广场地铁站',
          lat: 31.2328,
          lng: 121.4754,
        },
        waypoints: [
          {
            label: '南京东路站 2 号口',
            lat: 31.2381,
            lng: 121.4846,
            kind: 'stop',
            note: '步行约 7 分钟直达江边',
          },
        ],
        travelMode: 'transit',
        distanceText: '2.1 km',
        durationText: '14 分钟',
        routeSummary: '地铁 2 号线（1 站）→ 南京东路站 2 号口步行 550m',
        overview:
          '从人民广场向东沿南京东路直达黄浦江畔，全程地势平坦；傍晚 18:00–20:30 陆家嘴天际线亮灯视角最佳，高德实时人流偏高建议从 2 号口绕行九江路进入。',
        highlights: ['高德 GCJ-02 精准定位', '地铁直达免换乘', '支持一键唤起高德导航'],
        openHours: '全天开放 · 18:00 亮灯',
      },
    },
    {
      type: 'briefing',
      data: {
        id: `brief-demo-${ts}`,
        kind: 'paper',
        title: 'Adaptive Context Routing for Hybrid-Tunnel Personal Agents',
        source: 'arXiv cs.AI',
        identifier: 'arXiv:2611.05104',
        publishedAt: '今天 08:30',
        readMinutes: 4,
        summary:
          '针对手机经公网隧道直连云端、云端再经内网 Mesh 协同个人电脑的混合架构，提出按延迟与算力动态分流上下文的路由方案。',
        takeaways: [
          '移动端直接通过边缘隧道接入，消除手机常驻 VPN 带来的续航损耗。',
          '高耗时文件分析与本地命令仍由云端安全路由至 PC 内网节点闭环。',
        ],
        relevanceNote: '与你当前的 Cloudflare Tunnel（手机）+ Tailscale（电脑）混合架构完全一致。',
        saved: false,
        url: 'https://arxiv.org/abs/2611.05104',
      },
    },
    {
      type: 'reminder',
      data: {
        id: `rem-demo-${ts}`,
        title: '整理本周实验记录并同步到云端知识库',
        dueLabel: '今天 21:00',
        dayGroup: 'today',
        repeat: '每周五',
        priority: 'high',
        channel: 'ntfy',
        completed: false,
        note: '支持直接勾选完成、延后 30 分钟或同步到目标提醒列表。',
      },
    },
    {
      type: 'file',
      data: {
        id: `file-demo-${ts}`,
        name: 'experiment_ablation_summary.md',
        size: '36.8 KB',
        sourceNode: 'pc',
        targetNode: 'android',
        path: 'D:/Workspace/Research/experiment_ablation_summary.md',
        updatedAt: '刚刚',
        status: 'ready',
        previewText:
          '# 消融实验汇总\n- Baseline: 78.4%\n- +Context Routing: 84.1% (+5.7%)\n- 移动端平均首字延迟: 420ms',
      },
    },
    {
      type: 'approval',
      data: {
        id: `appr-demo-${ts}`,
        title: '归档个人电脑桌面 PDF 至论文库',
        targetDevice: '个人工作站 PC (Tailscale 100.64.0.21)',
        commandPreview: 'mv ~/Desktop/*.pdf ~/Knowledge/Papers/2026-11/',
        impactNote: '仅移动桌面 3 份 PDF 文件，不涉及删除操作；确认后由云端经 Tailscale 下发至电脑。',
        status: 'pending',
      },
    },
  ];
}

/**
 * Generates a ChatGPT-style inline preview message interleaving prose with
 * lightweight A2UI reading cards, followed by the 5 interactive Relay cards.
 */
export function buildInlineCardsShowcaseMessage(): {
  content: string;
  cards: InteractiveCard[];
} {
  const inlineDemo = buildA2UIInlineShowcaseMessage();
  const a2uiCards: InteractiveCard[] = inlineDemo.surfaces.map((surface) => ({
    type: 'a2ui',
    data: surface,
  }));
  const legacyCards = buildFiveCardsShowcase().filter((card) => card.type !== 'a2ui');
  return {
    content: inlineDemo.content,
    cards: [...a2uiCards, ...legacyCards],
  };
}
