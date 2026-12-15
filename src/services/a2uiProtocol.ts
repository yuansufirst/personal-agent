import type { A2UICardSurface, A2UIComponentNode, InteractiveCard } from '../types/relay';

/**
 * Trusted P1 A2UI Reading Card Catalog (display, tabs, tables, charts, carousels, and local checklist).
 * Intentionally excludes sliders, dynamic calculators, forms, and arbitrary script execution.
 */
const ALLOWED_TYPES = new Set<A2UIComponentNode['type']>([
  'Card',
  'Column',
  'Row',
  'Tabs',
  'Text',
  'Metric',
  'KeyValue',
  'List',
  'Checklist',
  'Table',
  'Carousel',
  'Chart',
  'Progress',
  'Image',
  'Divider',
]);

const MAX_COMPONENTS = 80;

export const INLINE_CARD_SLOT_REGEX = /@@RELAY_CARD_SLOT:([a-zA-Z0-9._-]+)@@/g;

export function formatInlineCardSlot(slotId: string): string {
  return `@@RELAY_CARD_SLOT:${slotId}@@`;
}

export function stripInlineCardSlots(text: string): string {
  return text.replace(INLINE_CARD_SLOT_REGEX, '').replace(/\n{3,}/g, '\n\n').trim();
}

export type AssistantMessageSegment =
  | { kind: 'markdown'; text: string }
  | { kind: 'card'; card: InteractiveCard; cardIndex: number };

/**
 * Splits assistant text containing inline @@RELAY_CARD_SLOT:<id>@@ markers into interleaved
 * markdown prose segments and embedded card segments, plus any trailing cards not referenced inline.
 */
export function splitAssistantMessageSegments(
  content: string,
  cards?: InteractiveCard[],
): {
  segments: AssistantMessageSegment[];
  remainingCards: Array<{ card: InteractiveCard; cardIndex: number }>;
} {
  const cardList = cards ?? [];
  const usedIndexes = new Set<number>();
  const segments: AssistantMessageSegment[] = [];

  if (!content) {
    return {
      segments,
      remainingCards: cardList.map((card, cardIndex) => ({ card, cardIndex })),
    };
  }

  const regex = new RegExp(INLINE_CARD_SLOT_REGEX.source, 'g');
  let cursor = 0;
  let match: RegExpExecArray | null;

  const findCardIndex = (slotId: string): number => {
    for (let i = 0; i < cardList.length; i++) {
      if (usedIndexes.has(i)) continue;
      const c = cardList[i];
      if (c.type === 'a2ui' && (c.data.id === slotId || c.data.surfaceId === slotId)) {
        return i;
      }
      if ('id' in c.data && c.data.id === slotId) {
        return i;
      }
    }
    if (/^\d+$/.test(slotId)) {
      const idx = Number(slotId);
      if (idx >= 0 && idx < cardList.length && !usedIndexes.has(idx)) {
        return idx;
      }
    }
    return -1;
  };

  while ((match = regex.exec(content)) !== null) {
    const before = content.slice(cursor, match.index).trim();
    if (before) {
      segments.push({ kind: 'markdown', text: before });
    }
    const slotId = match[1];
    const foundIdx = findCardIndex(slotId);
    if (foundIdx >= 0) {
      usedIndexes.add(foundIdx);
      segments.push({ kind: 'card', card: cardList[foundIdx], cardIndex: foundIdx });
    }
    cursor = match.index + match[0].length;
  }

  const tail = content.slice(cursor).trim();
  if (tail) {
    segments.push({ kind: 'markdown', text: tail });
  }

  const remainingCards = cardList
    .map((card, cardIndex) => ({ card, cardIndex }))
    .filter((entry) => !usedIndexes.has(entry.cardIndex));

  return { segments, remainingCards };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function boundedText(value: unknown, maxLen = 1200): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Resolves JSON Pointer paths (e.g. "/metrics/total" or "metrics.total") against an A2UI dataModel.
 */
export function resolveDataPath(dataModel: Record<string, unknown>, rawPath: string): unknown {
  const path = rawPath.trim().replace(/^@path:/i, '');
  if (!path || path === '/') return dataModel;

  const segments = path.startsWith('/')
    ? path
        .slice(1)
        .split('/')
        .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'))
    : path.split('.');

  let cursor: unknown = dataModel;
  for (const seg of segments) {
    if (!seg) continue;
    if (Array.isArray(cursor)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cursor.length) return undefined;
      cursor = cursor[idx];
    } else if (isRecord(cursor) && Object.prototype.hasOwnProperty.call(cursor, seg)) {
      cursor = cursor[seg];
    } else {
      return undefined;
    }
  }
  return cursor;
}

