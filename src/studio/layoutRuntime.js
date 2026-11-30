/* Embedded as plain JavaScript in the exported, completely offline HTML file. */
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  let project = JSON.parse($('layout-data').textContent);
  const key = 'relay-layout/' + project.id;
  try {
    const saved = JSON.parse(localStorage.getItem(key) || 'null');
    if (saved?.kind === 'relay-layout' && saved.updatedAt > project.updatedAt) project = saved;
  } catch { /* Saving a copy works even when file:// storage is unavailable. */ }
  let pageId = project.pages.find(p => p.id === 'goals')?.id || project.pages[0].id;
  let doc, selected = null, overlay, preview = false, past = [], future = [], loading = false;
  let draggedId = '', toastTimer, drag = null, lastKey = '', lastEditAt = 0, imageTarget = null;
  const expanded = new Set();
  const frame = $('canvas');
  const current = () => project.pages.find(p => p.id === pageId);
  const nodes = () => [...doc.querySelectorAll('[data-layout-id]')].filter(el => !el.closest('[data-layout-overlay]'));
  const find = (id) => nodes().find(el => el.getAttribute('data-layout-id') === id);
  const nodeId = (el) => el?.getAttribute('data-layout-id');
  const root = () => doc.getElementById('root');
  function notify(text) { $('toast').textContent = text; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 3200); }
  function label(el) { return (el.getAttribute('data-layout-name') || el.getAttribute('aria-label') || el.getAttribute('placeholder') || el.textContent || el.tagName).trim().replace(/\s+/g, ' ').slice(0, 38) || el.tagName.toLowerCase(); }
  function uid() { return 'new-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8); }
  function assignIds(el, fresh = false) {
    for (const node of [el, ...el.querySelectorAll('*')]) {
      if (node === root()) continue;
      if (node.closest('svg') && node.tagName.toLowerCase() !== 'svg') continue;
      if (fresh || !node.hasAttribute('data-layout-id')) node.setAttribute('data-layout-id', uid());
    }
  }
  function cleanMarkup(html) {
    const holder = document.createElement('template'); holder.innerHTML = html;
    holder.content.querySelectorAll('script,iframe,object,embed,link,meta,base,[data-layout-overlay]').forEach(el => el.remove());
    holder.content.querySelectorAll('*').forEach(el => {
      for (const attr of [...el.attributes]) {
        if (/^on/i.test(attr.name) || ['srcdoc', 'action', 'formaction', 'contenteditable'].includes(attr.name)) el.removeAttribute(attr.name);
        if (['src', 'href', 'xlink:href', 'poster', 'srcset'].includes(attr.name) && !/^(data:image\/|#|$)/i.test(attr.value)) el.removeAttribute(attr.name);
      }
    });
    return holder.innerHTML;
  }
  function htmlPage(page) {
    const css = project.css.replace(/<\/style/gi, '<\\/style');
    const html = page.html.replace(/data-layout-asset="([^"]+)"/g, (attr, id) => attr + ' src="' + (project.assets?.[id] || '') + '"');
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data: blob:; font-src data:;"><style>' + css + '</style></head><body>' + cleanMarkup(html) + '</body></html>';
  }
  function capture() {
    if (!doc || loading) return;
    const clone = root().cloneNode(true);
    clone.querySelectorAll('[contenteditable]').forEach(el => el.removeAttribute('contenteditable'));
    project.assets ||= {};
    clone.querySelectorAll('img').forEach(image => {
      const source = image.getAttribute('src');
      if (!source?.startsWith('data:image/')) return;
      let id = Object.keys(project.assets).find(key => project.assets[key] === source);
      if (!id) { id = uid(); project.assets[id] = source; }
      image.setAttribute('data-layout-asset', id); image.removeAttribute('src');
    });
    current().html = clone.outerHTML;
  }
  function save() {
    project.updatedAt = Date.now();
    try { localStorage.setItem(key, JSON.stringify(project)); $('save-status').textContent = '草稿已保存 · 请保存 HTML 带走'; }
    catch { $('save-status').textContent = '请点“保存可编辑 HTML”保留修改'; }
    $('undo').disabled = !past.length; $('redo').disabled = !future.length;
  }
  function mutate(description, work, editKey = '') {
    if (loading) return;
    capture(); const before = JSON.stringify(project);
    work(); capture();
    if (JSON.stringify(project) !== before) {
      if (!editKey || lastKey !== editKey || Date.now() - lastEditAt > 750) past.push(before);
      lastKey = editKey; lastEditAt = Date.now(); past = past.slice(-45); future = [];
      project.changes.push(current().label + '：' + description); project.changes = project.changes.slice(-250);
      save(); renderTree(); inspect(); position();
    }
  }
  function restore(from, to) {
    if (!from.length || loading) return;
    capture(); to.push(JSON.stringify(project)); project = JSON.parse(from.pop());
    lastKey = ''; lastEditAt = 0;
    if (!project.pages.some(p => p.id === pageId)) pageId = project.pages[0].id;
    save(); loadPage();
  }
  function style(el, key, value) { el.style.setProperty(key.replace(/[A-Z]/g, c => '-' + c.toLowerCase()), value, 'important'); }
  function setStyles(el, values) { Object.entries(values).forEach(([k, v]) => style(el, k, v)); }
  function choose(el) {
    selected = el && el !== root() && nodeId(el) ? el : null;
    for (let p = selected?.parentElement; p; p = p.parentElement) if (nodeId(p)) expanded.add(nodeId(p));
    inspect(); renderTree(); position();
  }
  function pick(target) {
    return target?.closest?.('svg')?.closest('[data-layout-id]') || target?.closest?.('[data-layout-id]');
  }
  function directText(el) { return [...el.childNodes].filter(n => n.nodeType === 3); }
  function inspect() {
    $('inspector').hidden = !selected;
    $('selection-title').textContent = selected ? label(selected) : '选择一个元素';
    $('selection-path').textContent = selected ? selected.tagName.toLowerCase() + ' · ' + nodeId(selected) + '\n' + (selected.getAttribute('data-layout-source') || current().source) : '从画布或左侧元素树中选择';
    if (!selected) return;
    const s = frame.contentWindow.getComputedStyle(selected);
    const isInput = selected.matches('input,textarea');
    if (document.activeElement !== $('text')) $('text').value = isInput ? selected.getAttribute('placeholder') || '' : directText(selected).map(n => n.textContent).join('').trim();
    $('text').disabled = selected.tagName.toLowerCase() === 'svg' || selected.tagName === 'IMG';
    $('replace-image').hidden = selected.tagName !== 'IMG';
    $('text-hint').textContent = selected.children.length && !isInput ? '这里修改容器自身的文字。内部标题和按钮可分别点选；也可展开底部 HTML。' : '双击画布中的文字也能直接编辑。';
    document.querySelectorAll('[data-style]').forEach(input => {
      const value = selected.style[input.dataset.style] || s[input.dataset.style] || '';
      if (document.activeElement !== input) input.value = value;
    });
    $('layout').value = s.display === 'grid' ? 'grid' : s.display === 'flex' ? (s.flexDirection === 'row' ? 'row' : 'column') : 'original';
    $('html-code').value = selected.innerHTML;
  }
  function position() {
    if (!overlay) return;
    overlay.style.display = !preview && selected?.isConnected ? 'block' : 'none';
    if (!selected?.isConnected) return;
    const r = selected.getBoundingClientRect();
    Object.assign(overlay.style, { left: r.left + 'px', top: r.top + 'px', width: r.width + 'px', height: r.height + 'px' });
    overlay.querySelector('[data-move]').textContent = label(selected).slice(0, 20) + ' · 拖动';
  }
  function renderTree() {
    if (!doc) return;
    $('tree').replaceChildren(); const query = $('search').value.trim().toLowerCase();
    $('count').textContent = nodes().length;
    function children(el) { return [...el.children].filter(n => nodeId(n)); }
    function row(el, depth) {
      if (!nodeId(el)) { [...el.children].forEach(c => row(c, depth)); return; }
      if (query && !(label(el) + el.tagName).toLowerCase().includes(query)) { children(el).forEach(c => row(c, depth)); return; }
      const wrap = document.createElement('div'); wrap.className = 'tree-node';
      const r = document.createElement('div'); r.className = 'tree-row' + (el === selected ? ' selected' : '');
      r.style.paddingLeft = Math.min(depth, 12) * 10 + 'px';
      const kids = children(el); const open = depth < 2 || expanded.has(nodeId(el)) || query;
      const toggle = document.createElement('button'); toggle.className = 'tree-toggle'; toggle.textContent = kids.length ? (open ? '▾' : '▸') : '·';
      toggle.onclick = () => { if (open) expanded.delete(nodeId(el)); else expanded.add(nodeId(el)); renderTree(); };
      const button = document.createElement('button'); button.className = 'tree-label'; button.textContent = label(el); button.title = el.tagName.toLowerCase() + ' · ' + nodeId(el); button.onclick = () => { choose(el); el.scrollIntoView({ block: 'nearest' }); position(); };
      r.append(toggle, button); r.draggable = true;
      r.ondragstart = event => { draggedId = nodeId(el); event.dataTransfer.setData('text/plain', draggedId); event.dataTransfer.effectAllowed = 'move'; };
      r.ondragover = event => { event.preventDefault(); r.classList.add('drag-over'); };
      r.ondragleave = () => r.classList.remove('drag-over');
      r.ondrop = event => {
        event.preventDefault(); r.classList.remove('drag-over');
        const moving = find(draggedId); draggedId = '';
        if (!moving || moving === el || moving.contains(el) || /^(INPUT|IMG|TEXTAREA|SVG|PATH|BR|HR)$/.test(el.tagName)) return notify('请选择一个可以容纳该元素的容器');
        mutate('把“' + label(moving) + '”放入“' + label(el) + '”', () => el.appendChild(moving)); choose(moving);
      };
      wrap.appendChild(r); $('tree').appendChild(wrap);
      if (open) kids.forEach(c => row(c, depth + 1));
    }
    row(root(), 0);
  }
  function renderPages() {
    $('pages').replaceChildren();
    for (const p of project.pages) {
      const b = document.createElement('button'); b.className = 'page-button' + (p.id === pageId ? ' active' : '');
      b.textContent = p.label; const small = document.createElement('small'); small.textContent = p.id; b.appendChild(small);
      b.onclick = () => { if (loading) return; capture(); pageId = p.id; loadPage(); }; $('pages').appendChild(b);
    }
    $('page-title').textContent = current().label;
  }
  function finishEditing(el) {
    el.removeAttribute('contenteditable');
    // The undo snapshot is captured before contenteditable is enabled.
    capture(); const before = el.__beforeEdit; delete el.__beforeEdit;
    if (before && before !== JSON.stringify(project)) { past.push(before); past = past.slice(-45); future = []; project.changes.push(current().label + '：直接编辑文字'); save(); }
    inspect(); renderTree(); position();
  }
  function keydown(event) {
    if (event.target?.matches?.('input,textarea,select,[contenteditable="true"]')) return;
    if ((event.ctrlKey || event.metaKey) && ['z', 'y', 's', 'd'].includes(event.key.toLowerCase())) {
      event.preventDefault(); const k = event.key.toLowerCase();
      if (k === 's') saveHtml();
      else if (k === 'd') duplicate();
      else if (k === 'y' || event.shiftKey) restore(future, past);
      else restore(past, future);
    } else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); remove(); }
    else if (event.key === 'Escape') choose(null);
    else if (selected && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault(); const amount = event.shiftKey ? 10 : 1;
      mutate('微调位置', () => offset(selected, event.key === 'ArrowLeft' ? -amount : event.key === 'ArrowRight' ? amount : 0, event.key === 'ArrowUp' ? -amount : event.key === 'ArrowDown' ? amount : 0));
    }
  }
  function offset(el, x, y) {
    const s = frame.contentWindow.getComputedStyle(el);
    if (s.position === 'static') style(el, 'position', 'relative');
    if (s.position === 'absolute' || s.position === 'fixed') setStyles(el, { width: s.width, height: s.height, right: 'auto', bottom: 'auto' });
    style(el, 'left', ((parseFloat(s.left) || 0) + x) + 'px'); style(el, 'top', ((parseFloat(s.top) || 0) + y) + 'px');
  }
  function startDrag(event, resize) {
    if (!selected || preview) return;
    event.preventDefault(); event.stopImmediatePropagation(); capture();
    const s = frame.contentWindow.getComputedStyle(selected);
    drag = { el: selected, before: JSON.stringify(project), x: event.clientX, y: event.clientY, left: parseFloat(s.left) || 0, top: parseFloat(s.top) || 0,
      width: selected.getBoundingClientRect().width, height: selected.getBoundingClientRect().height, resize, moved: false };
    event.target.setPointerCapture?.(event.pointerId);
  }
  function moveDrag(event) {
    if (!drag) return;
    const x = event.clientX - drag.x, y = event.clientY - drag.y;
    if (Math.abs(x) + Math.abs(y) < 2 && !drag.moved) return;
    drag.moved = true;
    if (drag.resize) setStyles(drag.el, { width: Math.max(12, Math.round(drag.width + x)) + 'px', height: Math.max(12, Math.round(drag.height + y)) + 'px', minWidth: '0', maxWidth: 'none', flexShrink: '0', boxSizing: 'border-box' });
    else {
      const s = frame.contentWindow.getComputedStyle(drag.el);
      if (s.position === 'static') style(drag.el, 'position', 'relative');
      if (s.position === 'absolute' || s.position === 'fixed') setStyles(drag.el, { width: drag.width + 'px', height: drag.height + 'px', right: 'auto', bottom: 'auto' });
      setStyles(drag.el, { left: Math.round(drag.left + x) + 'px', top: Math.round(drag.top + y) + 'px' });
    }
    position();
  }
  function endDrag() {
    if (!drag) return;
    if (drag.moved) { capture(); past.push(drag.before); past = past.slice(-45); future = []; project.changes.push(current().label + '：' + (drag.resize ? '调整大小 ' : '移动 ') + label(drag.el)); save(); inspect(); }
    drag = null;
  }
  function loadPage() {
    loading = true; selected = null; renderPages(); inspect();
    frame.onload = () => {
      doc = frame.contentDocument; loading = false;
      root().removeAttribute('data-layout-id'); assignIds(root());
      const editorStyle = doc.createElement('style');
      editorStyle.textContent = '[contenteditable="true"]{outline:2px solid #2467ce!important;cursor:text!important}[data-layout-overlay]{position:fixed;z-index:2147483647;border:2px solid #2467ce;pointer-events:none;box-sizing:border-box}[data-layout-overlay] button{position:absolute!important;font:11px "Microsoft YaHei",sans-serif!important;padding:3px 7px!important;line-height:18px!important;white-space:nowrap!important;border:0!important;border-radius:4px!important;background:#2467ce!important;color:white!important;pointer-events:auto!important;cursor:move!important;left:-2px;top:-27px;max-width:230px;overflow:hidden;text-overflow:ellipsis}[data-layout-overlay] i{position:absolute;right:-6px;bottom:-6px;width:12px;height:12px;background:white;border:2px solid #2467ce;pointer-events:auto;cursor:nwse-resize}';
      doc.head.appendChild(editorStyle);
      overlay = doc.createElement('div'); overlay.setAttribute('data-layout-overlay', 'true');
      const handle = doc.createElement('button'); handle.setAttribute('data-move', 'true'); handle.onpointerdown = e => startDrag(e, false);
      const resize = doc.createElement('i'); resize.setAttribute('aria-label', '调整大小'); resize.onpointerdown = e => startDrag(e, true);
      overlay.append(handle, resize); doc.body.appendChild(overlay);
      doc.addEventListener('click', event => {
        if (event.target.closest('[data-layout-overlay]')) return;
        if (event.target.closest('[contenteditable="true"]')) return;
        event.preventDefault(); event.stopImmediatePropagation(); if (!preview) choose(pick(event.target));
      }, true);
      doc.addEventListener('submit', e => e.preventDefault(), true);
      doc.addEventListener('dblclick', event => {
        if (preview) return; const el = pick(event.target);
        if (!el || el.querySelector('[data-layout-id]') || /^(INPUT|TEXTAREA|IMG|SVG)$/.test(el.tagName)) return;
        event.preventDefault(); choose(el); capture(); el.__beforeEdit = JSON.stringify(project); el.setAttribute('contenteditable', 'true'); el.focus();
        el.addEventListener('blur', () => finishEditing(el), { once: true });
      });
      doc.addEventListener('keydown', keydown);
      doc.addEventListener('pointermove', moveDrag); doc.addEventListener('pointerup', endDrag); doc.addEventListener('pointercancel', endDrag);
      doc.addEventListener('scroll', position, true); frame.contentWindow.addEventListener('resize', position);
      renderTree(); position();
    };
    frame.srcdoc = htmlPage(current());
  }
  function insertParent() {
    if (!selected) return root().querySelector('main > div')?.firstElementChild || root();
    return /^(DIV|SECTION|ARTICLE|MAIN|NAV|HEADER|FOOTER|UL|LI|ASIDE)$/.test(selected.tagName) ? selected : selected.parentElement;
  }
  function add(kind, image) {
    if (loading) return;
    let added;
    mutate('添加' + ({ text: '文字', card: '容器', button: '按钮', image: '图片' })[kind], () => {
      added = doc.createElement(({ text: 'p', card: 'section', button: 'button', image: 'img' })[kind]);
      added.setAttribute('data-layout-source', current().source);
      if (kind === 'image') { added.src = image; added.alt = '新图片'; setStyles(added, { width: '160px', height: '120px', objectFit: 'cover' }); }
      else added.textContent = ({ text: '双击修改这段文字', card: '', button: '新按钮' })[kind];
      if (kind === 'card') setStyles(added, { display: 'flex', flexDirection: 'column', gap: '12px', minHeight: '80px', padding: '16px', backgroundColor: '#ffffff', border: '1px solid #dce3ed', borderRadius: '15px' });
      if (kind === 'text') setStyles(added, { fontSize: '18px', color: '#25344a', margin: '8px 0' });
      if (kind === 'button') setStyles(added, { backgroundColor: '#2467ce', color: 'white', padding: '10px 16px', borderRadius: '15px', fontSize: '16px' });
      assignIds(added); insertParent().appendChild(added);
    }); choose(added); added.scrollIntoView({ block: 'nearest' }); position();
  }
  function duplicate() {
    if (!selected || loading) return; let copy;
    mutate('复制“' + label(selected) + '”', () => { copy = selected.cloneNode(true); assignIds(copy, true); copy.querySelectorAll('[id]').forEach(el => el.removeAttribute('id')); copy.removeAttribute('id'); selected.after(copy); }); choose(copy);
  }
  function remove() {
    if (!selected || loading) return; const el = selected;
    mutate('删除“' + label(el) + '”', () => { selected = null; el.remove(); });
  }
  function download(name, content, mime) {
    const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([content], { type: mime })); a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }
  function safeJson(data) { return JSON.stringify(data).replace(/</g, '\\u003c'); }
  function saveHtml() {
    capture(); save();
    const clone = document.documentElement.cloneNode(true);
    clone.querySelector('#layout-data').textContent = safeJson(project);
    clone.querySelectorAll('script').forEach(script => {
      if (!['layout-data', 'layout-runtime'].includes(script.id)) script.remove();
    });
    clone.querySelector('#canvas').removeAttribute('srcdoc');
    clone.querySelector('#toast').className = ''; clone.querySelector('#toast').textContent = '';
    download('Relay布局编辑器-已修改.html', '<!doctype html>' + clone.outerHTML, 'text/html;charset=utf-8');
    notify('已保存，双击新 HTML 可继续编辑，也可把它发给我');
  }
  $('undo').onclick = () => restore(past, future); $('redo').onclick = () => restore(future, past);
  $('save-html').onclick = saveHtml;
  $('export-json').onclick = () => { capture(); download('Relay布局方案.json', JSON.stringify(project, null, 2), 'application/json'); notify('已导出六个页面的完整结构和修改记录'); };
  $('export-page').onclick = () => { capture(); download(current().label + '-页面.html', htmlPage(current()), 'text/html;charset=utf-8'); };
  $('import').onclick = () => $('project-file').click();
  $('project-file').onchange = async (event) => {
    const file = event.target.files[0]; if (!file) return;
    try {
      if (file.size > 15 * 1024 * 1024) throw new Error('方案文件不能超过 15 MB');
      const imported = JSON.parse(await file.text());
      if (imported.kind !== 'relay-layout' || imported.version !== 1 || !Array.isArray(imported.pages) || !imported.pages.length || imported.pages.length > 12 || typeof imported.css !== 'string' || imported.pages.some(p => typeof p.html !== 'string' || typeof p.id !== 'string' || typeof p.label !== 'string')) throw new Error('请选择布局编辑器导出的方案 JSON');
      capture(); past.push(JSON.stringify(project)); past = past.slice(-45); future = [];
      project = { ...imported, id: project.id, changes: Array.isArray(imported.changes) ? imported.changes : [] };
      if (!project.pages.some(p => p.id === pageId)) pageId = project.pages[0].id;
      save(); loadPage(); notify('已导入布局');
    } catch (error) { notify(error.message || '导入失败'); } finally { event.target.value = ''; }
  };
  document.querySelectorAll('[data-add]').forEach(b => b.onclick = () => add(b.dataset.add));
  const replaceImage = $('replace-image') || document.createElement('button'); replaceImage.id = 'replace-image'; replaceImage.textContent = '替换这张图片'; replaceImage.hidden = true;
  if (!replaceImage.isConnected) $('text-hint').after(replaceImage);
  replaceImage.onclick = () => { imageTarget = selected; $('image-file').click(); };
  $('add-image').onclick = () => { imageTarget = null; $('image-file').click(); };
  $('image-file').onchange = async (event) => {
    const file = event.target.files[0]; if (!file) return;
    if (file.size > 3 * 1024 * 1024) return notify('请选择 3 MB 以内的图片');
    const target = imageTarget; imageTarget = null;
    const reader = new FileReader(); reader.onload = () => {
      if (target?.isConnected) { mutate('替换图片', () => target.src = reader.result); choose(target); }
      else add('image', reader.result);
    }; reader.readAsDataURL(file); event.target.value = '';
  };
  $('search').oninput = renderTree;
  $('parent').onclick = () => { const p = selected?.parentElement; if (p && p !== root()) choose(p); };
  $('duplicate').onclick = duplicate; $('delete').onclick = remove;
  $('up').onclick = () => { if (selected?.previousElementSibling) mutate('向前调整排列顺序', () => selected.previousElementSibling.before(selected)); };
  $('down').onclick = () => { if (selected?.nextElementSibling) mutate('向后调整排列顺序', () => selected.nextElementSibling.after(selected)); };
  $('text').oninput = (event) => {
    if (!selected) return; const value = event.target.value;
    mutate('修改“' + label(selected) + '”的文字', () => {
      if (selected.matches('input,textarea')) selected.setAttribute('placeholder', value);
      else {
        const texts = directText(selected); texts.forEach((node, i) => { node.textContent = i ? '' : value; });
        if (!texts.length) selected.prepend(doc.createTextNode(value));
      }
    }, nodeId(selected) + '/text');
  };
  document.querySelectorAll('[data-style]').forEach(input => input[input.tagName === 'SELECT' ? 'onchange' : 'oninput'] = () => {
    if (!selected) return; const property = input.dataset.style; const value = input.value.trim();
    const cssKey = property.replace(/[A-Z]/g, c => '-' + c.toLowerCase());
    if (value && !CSS.supports(cssKey, value)) return;
    mutate('修改 ' + property, () => {
      if (['left', 'top'].includes(property) && frame.contentWindow.getComputedStyle(selected).position === 'static') style(selected, 'position', 'relative');
      if (value) style(selected, property, value); else selected.style.removeProperty(cssKey);
      if (property === 'width') setStyles(selected, { minWidth: '0', maxWidth: 'none', flexShrink: '0' });
    }, nodeId(selected) + '/' + property);
  });
  $('reset-position').onclick = () => { if (selected) mutate('恢复随布局排列', () => setStyles(selected, { position: 'static', left: 'auto', top: 'auto', right: 'auto', bottom: 'auto', transform: 'none' })); };
  function layout() {
    if (!selected) return; const mode = $('layout').value;
    mutate('调整容器排布为 ' + mode, () => {
      if (mode === 'original') ['display', 'flex-direction', 'grid-template-columns'].forEach(k => selected.style.removeProperty(k));
      else if (mode === 'grid') setStyles(selected, { display: 'grid', gridTemplateColumns: 'repeat(' + Math.max(1, Math.min(8, Number($('columns').value) || 2)) + ',minmax(0,1fr))' });
      else if (mode === 'block') style(selected, 'display', 'block');
      else setStyles(selected, { display: 'flex', flexDirection: mode });
    });
  }
  $('layout').onchange = layout; $('columns').onchange = () => { $('layout').value = 'grid'; layout(); };
  $('apply-html').onclick = () => {
    if (!selected) return; mutate('编辑内部 HTML 结构', () => { selected.innerHTML = cleanMarkup($('html-code').value); assignIds(selected); });
  };
  function sizeCanvas() {
    const width = Math.max(280, Math.min(1600, Number($('canvas-width').value) || 390)); const zoom = Number($('zoom').value);
    frame.style.width = width + 'px'; frame.style.transform = 'scale(' + zoom + ')';
    $('frame-wrap').style.width = width * zoom + 'px'; $('frame-wrap').style.height = 844 * zoom + 'px'; position();
  }
  $('canvas-width').onchange = sizeCanvas; $('zoom').onchange = sizeCanvas;
  $('preview').onclick = () => { preview = !preview; $('preview').textContent = preview ? '返回编辑' : '预览模式'; $('preview').classList.toggle('primary', preview); position(); };
  document.addEventListener('keydown', keydown);
  window.addEventListener('resize', position);
  sizeCanvas(); save(); loadPage();
})();
