import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import {
  ArrowUpLeft, Bold, Check, ChevronDown, ChevronRight, CircleHelp, Columns2, Download, FileJson,
  FolderOpen, Grip, Heart, Layers, MessageSquare, Moon, MousePointer2,
  Redo2, RotateCcw, Search, SlidersHorizontal, Smartphone, Sun, Target, Type, Undo2, Upload, X,
  AlignLeft, AlignCenter, AlignRight, Italic, Underline, FlaskConical, LibraryBig, Radio,
} from 'lucide-react';
import type { TabKey } from '../types/relay';
import { captureLayout, layoutHtml } from './layoutExport';
import {
  DRAFT_KEY, EMPTY_GLOBALS, FONTS, KIND_LABELS, PAGES, designSummary, emptyDesign, exportDesign,
  validateDesign, type ElementEdit, type ElementInfo, type ElementStyle, type GlobalStyle, type PreviewState, type StudioDesign, type StyleKey,
} from './model';

interface History { past: StudioDesign[]; present: StudioDesign; future: StudioDesign[]; key: string; at: number }
type Action = { type: 'set'; design: StudioDesign; key?: string } | { type: 'undo' | 'redo' };
function reducer(state: History, action: Action): History {
  if (action.type === 'undo') {
    if (!state.past.length) return state;
    return { past: state.past.slice(0, -1), present: state.past.at(-1)!, future: [state.present, ...state.future], key: '', at: 0 };
  }
  if (action.type === 'redo') {
    if (!state.future.length) return state;
    return { past: [...state.past, state.present], present: state.future[0], future: state.future.slice(1), key: '', at: 0 };
  }
  if (action.type !== 'set' || JSON.stringify(state.present) === JSON.stringify(action.design)) return state;
  const coalesce = action.key && state.key === action.key && Date.now() - state.at < 750;
  return { past: coalesce ? state.past : [...state.past, state.present].slice(-70), present: action.design, future: [], key: action.key || '', at: Date.now() };
}
function initialHistory(): History {
  let design = emptyDesign();
  try { const saved = localStorage.getItem(DRAFT_KEY); if (saved) design = validateDesign(JSON.parse(saved)); } catch { /* Open a clean draft. */ }
  return { past: [], present: design, future: [], key: '', at: 0 };
}
const PAGE_ICONS = { chat: MessageSquare, research: Radio, goals: Target, health: Heart, space: LibraryBig, lab: FlaskConical };
const SHADOWS = [
  { label: '无阴影', value: 'none' },
  { label: '轻柔', value: '0 2px 8px rgba(15,23,42,0.06)' },
  { label: '浮起', value: '0 6px 24px rgba(15,23,42,0.12)' },
  { label: '明显', value: '0 12px 32px rgba(15,23,42,0.20)' },
];
function hexColor(value: string, fallback = '#ffffff') {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  const parts = value.match(/[\d.]+/g);
  if (value === 'transparent' || (value.startsWith('rgba') && parts?.length === 4 && Number(parts[3]) === 0)) return fallback;
  if (value.startsWith('rgb') && parts && parts.length >= 3) return '#' + parts.slice(0, 3).map((n) => Math.round(Number(n)).toString(16).padStart(2, '0')).join('');
  return fallback;
}
function download(filename: string, content: string, type: string) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function Range({ label, value, min, max, step = 1, unit = 'px', onChange }: {
  label: string; value: number; min: number; max: number; step?: number; unit?: string; onChange: (value: number) => void;
}) {
  return <div className="studio-range"><div className="field-heading"><label>{label}</label>
    <div className="number-unit"><input aria-label={label} type="number" min={min} max={max} step={step} value={Number(value.toFixed(2))}
      onChange={(event) => { if (event.target.value !== '') onChange(Math.max(min, Math.min(max, Number(event.target.value)))); }} /><span>{unit}</span></div></div>
    <input className="range-input" aria-label={`${label}滑杆`} type="range" min={min} max={max} step={step} value={value} onChange={(event) => onChange(Number(event.target.value))} />
  </div>;
}
function Color({ label, value, onChange, fallback = '#ffffff' }: { label: string; value: string; fallback?: string; onChange: (value: string) => void }) {
  return <div className="color-field"><span>{label}</span><div className="color-control">
    <input type="color" aria-label={label} value={hexColor(value, fallback)} onChange={(event) => onChange(event.target.value)} />
    <input aria-label={`${label}色值`} value={value} placeholder="跟随原版" spellCheck={false} onChange={(event) => {
      const next = event.target.value;
      if (next === '' || /^#[0-9a-f]{0,8}$/i.test(next) || next === 'transparent') onChange(next);
    }} />
    {value && <button className="mini-icon" title={`恢复${label}`} onClick={() => onChange('')}><X size={12} /></button>}
  </div></div>;
}
function Select({ label, value, options, onChange }: { label: string; value: string; options: { label: string; value: string }[]; onChange: (value: string) => void }) {
  return <label className="select-field"><span>{label}</span><div><select aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
    {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select><ChevronDown size={14} /></div></label>;
}

export function Studio() {
  const [history, dispatch] = useReducer(reducer, undefined, initialHistory);
  const design = history.present;
  const [page, setPage] = useState<TabKey>('goals');
  const [selected, setSelected] = useState<ElementInfo | null>(null);
  const [layers, setLayers] = useState<ElementInfo[]>([]);
  const [tab, setTab] = useState<'element' | 'global' | 'changes'>('element');
  const [dark, setDark] = useState(false);
  const [interactive, setInteractive] = useState(false);
  const [compare, setCompare] = useState(false);
  const [deviceWidth, setDeviceWidth] = useState(390);
  const [zoom, setZoom] = useState('fit');
  const [stageSize, setStageSize] = useState({ width: 750, height: 780 });
  const [query, setQuery] = useState('');
  const [toast, setToast] = useState('');
  const [saved, setSaved] = useState(true);
  const [exportOpen, setExportOpen] = useState(false);
  const [makingLayout, setMakingLayout] = useState(false);
  const iframe = useRef<HTMLIFrameElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const importer = useRef<HTMLInputElement>(null);
  const currentState = useRef<PreviewState | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const notify = useCallback((text: string) => {
    setToast(text); if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(''), 3800);
  }, []);
  const send = useCallback((type: string, payload: object = {}) => {
    iframe.current?.contentWindow?.postMessage({ type: `relay-studio:${type}`, ...payload }, location.origin);
  }, []);
  const navigate = useCallback((next: TabKey) => { setPage(next); setSelected(null); setLayers([]); setCompare(false); }, []);
  const previewState: PreviewState = { design, page, dark, interactive, compare, selectedId: selected?.id || null };
  currentState.current = previewState;
  useEffect(() => { send('state', { state: previewState }); }, [design, page, dark, interactive, compare, selected?.id, send]);
  useEffect(() => {
    const receive = (event: MessageEvent) => {
      if (event.origin !== location.origin || event.source !== iframe.current?.contentWindow) return;
      if (event.data?.type === 'relay-studio:ready') send('state', { state: currentState.current });
      if (event.data?.type === 'relay-studio:selected') { setSelected(event.data.element); if (event.data.element) setTab('element'); }
      if (event.data?.type === 'relay-studio:layers') setLayers(event.data.elements);
      if (event.data?.type === 'relay-studio:navigate') navigate(event.data.page);
      if (event.data?.type === 'relay-studio:notice') notify(event.data.text);
      if (event.data?.type === 'relay-studio:shortcut') dispatch({ type: event.data.key === 'y' || event.data.shift ? 'redo' : 'undo' });
    };
    window.addEventListener('message', receive);
    return () => window.removeEventListener('message', receive);
  }, [send, navigate, notify]);
  useEffect(() => {
    try { localStorage.setItem(DRAFT_KEY, JSON.stringify(design)); setSaved(true); }
    catch { setSaved(false); }
  }, [design]);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setStageSize({ width: entry.contentRect.width, height: entry.contentRect.height }));
    if (stage.current) observer.observe(stage.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.target instanceof HTMLElement && event.target.matches('input,textarea,select')) return;
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault(); dispatch({ type: event.key === 'y' || event.shiftKey ? 'redo' : 'undo' });
      }
      if (event.key === 'Escape') { setExportOpen(false); setSelected(null); }
    };
    window.addEventListener('keydown', keydown);
    return () => { window.removeEventListener('keydown', keydown); if (toastTimer.current) clearTimeout(toastTimer.current); };
  }, []);
  const changedGlobals = Object.entries(design.globals).filter(([key, value]) => value !== (EMPTY_GLOBALS as any)[key]).length;
  const edits = Object.values(design.edits);
  const edit = selected ? design.edits[selected.id] : undefined;
  const effective = selected ? { ...selected.baseline,
    ...(design.globals.fontScale !== 1 && selected.baseline.fontSize
      ? { fontSize: `${parseFloat(selected.baseline.fontSize) * design.globals.fontScale}px` } : {}),
    ...edit?.styles,
  } : {};
  const number = (key: StyleKey, fallback: number) => parseFloat(effective[key] || '') || (effective[key] === '0px' || effective[key] === '0' ? 0 : fallback);
  const commit = (next: StudioDesign, key?: string) => dispatch({ type: 'set', design: next, key });
  const changeElement = (patch: { styles?: ElementStyle; text?: string }, key: string) => {
    if (!selected) return;
    const previous = design.edits[selected.id] || { target: selected, styles: {} };
    const next: ElementEdit = { ...previous, ...patch, styles: { ...previous.styles, ...patch.styles } };
    for (const [property, value] of Object.entries(next.styles)) if (value === '') delete next.styles[property as StyleKey];
    if (next.text === next.target.originalText) delete next.text;
    const newEdits = { ...design.edits };
    if (!Object.keys(next.styles).length && next.text === undefined) delete newEdits[selected.id];
    else newEdits[selected.id] = next;
    commit({ ...design, edits: newEdits }, `${selected.id}/${key}`);
  };
  const changeStyle = (key: StyleKey, value: string) => changeElement({ styles: { [key]: value } }, key);
  const global = <K extends keyof GlobalStyle,>(key: K, value: GlobalStyle[K]) => commit({ ...design, globals: { ...design.globals, [key]: value } }, `global/${key}`);
  const resetElement = (id: string) => { const next = { ...design.edits }; delete next[id]; commit({ ...design, edits: next }); };
  const visibleLayers = useMemo(() => layers.filter((item) => item.label.toLowerCase().includes(query.toLowerCase()))
    .filter((item) => item.kind !== 'layout' && (item.kind !== 'text' || (item.originalText?.trim().length || 0) > 1)).slice(0, 65), [layers, query]);
  const scale = zoom === 'fit' ? Math.min(1, Math.max(0.35, (stageSize.height - 68) / 864), Math.max(0.35, (stageSize.width - 70) / (deviceWidth + 20))) : Number(zoom);
  const downloadJson = () => {
    const filename = (design.name.trim() || 'Relay 界面方案').replace(/[<>:"/\\|?*]/g, '-');
    download(`${filename}.json`, JSON.stringify(exportDesign(design), null, 2), 'application/json');
    notify('方案已导出，之后把 JSON 文件发给我即可');
  };
  const downloadLayout = async () => {
    setMakingLayout(true); notify('正在把六个页面转换成可自由编辑的 HTML…');
    try {
      const project = await captureLayout(design);
      download('Relay布局编辑器.html', layoutHtml(project), 'text/html;charset=utf-8');
      notify('HTML 已下载，双击它即可自由编辑布局');
    } catch (error) { notify(error instanceof Error ? error.message : '生成 HTML 失败'); }
    finally { setMakingLayout(false); }
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    try {
      if (file.size > 2 * 1024 * 1024) throw new Error('方案文件超过 2 MB，请选择 Relay Studio 导出的 JSON');
      commit(validateDesign(JSON.parse(await file.text())));
      notify('已导入方案，可以继续调整');
    } catch (error) { notify(error instanceof Error ? error.message : '方案导入失败'); }
    if (importer.current) importer.current.value = '';
  };
  return <div className="studio-shell">
    <header className="studio-topbar">
      <div className="studio-brand"><span className="brand-symbol"><SlidersHorizontal size={19} /></span><strong>Relay <span>Studio</span></strong></div>
      <span className="topbar-divider" />
      <div className="design-name"><input aria-label="方案名称" value={design.name} onChange={(event) => commit({ ...design, name: event.target.value.slice(0, 80) }, 'name')} /><ChevronDown size={14} /></div>
      <span className="draft-status">{saved ? <Check size={13} /> : <CircleHelp size={13} />}{saved ? '草稿已保存' : '请及时导出'}</span>
      <div className="topbar-actions"><div className="history-actions">
        <button className="icon-button" title="撤销 · Ctrl Z" aria-label="撤销" disabled={!history.past.length} onClick={() => dispatch({ type: 'undo' })}><Undo2 size={17} /></button>
        <button className="icon-button" title="重做 · Ctrl Shift Z" aria-label="重做" disabled={!history.future.length} onClick={() => dispatch({ type: 'redo' })}><Redo2 size={17} /></button>
      </div><button className="studio-button quiet" onClick={() => importer.current?.click()}><Upload size={15} />导入</button>
      <button className="studio-button" disabled={makingLayout} onClick={() => void downloadLayout()}>{makingLayout ? '正在生成…' : '生成布局编辑 HTML'}</button>
      <button className="studio-button primary" onClick={() => setExportOpen(true)}><Download size={16} />导出方案</button></div>
      <input hidden ref={importer} type="file" accept=".json,application/json" onChange={(event) => void importFile(event.target.files?.[0])} />
    </header>

    <aside className="studio-sidebar">
      <div className="sidebar-heading"><span>页面</span><span className="soft-badge">6</span></div>
      <div className="page-list">{PAGES.map((item) => { const Icon = PAGE_ICONS[item.id]; const count = edits.filter((edit) => edit.target.page === item.id).length;
        return <button key={item.id} className={`page-button ${page === item.id ? 'active' : ''}`} onClick={() => navigate(item.id)}>
          <Icon size={17} /><span>{item.label}<small>{item.title}</small></span>{count > 0 && <span className="page-count">{count}</span>}
        </button>;
      })}</div>
      <div className="sidebar-heading layers-heading"><span><Layers size={14} /> 页面元素</span><span className="soft-badge">{visibleLayers.length}</span></div>
      <label className="layer-search"><Search size={14} /><input aria-label="搜索页面元素" placeholder="查找文字或组件" value={query} onChange={(event) => setQuery(event.target.value)} /></label>
      <div className="layer-list">{visibleLayers.map((item) => <button key={item.id} title={item.label} className={`layer-button ${selected?.id === item.id ? 'selected' : ''}`}
        onClick={() => { setInteractive(false); setCompare(false); send('select', { id: item.id }); }}>
        {item.kind === 'text' ? <Type size={13} /> : item.kind === 'card' ? <Columns2 size={13} /> : <MousePointer2 size={13} />}<span>{item.label}</span>{design.edits[item.id] && <span className="edited-mark"><Check size={11} /></span>}
      </button>)}</div>
      <div className="sidebar-foot"><Smartphone size={15} /><div>复用当前 App 界面<small>独立示例数据 · 仅导出方案</small></div></div>
    </aside>

    <main className="studio-canvas">
      <div className="canvas-toolbar"><div className="canvas-breadcrumb"><span>页面</span><ChevronRight size={13} /><strong>{PAGES.find((item) => item.id === page)?.label}</strong></div>
        <div className="canvas-controls"><div className="mode-switch"><button className={!interactive ? 'active' : ''} onClick={() => setInteractive(false)}><MousePointer2 size={14} />点选</button>
          <button className={interactive ? 'active' : ''} onClick={() => { setInteractive(true); setCompare(false); }}><Smartphone size={14} />操作</button></div>
          <button className={`icon-button ${dark ? 'pressed' : ''}`} title={dark ? '切换浅色预览' : '切换深色预览'} aria-label="切换预览主题" onClick={() => setDark(!dark)}>{dark ? <Moon size={16} /> : <Sun size={16} />}</button>
          <button className={`compare-button ${compare ? 'pressed' : ''}`} aria-pressed={compare} onClick={() => { setCompare(!compare); setInteractive(false); }}><Columns2 size={15} />原版对照</button>
        </div>
      </div>
      <div className="canvas-stage" ref={stage}>
        <div className="canvas-caption"><span className="viewport-chip">{compare ? '正在查看原版' : interactive ? '操作预览' : '实时预览'}</span><span>{deviceWidth} × 844</span></div>
        <div className="scaled-device" style={{ width: (deviceWidth + 16) * scale, height: 860 * scale }}>
          <div className="phone-device" style={{ width: deviceWidth + 16, height: 860, transform: `scale(${scale})` }}>
            <iframe ref={iframe} title="Relay 手机界面预览" src="./ui-preview.html" style={{ width: deviceWidth, height: 844 }} />
          </div>
        </div>
        <div className="canvas-help"><MousePointer2 size={13} />{compare ? '关闭原版对照，继续查看你的调整' : interactive ? '试试展开卡片、切换分类或打开详情' : '点击文字或组件开始调整；按 Alt 点选外层'}</div>
      </div>
      <footer className="canvas-footer"><div><Smartphone size={14} /><select aria-label="手机预览宽度" value={deviceWidth} onChange={(event) => setDeviceWidth(Number(event.target.value))}>
        <option value={360}>紧凑手机 · 360</option><option value={390}>标准手机 · 390</option><option value={430}>大屏手机 · 430</option></select><ChevronDown size={12} /></div>
        <div className="zoom-control"><select aria-label="画布缩放" value={zoom} onChange={(event) => setZoom(event.target.value)}><option value="fit">适应画布</option><option value="0.65">65%</option><option value="0.85">85%</option><option value="1">100%</option></select><ChevronDown size={12} /></div>
      </footer>
    </main>

    <aside className="studio-inspector">
      <div className="inspector-tabs">{([{ id: 'element', text: '元素' }, { id: 'global', text: '整体' }, { id: 'changes', text: '修改记录' }] as const).map((item) =>
        <button key={item.id} className={tab === item.id ? 'active' : ''} onClick={() => setTab(item.id)}>{item.text}{item.id === 'changes' && edits.length + changedGlobals > 0 && <span>{edits.length + changedGlobals}</span>}</button>
      )}</div>
      <div className="inspector-scroll">
        {tab === 'element' && (!selected ? <div className="inspector-empty"><div className="selection-illustration"><span /><MousePointer2 size={28} /></div>
          <h2>从喜欢的细节开始</h2><p>点击左边预览中的文字、按钮或卡片，这里就会出现它的设置。</p>
          <div className="mini-guide"><span><Type size={16} />调整字号与文案</span><span><Columns2 size={16} />试试圆角、颜色与留白</span><span><Undo2 size={16} />随时撤销，放心尝试</span></div>
          <button className="studio-button" onClick={() => setTab('global')}><SlidersHorizontal size={15} />先调整整体风格</button>
        </div> : <>
          <section className="selection-header"><div><span className="selection-type">{KIND_LABELS[selected.kind]}</span><span className="selection-tag">{selected.tag}</span></div>
            <h2 title={selected.label}>{selected.label}</h2><div className="selection-actions"><button onClick={() => send('parent')}><ArrowUpLeft size={13} />选外层</button>
              <button disabled={!edit} onClick={() => resetElement(selected.id)}><RotateCcw size={13} />恢复此元素</button></div></section>
          {selected.textKind && <section className="inspector-section"><h3>文案</h3><textarea className="copy-editor" aria-label="元素文案" rows={3} value={edit?.text ?? selected.originalText ?? ''}
            onChange={(event) => changeElement({ text: event.target.value }, 'text')} /><p className="field-note">{selected.textKind === 'placeholder' ? '输入框的提示文字' : '这处文字的预览内容'}</p></section>}
          {(selected.textKind || selected.kind === 'text' || selected.kind === 'input') && <section className="inspector-section"><h3><Type size={15} />字体与排版</h3>
            <Select label="字体" value={edit?.styles.fontFamily || ''} options={FONTS} onChange={(value) => changeStyle('fontFamily', value)} />
            <Range label="字号" value={number('fontSize', 14)} min={9} max={48} onChange={(value) => changeStyle('fontSize', `${value}px`)} />
            <Select label="字重" value={String(Math.round(number('fontWeight', 400) / 100) * 100)} options={[300, 400, 500, 600, 700, 800].map((value) => ({ label: `${value} · ${value < 400 ? '细体' : value === 400 ? '常规' : value < 600 ? '中等' : value < 700 ? '半粗' : '粗体'}`, value: String(value) }))} onChange={(value) => changeStyle('fontWeight', value)} />
            <div className="format-row"><div className="format-group"><button title="加粗" aria-label="加粗" aria-pressed={number('fontWeight', 400) >= 600} onClick={() => changeStyle('fontWeight', number('fontWeight', 400) >= 600 ? '400' : '700')}><Bold size={16} /></button>
              <button title="斜体" aria-label="斜体" aria-pressed={effective.fontStyle === 'italic'} onClick={() => changeStyle('fontStyle', effective.fontStyle === 'italic' ? 'normal' : 'italic')}><Italic size={16} /></button>
              <button title="下划线" aria-label="下划线" aria-pressed={effective.textDecoration?.includes('underline')} onClick={() => changeStyle('textDecoration', effective.textDecoration?.includes('underline') ? 'none' : 'underline')}><Underline size={16} /></button></div>
              <div className="format-group">{[{ id: 'left', Icon: AlignLeft, title: '左对齐' }, { id: 'center', Icon: AlignCenter, title: '居中' }, { id: 'right', Icon: AlignRight, title: '右对齐' }].map(({ id, Icon, title }) => <button key={id} aria-label={title} title={title} aria-pressed={effective.textAlign === id} onClick={() => changeStyle('textAlign', id)}><Icon size={16} /></button>)}</div></div>
            <div className="two-fields"><Range label="行高" value={number('lineHeight', number('fontSize', 14) * 1.5)} min={10} max={72} onChange={(value) => changeStyle('lineHeight', `${value}px`)} />
              <Range label="字距" value={number('letterSpacing', 0)} min={-1} max={6} step={0.1} onChange={(value) => changeStyle('letterSpacing', `${value}px`)} /></div>
            <Color label="文字颜色" value={edit?.styles.color || ''} fallback={hexColor(selected.baseline.color || '', '#111827')} onChange={(value) => changeStyle('color', value)} />
          </section>}
          <section className="inspector-section"><h3><Columns2 size={15} />外观</h3>
            <Color label="背景" value={edit?.styles.backgroundColor || ''} fallback={hexColor(selected.baseline.backgroundColor || '')} onChange={(value) => changeStyle('backgroundColor', value)} />
            <Range label="圆角" value={number('borderRadius', 0)} min={0} max={60} onChange={(value) => changeStyle('borderRadius', `${value}px`)} />
            <Color label="边框颜色" value={edit?.styles.borderColor || ''} fallback={hexColor(selected.baseline.borderColor || '', '#e2e8f0')} onChange={(value) => changeStyle('borderColor', value)} />
            <Range label="边框宽度" value={number('borderWidth', 0)} min={0} max={6} onChange={(value) => changeElement({ styles: { borderWidth: `${value}px`, borderStyle: 'solid' } }, 'borderWidth')} />
            <Select label="阴影" value={edit?.styles.boxShadow || ''} options={[{ label: '跟随原版', value: '' }, ...SHADOWS]} onChange={(value) => changeStyle('boxShadow', value)} />
          </section>
          <section className="inspector-section"><h3><Grip size={15} />留白与间距</h3>
            <Range label="左右内边距" value={number('paddingLeft', 0)} min={0} max={60} onChange={(value) => changeElement({ styles: { paddingLeft: `${value}px`, paddingRight: `${value}px` } }, 'paddingX')} />
            <Range label="上下内边距" value={number('paddingTop', 0)} min={0} max={60} onChange={(value) => changeElement({ styles: { paddingTop: `${value}px`, paddingBottom: `${value}px` } }, 'paddingY')} />
            <div className="two-fields"><Range label="上方间距" value={number('marginTop', 0)} min={0} max={60} onChange={(value) => changeStyle('marginTop', `${value}px`)} />
              <Range label="下方间距" value={number('marginBottom', 0)} min={0} max={60} onChange={(value) => changeStyle('marginBottom', `${value}px`)} /></div>
            <Range label="内容间隔" value={number('gap', 0)} min={0} max={40} onChange={(value) => changeStyle('gap', `${value}px`)} />
          </section>
        </>)}
        {tab === 'global' && <>
          <section className="inspector-intro"><span className="selection-type">整体风格</span><h2>先找一个舒服的基调</h2><p>这些设置会作用于所有预览页面。个别元素仍然可以单独微调。</p></section>
          <section className="inspector-section"><h3>阅读体验</h3><Range label="整体文字比例" value={Math.round(design.globals.fontScale * 100)} min={70} max={160} unit="%" onChange={(value) => global('fontScale', value / 100)} />
            <Select label="整体字体" value={design.globals.fontFamily} options={FONTS} onChange={(value) => global('fontFamily', value)} /></section>
          <section className="inspector-section"><h3>界面颜色</h3><Color label="页面背景" value={design.globals.background} fallback="#f6f7f9" onChange={(value) => global('background', value)} />
            <Color label="卡片背景" value={design.globals.surface} onChange={(value) => global('surface', value)} />
            <Color label="主要文字" value={design.globals.text} fallback="#111827" onChange={(value) => global('text', value)} />
            <Color label="强调色" value={design.globals.accent} fallback="#1b6ef3" onChange={(value) => global('accent', value)} />
          </section>
          <section className="inspector-section"><h3>卡片手感</h3><Range label="统一圆角" value={design.globals.cardRadius ?? 26} min={0} max={48} onChange={(value) => global('cardRadius', value)} />
            <Range label="统一内边距" value={design.globals.cardPadding ?? 20} min={4} max={40} onChange={(value) => global('cardPadding', value)} />
            <button className="text-button" onClick={() => commit({ ...design, globals: { ...EMPTY_GLOBALS } })}><RotateCcw size={13} />恢复整体默认</button>
          </section>
        </>}
        {tab === 'changes' && <>
          <section className="inspector-intro"><span className="selection-type">你的调整</span><h2>{edits.length + changedGlobals ? `${edits.length} 个元素，${changedGlobals} 项整体设置` : '还没有修改'}</h2><p>调整会自动保存在此浏览器。满意后导出，之后还可以导入继续改。</p></section>
          {changedGlobals > 0 && <button className="change-card" onClick={() => setTab('global')}><SlidersHorizontal size={17} /><span>整体风格<small>{changedGlobals} 项设置</small></span><ChevronRight size={14} /></button>}
          {edits.map((item) => <div className="change-card" key={item.target.id}><button className="change-select" onClick={() => {
            if (item.target.page !== page) { navigate(item.target.page); setSelected(item.target); }
            else send('select', { id: item.target.id });
            setTab('element');
          }}><Type size={16} /><span>{item.target.label}<small>{PAGES.find((page) => page.id === item.target.page)?.label} · {Object.keys(item.styles).length} 项样式{item.text !== undefined ? ' · 文案' : ''}</small></span></button>
            <button className="mini-icon" aria-label={`移除${item.target.label}的修改`} onClick={() => resetElement(item.target.id)}><X size={14} /></button></div>)}
          {edits.length + changedGlobals > 0 && <div className="changes-actions"><button className="studio-button" onClick={() => {
            download('Relay-修改说明.md', designSummary(design), 'text/markdown;charset=utf-8'); notify('修改说明已导出');
          }}><FileJson size={15} />导出修改说明</button><button className="text-button danger" onClick={() => { commit(emptyDesign()); notify('已恢复原版，可以撤销'); }}><RotateCcw size={14} />恢复全部默认</button></div>}
        </>}
      </div>
      <div className="inspector-footer"><CircleHelp size={14} /><span>满意后导出 JSON，再交给我应用到 App。</span></div>
    </aside>
    {toast && <div className="studio-toast" role="status"><Check size={16} />{toast}</div>}
    {exportOpen && <div className="studio-modal-backdrop" onClick={() => setExportOpen(false)}><section className="studio-modal" role="dialog" aria-modal="true" aria-labelledby="export-title" onClick={(event) => event.stopPropagation()}>
      <button className="modal-close icon-button" aria-label="关闭导出窗口" onClick={() => setExportOpen(false)}><X size={19} /></button>
      <span className="export-symbol"><FolderOpen size={27} /></span><h2 id="export-title">把喜欢的样子带走</h2><p>方案会保存你的字体、文案和组件样式。<br />之后把 JSON 文件发给我，我就能按它修改 App。</p>
      <div className="export-detail"><strong>{design.name || '我的 Relay 方案'}</strong><span>{edits.length} 个元素调整 · {changedGlobals} 项整体设置</span></div>
      <button className="studio-button primary full" onClick={() => { downloadJson(); setExportOpen(false); }}><Download size={17} />下载方案 JSON</button>
      <button className="text-button" onClick={() => download('Relay-修改说明.md', designSummary(design), 'text/markdown;charset=utf-8')}>另存一份可阅读的修改说明</button>
    </section></div>}
  </div>;
}
