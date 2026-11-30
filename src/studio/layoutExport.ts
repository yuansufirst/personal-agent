import runtime from './layoutRuntime.js?raw';
import editorCss from './layoutEditor.css?raw';
import type { StudioDesign } from './model';
import { PAGES } from './model';

export interface LayoutPage { id: string; label: string; source: string; html: string }
export interface LayoutProject {
  version: 1; kind: 'relay-layout'; id: string; name: string; updatedAt: number;
  css: string; pages: LayoutPage[]; changes: string[]; assets?: Record<string, string>;
}
export function scriptJson(value: unknown) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
export function layoutHtml(project: LayoutProject): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Relay 布局编辑器</title><style>${editorCss}</style></head><body>
<header><div class="brand">R<span>Relay <b>布局编辑器</b></span></div><span id="save-status">本地 HTML · 可离线编辑</span><div class="top-actions"><button id="undo">撤销</button><button id="redo">重做</button><button id="import">导入方案</button><button id="export-json">导出方案</button><button id="save-html" class="primary">保存可编辑 HTML</button></div></header>
<div class="workspace"><aside class="left"><div class="eyebrow">页面 / PAGES</div><div id="pages"></div><div class="section-title">添加元素</div><div class="add-grid"><button data-add="text">＋ 文字</button><button data-add="card">＋ 容器</button><button data-add="button">＋ 按钮</button><button id="add-image">＋ 图片</button></div><div class="section-title">元素树 <span id="count"></span></div><input id="search" placeholder="搜索文字或标签" aria-label="搜索元素"><div id="tree"></div><div class="left-foot">拖动树中的元素可放入其他容器</div></aside>
<main><div class="canvas-bar"><strong id="page-title"></strong><label>宽 <input id="canvas-width" type="number" min="280" max="1600" value="390"> px</label><label>缩放 <select id="zoom"><option value="0.65">65%</option><option value="0.8" selected>80%</option><option value="1">100%</option><option value="1.2">120%</option></select></label><button id="preview">预览模式</button><button id="export-page">导出当前页面 HTML</button></div><div id="stage"><div id="frame-wrap"><iframe id="canvas" title="可编辑的 App 页面" sandbox="allow-same-origin"></iframe></div></div><div class="canvas-foot">点击选择 · 双击文字编辑 · 拖动蓝色标签移动 · 拉右下角改变大小 · Delete 删除 · Ctrl+Z 撤销</div></main>
<aside class="right"><div class="eyebrow">元素 / INSPECTOR</div><h2 id="selection-title">选择一个元素</h2><p id="selection-path">从画布或左侧元素树中选择</p><div id="inspector" hidden><div class="actions"><button id="parent">选外层</button><button id="duplicate">复制</button><button id="delete" class="danger">删除</button><button id="up">上移一层</button><button id="down">下移一层</button></div><section><h3>内容</h3><label>文字 / 输入提示<textarea id="text" rows="3"></textarea></label><p id="text-hint"></p></section><section><h3>位置与尺寸</h3><div class="fields"><label>宽度<input data-style="width" placeholder="auto / 100% / 180px"></label><label>高度<input data-style="height" placeholder="auto / 80px"></label><label>水平偏移<input data-style="left" placeholder="0px"></label><label>垂直偏移<input data-style="top" placeholder="0px"></label></div><button id="reset-position">恢复随布局排列</button></section><section><h3>容器排布</h3><div class="fields"><label>排列方式<select id="layout"><option value="original">保持原样</option><option value="column">纵向排列</option><option value="row">横向排列</option><option value="grid">网格排列</option><option value="block">普通文档流</option></select></label><label>间距<input data-style="gap" placeholder="12px"></label><label>网格列数<input id="columns" type="number" min="1" max="8" value="2"></label><label>换行<select data-style="flexWrap"><option value="nowrap">不换行</option><option value="wrap">换行</option></select></label><label>横轴对齐<select data-style="justifyContent"><option value="flex-start">起点</option><option value="center">居中</option><option value="space-between">两端</option><option value="flex-end">末尾</option></select></label><label>交叉轴对齐<select data-style="alignItems"><option value="stretch">拉伸</option><option value="flex-start">起点</option><option value="center">居中</option><option value="flex-end">末尾</option></select></label></div></section><section><h3>文字与外观</h3><div class="fields"><label>字号<input data-style="fontSize" placeholder="18px"></label><label>字重<select data-style="fontWeight"><option value="400">常规</option><option value="500">中等</option><option value="600">半粗</option><option value="700">粗体</option></select></label><label>文字颜色<input data-style="color" placeholder="#111827"></label><label>背景颜色<input data-style="backgroundColor" placeholder="#ffffff"></label><label>圆角<input data-style="borderRadius" placeholder="15px"></label><label>内边距<input data-style="padding" placeholder="16px"></label><label>外边距<input data-style="margin" placeholder="0px"></label><label>文字对齐<select data-style="textAlign"><option value="left">左对齐</option><option value="center">居中</option><option value="right">右对齐</option></select></label></div></section><details><summary>编辑内部 HTML</summary><p>可直接修改所选元素的子结构。应用后可撤销。</p><textarea id="html-code" rows="8" spellcheck="false"></textarea><button id="apply-html">应用 HTML</button></details></div><div class="inspector-foot">字号基准 120% · 默认圆角 15px<br>保存 HTML 后发给我，即可据此修改 App</div></aside></div>
<input id="image-file" type="file" accept="image/*" hidden><input id="project-file" type="file" accept=".json" hidden><div id="toast" role="status"></div><script id="layout-data" type="application/json">${scriptJson(project)}</script><script id="layout-runtime">${runtime.replace(/<\/script/gi, '<\\/script')}</script></body></html>`;
}

/** Capture six independent real-component previews without changing the visible Studio draft. */
export async function captureLayout(design: StudioDesign): Promise<LayoutProject> {
  const frame = document.createElement('iframe');
  frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:390px;height:844px;border:0;opacity:0;pointer-events:none';
  frame.title = '准备布局编辑器';
  document.body.appendChild(frame);
  let cleanup = () => {};
  try {
    const result = await new Promise<LayoutProject>((resolve, reject) => {
      const pages: LayoutPage[] = []; let css = ''; let index = 0; let requested = '';
      let snapshotTimer: ReturnType<typeof setTimeout>;
      const timer = setTimeout(() => reject(new Error('生成页面超时，请重试')), 90000);
      const next = () => frame.contentWindow?.postMessage({ type: 'relay-studio:state', state: {
        design, page: PAGES[index].id, dark: false, interactive: false, compare: false, selectedId: null,
      } }, location.origin);
      const receive = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow || event.origin !== location.origin) return;
        if (event.data?.type === 'relay-studio:ready') next();
        if (event.data?.type === 'relay-studio:layers' && event.data.elements?.some((item: any) => item.page === PAGES[index]?.id)) {
          const page = PAGES[index].id;
          if (requested !== page) {
            requested = page;
            snapshotTimer = setTimeout(() => frame.contentWindow?.postMessage({ type: 'relay-studio:snapshot', page }, location.origin), 650);
          }
        }
        if (event.data?.type === 'relay-studio:snapshot' && event.data.page === PAGES[index]?.id) {
          css = event.data.css;
          pages.push({ ...PAGES[index], html: event.data.html });
          if (++index === PAGES.length) {
            const assets: Record<string, string> = {};
            const ids = new Map<string, string>();
            for (const page of pages) page.html = page.html.replace(/src="(data:image\/[^\"]+)"/g, (_, source: string) => {
              let id = ids.get(source);
              if (!id) { id = `asset-${ids.size + 1}`; ids.set(source, id); assets[id] = source; }
              return `data-layout-asset="${id}"`;
            });
            resolve({ version: 1, kind: 'relay-layout', id: crypto.randomUUID(),
              name: '我的 Relay 布局', updatedAt: Date.now(), css, pages, changes: [], assets });
          }
          else next();
        }
      };
      cleanup = () => { clearTimeout(timer); clearTimeout(snapshotTimer); window.removeEventListener('message', receive); };
      window.addEventListener('message', receive);
      frame.src = '/ui-preview.html';
    });
    return result;
  } finally { cleanup(); frame.remove(); }
}