/**
 * Resolves Google A2UI bound values:
 * - plain string / number / boolean
 * - { literalString | literalNumber | literalBoolean }
 * - { path: "/..." } or "@path:/..."
 */
export function resolveBoundValue(
  raw: unknown,
  dataModel: Record<string, unknown>,
): unknown {
  if (raw === null || raw === undefined) return undefined;
  if (typeof raw === 'string') {
    if (/^@path:/i.test(raw.trim())) {
      return resolveDataPath(dataModel, raw);
    }
    return raw;
  }
  if (typeof raw === 'number' || typeof raw === 'boolean') return raw;
  if (isRecord(raw)) {
    if (typeof raw.path === 'string') {
      const resolved = resolveDataPath(dataModel, raw.path);
      if (resolved !== undefined) return resolved;
      if (typeof raw.literalString === 'string') return raw.literalString;
      if (typeof raw.literalNumber === 'number') return raw.literalNumber;
      if (typeof raw.literalBoolean === 'boolean') return raw.literalBoolean;
      return undefined;
    }
    if (typeof raw.literalString === 'string') return raw.literalString;
    if (typeof raw.literalNumber === 'number') return raw.literalNumber;
    if (typeof raw.literalBoolean === 'boolean') return raw.literalBoolean;
  }
  return raw;
}

export function resolveBoundString(
  raw: unknown,
  dataModel: Record<string, unknown>,
  maxLen = 1200,
): string {
  const value = resolveBoundValue(raw, dataModel);
  if (typeof value === 'string') return boundedText(value, maxLen);
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? '是' : '否';
  return '';
}

export function resolveBoundNumber(
  raw: unknown,
  dataModel: Record<string, unknown>,
  fallback = 0,
): number {
  const value = resolveBoundValue(raw, dataModel);
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

/**
 * Validates image URLs for A2UI Image components (blocks javascript:, data:text/html, vbscript:).
 */
export function sanitizeA2UIImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return '';
  if (/^(javascript|vbscript):/i.test(trimmed)) return '';
  if (/^data:/i.test(trimmed)) {
    return /^data:image\/(png|jpeg|jpg|webp|gif|avif);base64,/i.test(trimmed) ? trimmed : '';
  }
  if (/^(https?:\/\/|\/(?!\/))/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

function setDataPath(target: Record<string, unknown>, rawPath: string, value: unknown): void {
  const path = rawPath.trim();
  if (!path || path === '/') {
    if (isRecord(value)) Object.assign(target, value);
    return;
  }
  const segments = (path.startsWith('/') ? path.slice(1).split('/') : path.split('.')).filter(Boolean);
  if (!segments.length || segments.length > 8) return;
  let cursor: Record<string, unknown> = target;
  for (let i = 0; i < segments.length - 1; i++) {
    const key = segments[i];
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') return;
    if (!isRecord(cursor[key])) cursor[key] = {};
    cursor = cursor[key] as Record<string, unknown>;
  }
  const leaf = segments[segments.length - 1];
  if (leaf === '__proto__' || leaf === 'constructor' || leaf === 'prototype') return;
  cursor[leaf] = value;
}

function applyA2UIDataContents(
  dataModel: Record<string, unknown>,
  contents: unknown,
  basePath = '',
): void {
  if (Array.isArray(contents)) {
    for (const item of contents) {
      if (!isRecord(item) || typeof item.key !== 'string') continue;
      const key = item.key.trim();
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      const nextPath = basePath ? `${basePath}/${key}` : `/${key}`;
      if ('valueString' in item && typeof item.valueString === 'string') {
        setDataPath(dataModel, nextPath, item.valueString);
      } else if ('valueNumber' in item && typeof item.valueNumber === 'number') {
        setDataPath(dataModel, nextPath, item.valueNumber);
      } else if ('valueBoolean' in item && typeof item.valueBoolean === 'boolean') {
        setDataPath(dataModel, nextPath, item.valueBoolean);
      } else if ('valueMap' in item && Array.isArray(item.valueMap)) {
        applyA2UIDataContents(dataModel, item.valueMap, nextPath);
      } else if ('value' in item) {
        setDataPath(dataModel, nextPath, item.value);
      }
    }
    return;
  }
  if (isRecord(contents)) {
    if (basePath) {
      setDataPath(dataModel, basePath, contents);
    } else {
      for (const [k, v] of Object.entries(contents)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        dataModel[k] = v;
      }
    }
  }
}

function normalizeComponentEntry(raw: unknown): A2UIComponentNode | null {
  if (!isRecord(raw)) return null;
  const id = boundedText(raw.id, 80);
  if (!id) return null;

  // Format A (Google A2UI v0.8): { id: "c1", component: { Text: { text: ... } } }
  if (isRecord(raw.component)) {
    const entries = Object.entries(raw.component);
    if (!entries.length) return null;
    const [typeName, rawProps] = entries[0];
    if (!ALLOWED_TYPES.has(typeName as A2UIComponentNode['type'])) return null;
    return {
      id,
      type: typeName as A2UIComponentNode['type'],
      props: isRecord(rawProps) ? rawProps : {},
    };
  }

  // Format B (Google A2UI v0.9 / flat): { id: "c1", component: "Text", text: ... } or { id: "c1", type: "Text", ... }
  const typeName =
    typeof raw.component === 'string'
      ? raw.component
      : typeof raw.type === 'string'
        ? raw.type
        : '';
  if (!ALLOWED_TYPES.has(typeName as A2UIComponentNode['type'])) return null;

  const props: Record<string, unknown> = isRecord(raw.props) ? { ...raw.props } : {};
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'id' || k === 'type' || k === 'component' || k === 'props') continue;
    props[k] = v;
  }
  return {
    id,
    type: typeName as A2UIComponentNode['type'],
    props,
  };
}

