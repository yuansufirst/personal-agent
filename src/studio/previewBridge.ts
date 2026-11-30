import { KIND_LABELS, PAGES, STYLE_KEYS, cssName, type ElementInfo, type PreviewState } from './model';

const CANDIDATES = 'div,h1,h2,h3,h4,p,span,strong,em,small,li,label,button,input,textarea,select,a,section,article,nav,.muse-card,.muse-pill,.mac-card,.chat-composer-glass';
const VARIABLES = ['--relay-bg', '--relay-sidebar', '--relay-tile', '--relay-tile-hover', '--relay-text', '--accent-primary'];

export class PreviewBridge {
  private state: PreviewState | null = null;
  private registry = new Map<string, { element: HTMLElement; info: ElementInfo }>();
  private style = document.createElement('style');
  private selection = document.createElement('div');
  private hover = document.createElement('div');
  private pending = false;
  private selected: HTMLElement | null = null;
  private hovered: HTMLElement | null = null;
  private textNodes = new WeakMap<HTMLElement, Text>();
  private navigationPending = false;
  private imageCache = new Map<string, Promise<string>>();
  constructor(private root: HTMLElement, private navigate: (state: PreviewState) => void) {
    this.style.dataset.studioOverlay = 'true';
    document.head.appendChild(this.style);
    for (const [overlay, color, dashed] of [[this.selection, '#2563eb', false], [this.hover, '#60a5fa', true]] as const) {
      overlay.dataset.studioOverlay = 'true';
      Object.assign(overlay.style, { position: 'fixed', pointerEvents: 'none', zIndex: '2147483647', display: 'none',
        border: `2px ${dashed ? 'dashed' : 'solid'} ${color}`, borderRadius: '4px', boxSizing: 'border-box' });
      document.body.appendChild(overlay);
    }
    new MutationObserver(() => this.schedule()).observe(document.body, { childList: true, subtree: true, characterData: true });
    document.addEventListener('click', this.click, true);
    document.addEventListener('pointerdown', this.block, true);
    document.addEventListener('submit', this.block, true);
    document.addEventListener('mousemove', (event) => {
      if (!this.editing) return;
      this.hovered = this.pick(event.target);
      this.position();
    });
    document.addEventListener('mouseleave', () => { this.hovered = null; this.position(); });
    document.addEventListener('scroll', () => this.position(), true);
    window.addEventListener('resize', () => this.position());
    window.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') this.select(null);
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault(); this.send('shortcut', { key: event.key, shift: event.shiftKey });
      }
    });
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent || event.origin !== location.origin) return;
      if (event.data?.type === 'relay-studio:state') this.setState(event.data.state);
      if (event.data?.type === 'relay-studio:select') this.select(this.registry.get(event.data.id)?.element || null);
      if (event.data?.type === 'relay-studio:parent') {
        const parent = this.selected?.parentElement;
        if (parent && parent !== document.body && parent !== this.root) this.select(parent);
      }
      if (event.data?.type === 'relay-studio:snapshot') this.snapshot(event.data.page);
    });
    this.send('ready', {});
  }
  private async snapshot(page: string) {
    if (!this.state || this.state.page !== page) return;
    const panels = [...this.root.querySelectorAll('main > div[aria-hidden]')];
    const pageIds = ['chat', 'research', 'health', 'goals', 'space', 'lab'];
    if (panels.length !== 6 || pageIds[panels.findIndex((panel) => panel.getAttribute('aria-hidden') === 'false')] !== page) return;
    const clone = this.root.cloneNode(true) as HTMLElement;
    clone.querySelectorAll('main > div[aria-hidden="true"],script,[data-studio-overlay]').forEach((node) => node.remove());
    let id = 0;
    clone.querySelectorAll('*').forEach((element) => {
      if (element.closest('svg') && element.tagName.toLowerCase() !== 'svg') return;
      element.setAttribute('data-layout-id', `${page}-${++id}`);
      element.setAttribute('data-layout-source', element.closest('nav') ? 'src/App.tsx' : PAGES.find((p) => p.id === page)!.source);
    });
    await Promise.all([...clone.querySelectorAll('img')].map(async (image) => {
      const source = new URL(image.getAttribute('src') || '', location.href);
      if (source.protocol === 'data:') return;
      if (source.origin !== location.origin) { image.removeAttribute('src'); return; }
      try {
        if (!this.imageCache.has(source.href)) this.imageCache.set(source.href, (async () => {
          const response = await fetch(source.href);
          if (!response.ok) throw new Error('Image unavailable');
          const blob = await response.blob();
          return await new Promise<string>((resolve, reject) => {
            const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = reject; reader.readAsDataURL(blob);
          });
        })());
        image.src = await this.imageCache.get(source.href)!;
      } catch { image.removeAttribute('src'); }
    }));
    let css = [...document.styleSheets].map((sheet) => {
      try { return [...sheet.cssRules].map((rule) => rule.cssText).join('\n'); } catch { return ''; }
    }).join('\n');
    css += '\n*,*::before,*::after{animation:none!important;transition:none!important}';
    this.send('snapshot', { page, html: clone.outerHTML, css });
  }
  private get editing() { return Boolean(this.state && !this.state.interactive && !this.state.compare); }
  private send(type: string, payload: object) { window.parent.postMessage({ type: `relay-studio:${type}`, ...payload }, location.origin); }
  private visible(element: HTMLElement): boolean {
    return !element.closest('[aria-hidden="true"]') && element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  }
  private textInfo(element: HTMLElement): { text: string | null; kind: ElementInfo['textKind'] } {
    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) return { text: element.placeholder, kind: 'placeholder' };
    const nodes = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
    if (nodes.length === 1) this.textNodes.set(element, nodes[0] as Text);
    return nodes.length === 1 ? { text: nodes[0].textContent!, kind: 'text' } : { text: null, kind: null };
  }
  private setText(element: HTMLElement, text: string, kind: ElementInfo['textKind']) {
    if (kind === 'placeholder' && (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement)) {
      if (element.placeholder !== text) element.placeholder = text;
    } else if (kind === 'text') {
      const cached = this.textNodes.get(element);
      const node = cached?.parentElement === element ? cached
        : [...element.childNodes].find((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.trim());
      if (node && node.textContent !== text) node.textContent = text;
    }
  }
  private ensure(element: HTMLElement): ElementInfo {
    if (!this.state) throw new Error('Preview not initialized');
    const segments: number[] = [];
    for (let node: Element | null = element; node && node !== document.body; node = node.parentElement) {
      if (!node.parentElement) break;
      segments.unshift([...node.parentElement.children].indexOf(node));
    }
    const path = segments.join('.');
    const id = `${this.state.page}/${path}`;
    const existing = this.registry.get(id);
    element.dataset.studioId = id;
    if (existing?.element === element) return existing.info;
    const computed = getComputedStyle(element);
    const text = this.textInfo(element);
    const kind = element.matches('button,a') ? 'button' : element.matches('input,textarea,select') ? 'input'
      : element.matches('section,.muse-card,.mac-card,.chat-bubble-user,.chat-bubble-assistant') ? 'card' : text.kind ? 'text' : 'layout';
    const saved = this.state.design.edits[id]?.target;
    const info: ElementInfo = {
      id, path, page: this.state.page,
      source: element.closest('nav[aria-label="主导航"]') ? 'src/App.tsx' : PAGES.find((page) => page.id === this.state!.page)!.source,
      tag: element.tagName.toLowerCase(), kind,
      label: (text.text?.trim() || element.getAttribute('aria-label') || element.innerText?.trim() || KIND_LABELS[kind]).replace(/\s+/g, ' ').slice(0, 42),
      originalText: saved?.originalText ?? text.text, textKind: text.kind,
      className: typeof element.className === 'string' ? element.className : '',
      baseline: existing?.info.baseline || Object.fromEntries(STYLE_KEYS.map((key) => [key, computed[key as any] || ''])),
    };
    this.registry.set(id, { element, info });
    return info;
  }
  private pick(target: EventTarget | null): HTMLElement | null {
    if (!(target instanceof Element)) return null;
    const element = target.closest(CANDIDATES);
    return element instanceof HTMLElement && !element.closest('[data-studio-overlay]') && this.visible(element) ? element : null;
  }
  private block = (event: Event) => { if (this.state && !this.state.interactive) { event.preventDefault(); event.stopPropagation(); } };
  private click = (event: MouseEvent) => {
    if (this.state?.compare) { event.preventDefault(); event.stopImmediatePropagation(); return; }
    if (this.state?.interactive) {
      const target = event.target instanceof Element ? event.target.closest('button,a') : null;
      const label = `${target?.getAttribute('aria-label') || ''} ${target?.textContent || ''}`;
      if (target && (/语音|录音|剪贴板|通知|定位|短信|闹钟|日历|文件夹|目录|读取|授权|协议|就寝提醒|麦克风/.test(label) || target.tagName === 'A')) {
        event.preventDefault(); event.stopImmediatePropagation();
        this.send('notice', { text: '这里仅预览界面，设备与外部连接功能请在正式 App 中使用' });
      }
      return;
    }
    if (!this.editing) return;
    event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation();
    let element = this.pick(event.target);
    if (event.altKey && element?.parentElement && element.parentElement !== document.body) element = element.parentElement;
    this.select(element);
  };
  private select(element: HTMLElement | null) {
    this.selected = element;
    const info = element ? this.ensure(element) : null;
    this.send('selected', { element: info });
    this.position();
  }
  private setState(next: PreviewState) {
    const pageChanged = !this.state || this.state.page !== next.page;
    this.state = next;
    if (pageChanged) {
      this.navigationPending = true;
      this.registry.clear(); this.selected = null; this.hovered = null; this.style.textContent = '';
      this.navigate(next);
    }
    document.documentElement.classList.toggle('dark', next.dark);
    if (next.selectedId) this.selected = this.registry.get(next.selectedId)?.element || null;
    else this.selected = null;
    this.schedule();
  }
  private schedule() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => { this.pending = false; this.scanAndApply(); });
  }
  private scanAndApply() {
    if (!this.state) return;
    const panels = [...this.root.querySelectorAll('main > div[aria-hidden]')];
    if (panels.length === 6) {
      const pages = ['chat', 'research', 'health', 'goals', 'space', 'lab'] as const;
      const actualPage = pages[panels.findIndex((panel) => panel.getAttribute('aria-hidden') === 'false')];
      if (actualPage === this.state.page) this.navigationPending = false;
      else if (actualPage && this.state.interactive && !this.navigationPending) {
        this.send('navigate', { page: actualPage }); return;
      }
    }
    // Clear generated styles before measuring any newly mounted elements.
    this.style.textContent = '';
    VARIABLES.forEach((name) => document.documentElement.style.removeProperty(name));
    const elements = [...document.body.querySelectorAll<HTMLElement>(CANDIDATES)]
      .filter((element) => !element.closest('svg,[data-studio-overlay]') && this.visible(element));
    for (const element of elements) this.ensure(element);
    for (const [id, item] of this.registry) if (!document.body.contains(item.element)) this.registry.delete(id);
    const { design, compare } = this.state;
    const globals = compare ? null : design.globals;
    if (globals) {
      const vars: Record<string, string> = { '--relay-bg': globals.background, '--relay-sidebar': globals.surface,
        '--relay-tile': globals.surface, '--relay-tile-hover': globals.surface, '--relay-text': globals.text, '--accent-primary': globals.accent };
      Object.entries(vars).forEach(([key, value]) => { if (value) document.documentElement.style.setProperty(key, value, 'important'); });
    }
    const rules: string[] = [];
    for (const [id, { element, info }] of this.registry) {
      const edit = compare ? undefined : design.edits[id];
      if (info.originalText !== null) this.setText(element, edit?.text ?? info.originalText, info.textKind);
      const styles: Record<string, string> = {};
      if (globals) {
        if (globals.fontScale !== 1 && info.baseline.fontSize) styles['font-size'] = `${parseFloat(info.baseline.fontSize) * globals.fontScale}px`;
        if (globals.fontFamily && (info.textKind || info.kind === 'button')) styles['font-family'] = globals.fontFamily;
        if (info.kind === 'card') {
          if (globals.cardRadius !== null) styles['border-radius'] = `${globals.cardRadius}px`;
          if (globals.cardPadding !== null) styles.padding = `${globals.cardPadding}px`;
        }
      }
      for (const [key, value] of Object.entries(edit?.styles || {})) styles[cssName(key)] = value;
      if (Object.keys(styles).length) rules.push(`[data-studio-id="${id}"]{${Object.entries(styles).map(([key, value]) => `${key}:${value}!important`).join(';')}}`);
    }
    const css = rules.join('\n');
    this.style.textContent = css;
    this.selected = this.state.selectedId ? this.registry.get(this.state.selectedId)?.element || null : null;
    this.position();
    this.send('layers', { elements: [...this.registry.values()].filter(({ element }) => this.visible(element)).map(({ info }) => info) });
  }
  private position() {
    for (const [element, overlay] of [[this.selected, this.selection], [this.hovered, this.hover]] as const) {
      if (!element || !this.editing || !this.visible(element)) { overlay.style.display = 'none'; continue; }
      const rect = element.getBoundingClientRect();
      Object.assign(overlay.style, { display: 'block', left: `${rect.left}px`, top: `${rect.top}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    }
  }
}
