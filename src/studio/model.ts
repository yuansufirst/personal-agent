import type { TabKey } from '../types/relay';

export const STUDIO_VERSION = 1;
export const DRAFT_KEY = 'relay-ui-studio-draft-v1';
export const PAGES: { id: TabKey; label: string; title: string; source: string }[] = [
  { id: 'chat', label: 'Chat', title: '对话', source: 'src/components/ChatView.tsx' },
  { id: 'research', label: 'Feeds', title: '动态', source: 'src/components/ResearchView.tsx' },
  { id: 'goals', label: 'Goals', title: '目标', source: 'src/components/GoalsView.tsx' },
  { id: 'health', label: 'Health', title: '健康', source: 'src/components/HealthView.tsx' },
  { id: 'space', label: 'Library', title: '资料库', source: 'src/components/SpaceView.tsx' },
  { id: 'lab', label: 'Research', title: '科研', source: 'src/components/ResearchLabView.tsx' },
];
export const FONTS = [
  { label: '跟随原界面', value: '' },
  { label: '系统黑体', value: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif' },
  { label: '微软雅黑', value: '"Microsoft YaHei", sans-serif' },
  { label: '思源黑体', value: '"Noto Sans SC", sans-serif' },
  { label: '宋体 / 衬线', value: '"Noto Serif SC", "SimSun", serif' },
  { label: '等宽字体', value: '"Cascadia Code", Consolas, monospace' },
];
export const STYLE_KEYS = [
  'fontSize', 'fontFamily', 'fontWeight', 'fontStyle', 'lineHeight', 'letterSpacing',
  'textAlign', 'textDecoration', 'color', 'backgroundColor', 'borderColor', 'borderRadius',
  'borderWidth', 'borderStyle', 'boxShadow', 'paddingTop', 'paddingBottom', 'paddingLeft',
  'paddingRight', 'marginTop', 'marginBottom', 'gap', 'minHeight',
] as const;
export type StyleKey = typeof STYLE_KEYS[number];
export type ElementStyle = Partial<Record<StyleKey, string>>;
export interface ElementInfo {
  id: string;
  page: TabKey;
  source: string;
  path: string;
  tag: string;
  kind: 'text' | 'button' | 'card' | 'input' | 'layout';
  label: string;
  originalText: string | null;
  textKind: 'text' | 'placeholder' | null;
  className: string;
  baseline: ElementStyle;
}
export interface ElementEdit {
  target: ElementInfo;
  styles: ElementStyle;
  text?: string;
}
export interface GlobalStyle {
  fontScale: number;
  fontFamily: string;
  background: string;
  surface: string;
  text: string;
  accent: string;
  cardRadius: number | null;
  cardPadding: number | null;
}
export interface StudioDesign {
  version: 1;
  name: string;
  globals: GlobalStyle;
  edits: Record<string, ElementEdit>;
}
export interface PreviewState {
  design: StudioDesign;
  page: TabKey;
  dark: boolean;
  interactive: boolean;
  compare: boolean;
  selectedId: string | null;
}
export const EMPTY_GLOBALS: GlobalStyle = {
  fontScale: 1, fontFamily: '', background: '', surface: '', text: '', accent: '',
  cardRadius: null, cardPadding: null,
};
export function emptyDesign(): StudioDesign {
  return { version: 1, name: '我的 Relay 方案', globals: { ...EMPTY_GLOBALS }, edits: {} };
}
export const KIND_LABELS: Record<ElementInfo['kind'], string> = {
  text: '文字', button: '按钮', card: '卡片', input: '输入框', layout: '容器',
};
export function cssName(key: string): string { return key.replace(/[A-Z]/g, (char) => '-' + char.toLowerCase()); }
export function isSafeStyle(key: string, value: unknown): value is string {
  if (!STYLE_KEYS.includes(key as StyleKey) || typeof value !== 'string' || value.length > 240) return false;
  if (/[;{}<>\\]|url\s*\(|expression\s*\(|@import/i.test(value)) return false;
  return /^[\w\s#(),.%+\-"'/]*$/.test(value);
}
export function validateDesign(raw: unknown): StudioDesign {
  if (!raw || typeof raw !== 'object') throw new Error('这不是 Relay Studio 方案文件');
  const obj = raw as Record<string, any>;
  if (obj.version !== 1 || !obj.globals || !obj.edits || Array.isArray(obj.edits)) throw new Error('方案格式或版本不兼容');
  if (Object.keys(obj.edits).length > 2000) throw new Error('方案中的修改项过多');
  const design = emptyDesign();
  design.name = typeof obj.name === 'string' ? obj.name.slice(0, 80) : design.name;
  const number = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
  design.globals.fontScale = number(obj.globals.fontScale, 0.7, 1.6, 1);
  if (FONTS.some((font) => font.value === obj.globals.fontFamily)) design.globals.fontFamily = obj.globals.fontFamily;
  for (const key of ['background', 'surface', 'text', 'accent'] as const) {
    const value = obj.globals[key];
    if (typeof value === 'string' && /^(?:#[\da-fA-F]{3,8})?$/.test(value)) design.globals[key] = value;
  }
  for (const key of ['cardRadius', 'cardPadding'] as const) {
    if (obj.globals[key] !== null && obj.globals[key] !== undefined) design.globals[key] = number(obj.globals[key], 0, 60, 0);
  }
  for (const [id, candidate] of Object.entries(obj.edits) as [string, any][]) {
    const target = candidate?.target;
    if (!target || !PAGES.some((page) => page.id === target.page) ||
        typeof target.path !== 'string' || !/^(?:\d+\.)*\d+$/.test(target.path) ||
        id !== `${target.page}/${target.path}` || !candidate.styles) throw new Error('方案包含无效的元素位置');
    const cleanTarget: ElementInfo = {
      id, page: target.page, path: target.path,
      source: PAGES.find((page) => page.id === target.page)!.source,
      tag: String(target.tag || 'div').slice(0, 20),
      kind: Object.hasOwn(KIND_LABELS, target.kind) ? target.kind : 'layout',
      label: String(target.label || '元素').slice(0, 80),
      originalText: typeof target.originalText === 'string' ? target.originalText.slice(0, 10000) : null,
      textKind: ['text', 'placeholder'].includes(target.textKind) ? target.textKind : null,
      className: String(target.className || '').slice(0, 3000), baseline: {},
    };
    for (const key of STYLE_KEYS) if (isSafeStyle(key, target.baseline?.[key])) cleanTarget.baseline[key] = target.baseline[key];
    const styles: ElementStyle = {};
    for (const [key, value] of Object.entries(candidate.styles)) {
      if (!isSafeStyle(key, value)) throw new Error('方案中包含不支持的样式');
      styles[key as StyleKey] = value;
    }
    design.edits[id] = { target: cleanTarget, styles,
      ...(typeof candidate.text === 'string' && cleanTarget.textKind ? { text: candidate.text.slice(0, 10000) } : {}),
    };
  }
  return design;
}
export function exportDesign(design: StudioDesign) {
  return { ...design, exportedAt: new Date().toISOString(), app: 'personal-agent / Relay',
    previewData: 'isolated-samples', purpose: '请根据此方案修改对应 App 组件；locator 指向调样预览，source/originalText/className 用于源码定位。' };
}
export function designSummary(design: StudioDesign): string {
  const lines = [`# ${design.name}`, '', '由 Relay Studio 导出。预览使用示例数据，文案修改请结合原组件确认作用范围。', ''];
  const changedGlobals = Object.entries(design.globals).filter(([key, value]) => value !== (EMPTY_GLOBALS as any)[key]);
  if (changedGlobals.length) { lines.push('## 整体样式', ''); changedGlobals.forEach(([key, value]) => lines.push(`- ${key}: ${value}`)); lines.push(''); }
  for (const edit of Object.values(design.edits)) {
    lines.push(`## ${PAGES.find((page) => page.id === edit.target.page)?.label} · ${edit.target.label}`, '',
      `组件：${edit.target.source}`, `位置：${edit.target.id}`);
    if (edit.text !== undefined) lines.push(`原文：${JSON.stringify(edit.target.originalText)}`, `新文案：${JSON.stringify(edit.text)}`);
    for (const [key, value] of Object.entries(edit.styles)) lines.push(`- ${cssName(key)}: ${value}`);
    lines.push('');
  }
  return lines.join('\n');
}