function inferTitleAndSummary(
  components: Record<string, A2UIComponentNode>,
  dataModel: Record<string, unknown>,
  explicitTitle?: string,
  explicitSummary?: string,
): { title: string; summary: string } {
  let title = boundedText(explicitTitle, 140);
  let summary = boundedText(explicitSummary, 320);

  for (const node of Object.values(components)) {
    if (node.type === 'Text') {
      const hint = String(node.props.usageHint || node.props.variant || 'body');
      const txt = resolveBoundString(node.props.text, dataModel, 240);
      if (!txt) continue;
      if (!title && (hint === 'h1' || hint === 'h2' || hint === 'title')) {
        title = txt;
      } else if (!summary && (hint === 'body' || hint === 'caption' || hint === 'subtitle')) {
        summary = txt;
      }
    } else if (node.type === 'Tabs' && !summary) {
      const tabItems = Array.isArray(node.props.tabItems)
        ? node.props.tabItems
        : Array.isArray(node.props.tabs)
          ? node.props.tabs
          : [];
      const labels = tabItems
        .map((item) => (isRecord(item) ? resolveBoundString(item.title ?? item.label, dataModel, 40) : ''))
        .filter(Boolean);
      if (labels.length) summary = labels.join(' · ');
    }
  }

  return {
    title: title || '阅读卡片',
    summary,
  };
}

/**
 * Parses Google A2UI payloads in three compatible formats:
 * 1. A2UI v0.8 JSONL / array messages (`surfaceUpdate`, `dataModelUpdate`, `beginRendering`)
 * 2. A2UI v0.9 JSONL / array messages (`createSurface`, `updateComponents`, `updateDataModel`)
 * 3. Compact single-object shorthand (`{ surfaceId?, title?, root?, components: [...], dataModel? }`)
 */
export function parseA2UISurfaces(rawInput: string | unknown): A2UICardSurface[] {
  let parsedItems: unknown[] = [];

  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed);
      parsedItems = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      // Try JSONL (one JSON envelope per line — standard Google A2UI streaming format)
      const lines = trimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        try {
          parsedItems.push(JSON.parse(line));
        } catch {
          return [];
        }
      }
    }
  } else if (Array.isArray(rawInput)) {
    parsedItems = rawInput;
  } else if (isRecord(rawInput)) {
    parsedItems = [rawInput];
  } else {
    return [];
  }

  interface MutableSurface {
    surfaceId: string;
    title: string;
    subtitle: string;
    summary: string;
    frameless?: boolean;
    rootId: string;
    fallbackText: string;
    components: Record<string, A2UIComponentNode>;
    dataModel: Record<string, unknown>;
    order: number;
  }

  const surfaces = new Map<string, MutableSurface>();
  let orderCounter = 0;

  const getOrCreate = (surfaceIdRaw: unknown): MutableSurface => {
    const sid = boundedText(surfaceIdRaw, 80) || 'default';
    let s = surfaces.get(sid);
    if (!s) {
      s = {
        surfaceId: sid,
        title: '',
        subtitle: '',
        summary: '',
        frameless: undefined,
        rootId: '',
        fallbackText: '',
        components: {},
        dataModel: {},
        order: orderCounter++,
      };
      surfaces.set(sid, s);
    }
    return s;
  };

  const ingestComponents = (surface: MutableSurface, rawList: unknown) => {
    if (!Array.isArray(rawList)) return;
    for (const entry of rawList) {
      if (Object.keys(surface.components).length >= MAX_COMPONENTS) break;
      const normalized = normalizeComponentEntry(entry);
      if (normalized) {
        surface.components[normalized.id] = normalized;
        if (!surface.rootId) surface.rootId = normalized.id;
      }
    }
  };

  for (const item of parsedItems) {
    if (!isRecord(item)) continue;

    // Unwrap `{ type: "a2ui", data: ... }`
    const target = item.type === 'a2ui' && isRecord(item.data) ? item.data : item;

    // Already-normalized A2UICardSurface
    if (
      typeof target.rootId === 'string' &&
      isRecord(target.components) &&
      !Array.isArray(target.components)
    ) {
      const surface = getOrCreate(target.surfaceId || target.id);
      surface.title = boundedText(target.title, 140) || surface.title;
      surface.subtitle = boundedText(target.subtitle, 160) || surface.subtitle;
      surface.summary = boundedText(target.summary, 320) || surface.summary;
      if (typeof target.frameless === 'boolean') surface.frameless = target.frameless;
      surface.fallbackText = boundedText(target.fallbackText, 1200) || surface.fallbackText;
      surface.rootId = boundedText(target.rootId, 80) || surface.rootId;
      for (const [id, rawNode] of Object.entries(target.components)) {
        if (Object.keys(surface.components).length >= MAX_COMPONENTS) break;
        const normalized = normalizeComponentEntry(isRecord(rawNode) ? { id, ...rawNode } : null);
        if (normalized) surface.components[normalized.id] = normalized;
      }
      if (isRecord(target.dataModel)) {
        applyA2UIDataContents(surface.dataModel, target.dataModel);
      }
      continue;
    }

    // A2UI v0.8 envelopes
    if (isRecord(target.surfaceUpdate)) {
      const su = target.surfaceUpdate;
      const surface = getOrCreate(su.surfaceId);
      if (typeof su.title === 'string') surface.title = boundedText(su.title, 140);
      if (typeof su.subtitle === 'string') surface.subtitle = boundedText(su.subtitle, 160);
      if (typeof su.frameless === 'boolean') surface.frameless = su.frameless;
      ingestComponents(surface, su.components);
    }
    if (isRecord(target.dataModelUpdate)) {
      const du = target.dataModelUpdate;
      const surface = getOrCreate(du.surfaceId);
      const path = typeof du.path === 'string' ? du.path : '';
      applyA2UIDataContents(surface.dataModel, du.contents ?? du.value, path);
    }
    if (isRecord(target.beginRendering)) {
      const br = target.beginRendering;
      const surface = getOrCreate(br.surfaceId);
      if (typeof br.root === 'string' && br.root.trim()) surface.rootId = br.root.trim();
      if (typeof br.title === 'string') surface.title = boundedText(br.title, 140);
      if (typeof br.subtitle === 'string') surface.subtitle = boundedText(br.subtitle, 160);
      if (typeof br.frameless === 'boolean') surface.frameless = br.frameless;
    }

    // A2UI v0.9 envelopes
    if (isRecord(target.createSurface)) {
      const cs = target.createSurface;
      const surface = getOrCreate(cs.surfaceId);
      if (typeof cs.title === 'string') surface.title = boundedText(cs.title, 140);
      if (typeof cs.subtitle === 'string') surface.subtitle = boundedText(cs.subtitle, 160);
      if (typeof cs.frameless === 'boolean') surface.frameless = cs.frameless;
      if (typeof cs.root === 'string' && cs.root.trim()) surface.rootId = cs.root.trim();
    }
    if (isRecord(target.updateComponents)) {
      const uc = target.updateComponents;
      const surface = getOrCreate(uc.surfaceId);
      ingestComponents(surface, uc.components);
      if (typeof uc.root === 'string' && uc.root.trim()) surface.rootId = uc.root.trim();
    }
    if (isRecord(target.updateDataModel)) {
      const ud = target.updateDataModel;
      const surface = getOrCreate(ud.surfaceId);
      const path = typeof ud.path === 'string' ? ud.path : '';
      applyA2UIDataContents(surface.dataModel, ud.value ?? ud.contents, path);
    }

    // Compact single-object shorthand: { surfaceId?, title?, frameless?, root?, components: [...], dataModel? }
    if (Array.isArray(target.components)) {
      const surface = getOrCreate(target.surfaceId || target.id);
      if (typeof target.title === 'string') surface.title = boundedText(target.title, 140);
      if (typeof target.subtitle === 'string') surface.subtitle = boundedText(target.subtitle, 160);
      if (typeof target.summary === 'string') surface.summary = boundedText(target.summary, 320);
      if (typeof target.frameless === 'boolean') surface.frameless = target.frameless;
      if (typeof target.fallbackText === 'string') {
        surface.fallbackText = boundedText(target.fallbackText, 1200);
      }
      ingestComponents(surface, target.components);
      if (typeof target.root === 'string' && target.root.trim()) {
        surface.rootId = target.root.trim();
      } else if (surface.components.root) {
        surface.rootId = 'root';
      }
      if (isRecord(target.dataModel)) {
        applyA2UIDataContents(surface.dataModel, target.dataModel);
      }
    }
  }

  const results: A2UICardSurface[] = [];
  for (const s of [...surfaces.values()].sort((a, b) => a.order - b.order)) {
    const componentIds = Object.keys(s.components);
    if (!componentIds.length) continue;
    const rootId = s.rootId && s.components[s.rootId] ? s.rootId : componentIds[0];
    const rootNode = s.components[rootId];
    const inferred = inferTitleAndSummary(s.components, s.dataModel, s.title, s.summary);

    // Auto-frameless when no explicit title was set and root is a standalone Carousel or Row of Metrics
    let frameless = s.frameless;
    if (frameless === undefined && !s.title && !s.subtitle && rootNode) {
      if (rootNode.type === 'Carousel') {
        frameless = true;
      } else if (rootNode.type === 'Row') {
        const rawChildren = Array.isArray(rootNode.props.children) ? rootNode.props.children : [];
        const allMetrics =
          rawChildren.length >= 2 &&
          rawChildren.every((cid) => typeof cid === 'string' && s.components[cid]?.type === 'Metric');
        if (allMetrics) frameless = true;
      }
    }

    results.push({
      id: `a2ui-${s.surfaceId}-${results.length}`,
      surfaceId: s.surfaceId,
      title: inferred.title,
      subtitle: s.subtitle || undefined,
      summary: inferred.summary || undefined,
      frameless: frameless || undefined,
      rootId,
      components: s.components,
      dataModel: s.dataModel,
      fallbackText: s.fallbackText || undefined,
    });
  }
  return results;
}

/**
 * Extracts ```a2ui ... ``` blocks from assistant markdown text.
 * - When ```a2ui blocks are interleaved with prose (e.g. text -> card -> text -> card),
 *   replaces each block in-place with an @@RELAY_CARD_SLOT:<id>@@ marker so ChatView renders
 *   cards right where the assistant placed them in the reading flow.
 * - When all blocks sit at the end of the reply, strips them cleanly without trailing markers.
 * - Hides unclosed ```a2ui fences while streaming so raw JSON never flashes in chat.
 */
export function extractA2UISurfacesFromText(rawText: string): {
  cleanText: string;
  surfaces: A2UICardSurface[];
  hasPendingStreamBlock: boolean;
} {
  const surfaces: A2UICardSurface[] = [];
  const closedRegex = /```a2ui\s*([\s\S]*?)```/gi;
  const matches: Array<{
    start: number;
    end: number;
    parsed: A2UICardSurface[];
  }> = [];

  let match: RegExpExecArray | null;
  while ((match = closedRegex.exec(rawText)) !== null) {
    const body = match[1].trim();
    const parsed = parseA2UISurfaces(body).map((surface) => {
      const uniqueIdx = surfaces.length;
      const withUniqueId: A2UICardSurface = {
        ...surface,
        id: `a2ui-${surface.surfaceId}-${uniqueIdx}`,
      };
      surfaces.push(withUniqueId);
      return withUniqueId;
    });
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      parsed,
    });
  }

  // Hide an incomplete streaming ```a2ui block at the tail until closing fence arrives
  let tailLimit = rawText.length;
  let hasPendingStreamBlock = false;
  const afterLastClosed = matches.length ? matches[matches.length - 1].end : 0;
  const tailSlice = rawText.slice(afterLastClosed);
  const unclosedMatch = tailSlice.match(/```a2ui\b[\s\S]*$/i);
  if (unclosedMatch && unclosedMatch.index !== undefined) {
    hasPendingStreamBlock = true;
    tailLimit = afterLastClosed + unclosedMatch.index;
  }

  // Check if any valid block has non-whitespace prose after it (interleaved editorial layout)
  const validMatches = matches.filter((m) => m.parsed.length > 0);
  const hasInterleavedProse = validMatches.some((m, idx) => {
    const nextStart = idx + 1 < matches.length ? matches[idx + 1].start : tailLimit;
    return rawText.slice(m.end, nextStart).trim().length > 0;
  });

  let working = '';
  let cursor = 0;
  for (const m of matches) {
    working += rawText.slice(cursor, m.start);
    if (hasInterleavedProse && m.parsed.length > 0) {
      const slots = m.parsed.map((s) => formatInlineCardSlot(s.id)).join('\n\n');
      working += `\n\n${slots}\n\n`;
    }
    cursor = m.end;
  }
  working += rawText.slice(cursor, tailLimit);

  const cleanText = working.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText, surfaces, hasPendingStreamBlock };
}

/**
 * Realistic showcase A2UI reading cards so the user can test real mobile typography & tab switching immediately.
 */
export function buildA2UIReadingShowcase(): A2UICardSurface[] {
  const meetingCard = parseA2UISurfaces({
    surfaceId: 'group-meeting-brief',
    title: '明天 15:00 课题组会 · 准备概览',
    subtitle: '标签页切换阅读',
    root: 'root',
    dataModel: {
      metrics: {
        experimentsDone: '4 / 5',
        paperNotes: '3 篇',
        readiness: 82,
      },
      meeting: {
        time: '周三 15:00 - 16:30',
        location: '信息楼 402 · 同步腾讯会议',
        focus: '稀疏注意力消融实验结果与下阶段基线对比',
      },
    },
    components: [
      {
        id: 'root',
        type: 'Tabs',
        tabItems: [
          { title: '核心结论', child: 'tab-summary' },
          { title: '进展指标', child: 'tab-metrics' },
          { title: '汇报提纲', child: 'tab-outline' },
        ],
      },
      {
        id: 'tab-summary',
        type: 'Column',
        children: ['summary-lead', 'summary-kv'],
      },
      {
        id: 'summary-lead',
        type: 'Text',
        usageHint: 'body',
        text: '本周主要验证了长上下文稀疏路由策略，推理显存下降明显，精度基本持平，适合作为明天汇报主线。',
      },
      {
        id: 'summary-kv',
        type: 'KeyValue',
        items: [
          { label: '会议时间', value: { path: '/meeting/time' } },
          { label: '地点', value: { path: '/meeting/location' } },
          { label: '汇报重点', value: { path: '/meeting/focus' } },
        ],
      },
      {
        id: 'tab-metrics',
        type: 'Column',
        children: ['metrics-row', 'metrics-progress', 'metrics-note'],
      },
      {
        id: 'metrics-row',
        type: 'Row',
        columns: 2,
        children: ['m-exp', 'm-paper'],
      },
      {
        id: 'm-exp',
        type: 'Metric',
        label: '消融实验完成',
        value: { path: '/metrics/experimentsDone' },
        caption: '仅剩 32K 长度对照',
        tone: 'positive',
      },
      {
        id: 'm-paper',
        type: 'Metric',
        label: '新精读论文',
        value: { path: '/metrics/paperNotes' },
        caption: '已整理关键对比表',
      },
      {
        id: 'metrics-progress',
        type: 'Progress',
        label: '组会材料准备度',
        value: { path: '/metrics/readiness' },
        max: 100,
      },
      {
        id: 'metrics-note',
        type: 'Text',
        usageHint: 'caption',
        text: '剩余 1 组长序列跑分预计今晚在实验室电脑跑完。',
      },
      {
        id: 'tab-outline',
        type: 'List',
        ordered: true,
        items: [
          { title: '回顾上周遗留问题', detail: '说明长文本显存抖动的定位过程与修复结果', checked: true },
          { title: '展示 4 组消融曲线', detail: '重点对比 8K / 16K 下延迟与 PPL 变化', checked: true },
          { title: '确认下周实验排期', detail: '和导师对齐是否补充多卡吞吐测试', checked: false },
        ],
      },
    ],
  });

  const dashboardCard = parseA2UISurfaces({
    surfaceId: 'agent-dashboard-grid',
    frameless: true,
    root: 'grid',
    components: [
      {
        id: 'grid',
        type: 'Row',
        columns: 2,
        children: ['kpi-1', 'kpi-2', 'kpi-3', 'kpi-4'],
      },
      {
        id: 'kpi-1',
        type: 'Metric',
        label: '项目完成度',
        value: '76%',
        progress: 76,
        caption: '较上周提升 12%',
        tone: 'positive',
      },
      {
        id: 'kpi-2',
        type: 'Metric',
        label: '本月 API 支出',
        value: '¥28.60',
        caption: '预算 ¥50.00 · 范围内',
        tone: 'positive',
      },
      {
        id: 'kpi-3',
        type: 'Metric',
        icon: 'server',
        label: '服务器状态',
        value: '运行正常',
        caption: '内存占用 42%',
      },
      {
        id: 'kpi-4',
        type: 'Metric',
        icon: 'bell',
        label: '待处理通知',
        value: '8',
        caption: '其中 2 条重要提醒',
      },
    ],
  });

  return [...meetingCard, ...dashboardCard];
}

/**
 * Builds a complete ChatGPT-style flowing editorial preview message where prose and
 * lightweight A2UI cards are embedded inline in natural reading order.
 */
export function buildA2UIInlineShowcaseMessage(): {
  content: string;
  surfaces: A2UICardSurface[];
} {
  const kpiSurface = parseA2UISurfaces({
    surfaceId: 'demo-dashboard',
    frameless: true,
    root: 'grid',
    components: [
      { id: 'grid', type: 'Row', columns: 2, children: ['m1', 'm2', 'm3', 'm4'] },
      {
        id: 'm1',
        type: 'Metric',
        label: '项目完成度',
        value: '76%',
        progress: 76,
        caption: '较上周提升 12%',
        tone: 'positive',
      },
      {
        id: 'm2',
        type: 'Metric',
        label: '本月 API 支出',
        value: '¥28.60',
        caption: '预算 ¥50.00 · 预算范围内',
        tone: 'positive',
      },
      {
        id: 'm3',
        type: 'Metric',
        icon: 'server',
        label: '服务器状态',
        value: '运行正常',
        caption: '内存占用 42%',
      },
      {
        id: 'm4',
        type: 'Metric',
        icon: 'bell',
        label: '待处理通知',
        value: '8',
        caption: '其中 2 条重要通知',
      },
    ],
  })[0];

  const tableSurface = parseA2UISurfaces({
    surfaceId: 'demo-status-table',
    title: '重点任务进度',
    root: 'tbl',
    components: [
      {
        id: 'tbl',
        type: 'Table',
        columns: [
          { label: '项目' },
          { label: '状态' },
          { label: '进度' },
        ],
        rows: [
          [
            '个人 Agent 后端',
            { text: '进行中', tone: 'info' },
            { text: '85%', progress: 85 },
          ],
          [
            '移动端通知同步',
            { text: '已完成', tone: 'positive' },
            { text: '100%', progress: 100 },
          ],
          [
            '长序列消融实验',
            { text: '进行中', tone: 'info' },
            { text: '60%', progress: 60 },
          ],
          [
            '自动周报归档',
            { text: '待开始', tone: 'muted' },
            { text: '0%', progress: 0 },
          ],
        ],
      },
    ],
  })[0];

  const chartSurface = parseA2UISurfaces({
    surfaceId: 'demo-trend-chart',
    title: '近 7 天处理事件量',
    subtitle: '纯轻量矢量图表 · 零卡顿',
    root: 'chart',
    components: [
      {
        id: 'chart',
        type: 'Chart',
        kind: 'line',
        headline: '142 条',
        caption: '其中自动静默归档 118 条，仅打扰 4 次',
        unit: '条',
        data: [
          { label: '周一', value: 18 },
          { label: '周二', value: 24 },
          { label: '周三', value: 15 },
          { label: '周四', value: 29 },
          { label: '周五', value: 22 },
          { label: '周六', value: 14 },
          { label: '今天', value: 20 },
        ],
      },
    ],
  })[0];

  const tabsSurface = buildA2UIReadingShowcase()[0];

  const checklistSurface = parseA2UISurfaces({
    surfaceId: 'demo-checklist',
    title: '今日行动清单',
    subtitle: '点击条目直接勾选',
    root: 'chk',
    components: [
      {
        id: 'chk',
        type: 'Checklist',
        items: [
          { id: 'c1', title: '确认明天 15:00 组会汇报提纲', checked: true },
          { id: 'c2', title: '检查实验室电脑 32K 序列跑分进度', checked: false },
          { id: 'c3', title: '核对本周手机通知流水账单汇总', checked: false },
          { id: 'c4', title: '整理 3 篇新精读论文对比表格', checked: false },
        ],
      },
    ],
  })[0];

  const carouselSurface = parseA2UISurfaces({
    surfaceId: 'demo-carousel',
    frameless: true,
    root: 'car',
    components: [
      {
        id: 'car',
        type: 'Carousel',
        items: [
          {
            icon: 'cpu',
            title: '云端主动认知',
            description: '自动归档手机通知与账单，按情景研判是否提醒。',
            metric: '03',
            meta: '活跃规则',
          },
          {
            icon: 'server',
            title: '电脑协同节点',
            description: '经内网安全派发终端检查、截图与文件整理。',
            metric: '在线',
            meta: '低延迟',
          },
          {
            icon: 'file',
            title: '科研资料库',
            description: '自动同步论文笔记、实验进展与组会提纲。',
            metric: '12',
            meta: '已沉淀条目',
          },
        ],
      },
    ],
  })[0];

  const surfaces = [
    kpiSurface,
    tableSurface,
    chartSurface,
    tabsSurface,
    checklistSurface,
    carouselSurface,
  ].map((s, idx) => ({ ...s, id: `a2ui-${s.surfaceId}-${idx}` }));

  const content = [
    '以下内容全部采用无气泡平铺排版，所有阅读卡片直接嵌在正文流中，你可以在手机上滑动和点击体验实际手感。',
    '',
    '## 01. 信息卡片与仪表盘',
    '',
    formatInlineCardSlot(surfaces[0].id),
    '',
    '这种 2×2 卡片组适合每日简报、账单汇总与服务器巡检，直接铺在画布里不会层层套框。',
    '',
    '## 02. 表格与状态展示',
    '',
    formatInlineCardSlot(surfaces[1].id),
    '',
    '## 03. 轻量数据趋势图',
    '',
    formatInlineCardSlot(surfaces[2].id),
    '',
    '## 04. 标签页与动态内容切换',
    '',
    formatInlineCardSlot(surfaces[3].id),
    '',
    '## 05. 可交互任务清单',
    '',
    formatInlineCardSlot(surfaces[4].id),
    '',
    '## 06. 横向滑动卡片',
    '',
    formatInlineCardSlot(surfaces[5].id),
    '',
    '下方同时附带原有高德地图、简报、提醒、文件与审批卡片预览；如需让云端助理在真实对话里按需生成这些内嵌卡片，点「+ → 卡片 → 协议」即可。',
  ].join('\n');

  return { content, surfaces };
}
