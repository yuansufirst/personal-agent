import React, { useState } from 'react';
import {
  Activity,
  Bell,
  Check,
  Clock,
  Cpu,
  FileText,
  Maximize2,
  Server,
  Wallet,
} from 'lucide-react';
import type { A2UICardSurface, A2UIComponentNode } from '../types/relay';
import {
  resolveBoundNumber,
  resolveBoundString,
  resolveBoundValue,
  sanitizeA2UIImageUrl,
} from '../services/a2uiProtocol';
import { extractCloudFilePath, resolveCloudFileUrl } from '../services/fileTransfer';
import { CenteredDialog } from './CenteredDialog';
import { CloudImage } from './CloudMedia';

const MAX_RENDER_DEPTH = 8;

const CHART_PALETTE = ['#1B6EF3', '#059669', '#D97706', '#7C3AED', '#0284C7', '#64748B'];

interface A2UIReadingCardProps {
  surface: A2UICardSurface;
  serverUrl?: string;
  sessionId?: string;
  onOpenLightbox?: (img: { src: string; name: string }) => void;
  onShowToast?: (msg: string) => void;
  /** When rendered inside a modal already, hide the expand trigger. */
  inDialog?: boolean;
}

interface NodeRenderContext {
  surface: A2UICardSurface;
  serverUrl?: string;
  sessionId?: string;
  onOpenLightbox?: (img: { src: string; name: string }) => void;
  onShowToast?: (msg: string) => void;
}

function getChildIds(props: Record<string, unknown>): string[] {
  const children = props.children;
  if (Array.isArray(children)) {
    return children.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
  }
  if (children && typeof children === 'object' && 'explicitList' in children) {
    const list = (children as { explicitList?: unknown }).explicitList;
    if (Array.isArray(list)) {
      return list.filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    }
  }
  if (typeof props.child === 'string' && props.child.trim()) {
    return [props.child.trim()];
  }
  return [];
}

function renderCatalogIcon(name?: string): React.ReactNode {
  switch ((name || '').toLowerCase()) {
    case 'server':
      return <Server className="h-4 w-4" aria-hidden="true" />;
    case 'bell':
      return <Bell className="h-4 w-4" aria-hidden="true" />;
    case 'wallet':
      return <Wallet className="h-4 w-4" aria-hidden="true" />;
    case 'clock':
      return <Clock className="h-4 w-4" aria-hidden="true" />;
    case 'cpu':
      return <Cpu className="h-4 w-4" aria-hidden="true" />;
    case 'chart':
    case 'activity':
      return <Activity className="h-4 w-4" aria-hidden="true" />;
    case 'file':
      return <FileText className="h-4 w-4" aria-hidden="true" />;
    case 'check':
      return <Check className="h-4 w-4" aria-hidden="true" />;
    default:
      return null;
  }
}

function toneClass(tone?: string): string {
  switch ((tone || '').toLowerCase()) {
    case 'positive':
    case 'success':
      return 'relay-a2ui-tone-positive';
    case 'info':
      return 'relay-a2ui-tone-info';
    case 'warning':
    case 'danger':
      return 'relay-a2ui-tone-warning';
    case 'muted':
      return 'relay-a2ui-tone-muted';
    default:
      return '';
  }
}

const A2UIImageNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
}> = ({ node, ctx }) => {
  const rawUrl = resolveBoundString(node.props.url ?? node.props.src, ctx.surface.dataModel, 2048);
  const cloudPath = extractCloudFilePath(rawUrl);
  const resolved = !cloudPath && rawUrl ? resolveCloudFileUrl(rawUrl, ctx.serverUrl) : '';
  const safeSrc = cloudPath ? '' : sanitizeA2UIImageUrl(resolved || rawUrl);
  const alt =
    resolveBoundString(node.props.alt ?? node.props.label, ctx.surface.dataModel, 160) ||
    '图片预览';
  const caption = resolveBoundString(node.props.caption, ctx.surface.dataModel, 240);

  if (!safeSrc && !cloudPath) {
    return (
      <div className="relay-a2ui-image-fallback">
        <FileText className="h-5 w-5" aria-hidden="true" />
        <span>{alt}</span>
      </div>
    );
  }

  return (
    <figure className="relay-a2ui-image-wrap">
      <CloudImage
        src={safeSrc || undefined}
        filePath={cloudPath}
        sessionId={ctx.sessionId}
        alt={alt}
        serverUrl={ctx.serverUrl}
        className="max-h-72 w-full rounded-xl object-contain"
        onOpenLightbox={ctx.onOpenLightbox}
        onShowToast={ctx.onShowToast}
      />
      {caption && <figcaption className="relay-a2ui-caption">{caption}</figcaption>}
    </figure>
  );
};

const A2UITabsNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
  depth: number;
  visited: Set<string>;
}> = ({ node, ctx, depth, visited }) => {
  const rawTabs = Array.isArray(node.props.tabItems)
    ? node.props.tabItems
    : Array.isArray(node.props.tabs)
      ? node.props.tabs
      : [];

  const tabs = rawTabs
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const obj = item as Record<string, unknown>;
      const title =
        resolveBoundString(obj.title ?? obj.label, ctx.surface.dataModel, 48) || `标签 ${idx + 1}`;
      const childId = typeof obj.child === 'string' ? obj.child.trim() : '';
      if (!childId || !ctx.surface.components[childId]) return null;
      return { title, childId };
    })
    .filter((item): item is { title: string; childId: string } => Boolean(item));

  const [activeIndex, setActiveIndex] = useState(0);

  if (!tabs.length) return null;
  const safeIndex = activeIndex < tabs.length ? activeIndex : 0;
  const activeTab = tabs[safeIndex];

  return (
    <div className="relay-a2ui-tabs">
      <div className="relay-a2ui-tablist" role="tablist" aria-label={ctx.surface.title}>
        {tabs.map((tab, idx) => {
          const selected = idx === safeIndex;
          return (
            <button
              key={`${node.id}-tab-${idx}`}
              type="button"
              role="tab"
              aria-selected={selected}
              className={selected ? 'relay-a2ui-tab relay-a2ui-tab-active' : 'relay-a2ui-tab'}
              onClick={() => setActiveIndex(idx)}
            >
              {tab.title}
            </button>
          );
        })}
      </div>
      <div className="relay-a2ui-tabpanel" role="tabpanel">
        <A2UINodeRenderer
          nodeId={activeTab.childId}
          ctx={ctx}
          depth={depth + 1}
          visited={new Set(visited)}
        />
      </div>
    </div>
  );
};

const A2UIChecklistNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
}> = ({ node, ctx }) => {
  const dm = ctx.surface.dataModel;
  const rawItems = Array.isArray(node.props.items)
    ? node.props.items
    : resolveBoundValue(node.props.items, dm);
  const list = Array.isArray(rawItems) ? rawItems : [];

  const parsedItems = list
    .map((entry, idx) => {
      if (typeof entry === 'string') {
        const title = resolveBoundString(entry, dm, 200);
        return title ? { id: `${node.id}-chk-${idx}`, title, detail: '', initialChecked: false } : null;
      }
      if (!entry || typeof entry !== 'object') return null;
      const item = entry as Record<string, unknown>;
      const title = resolveBoundString(item.title ?? item.text ?? item.label, dm, 200);
      if (!title) return null;
      const detail = resolveBoundString(item.detail ?? item.note, dm, 240);
      const id =
        typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `${node.id}-chk-${idx}`;
      return { id, title, detail, initialChecked: item.checked === true };
    })
    .filter(
      (x): x is { id: string; title: string; detail: string; initialChecked: boolean } => Boolean(x),
    );

  const [checkedMap, setCheckedMap] = useState<Record<string, boolean>>(() => {
    const initial: Record<string, boolean> = {};
    for (const item of parsedItems) {
      initial[item.id] = item.initialChecked;
    }
    return initial;
  });

  if (!parsedItems.length) return null;

  const doneCount = parsedItems.filter((item) => checkedMap[item.id]).length;
  const pct = Math.round((doneCount / parsedItems.length) * 100);
  const showProgress = node.props.showProgress !== false;

  const toggleItem = (id: string) => {
    setCheckedMap((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <div className="relay-a2ui-checklist">
      {showProgress && (
        <div className="relay-a2ui-checklist-summary">
          <div className="relay-a2ui-progress-head">
            <span>完成进度</span>
            <span className="relay-a2ui-tabular">
              {doneCount} / {parsedItems.length}
            </span>
          </div>
          <div
            className="relay-a2ui-progress-track"
            role="progressbar"
            aria-label="清单完成进度"
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${pct}%` }} />
          </div>
        </div>
      )}
      <div className="relay-a2ui-checklist-items">
        {parsedItems.map((item) => {
          const checked = Boolean(checkedMap[item.id]);
          return (
            <button
              key={item.id}
              type="button"
              role="checkbox"
              aria-checked={checked}
              className="relay-a2ui-checklist-row"
              onClick={() => toggleItem(item.id)}
            >
              <span
                className={
                  checked
                    ? 'relay-a2ui-checklist-box relay-a2ui-checklist-box-done'
                    : 'relay-a2ui-checklist-box'
                }
                aria-hidden="true"
              >
                {checked && <Check className="h-3.5 w-3.5" />}
              </span>
              <span className="relay-a2ui-checklist-text">
                <span
                  className={
                    checked
                      ? 'relay-a2ui-checklist-title relay-a2ui-checklist-title-done'
                      : 'relay-a2ui-checklist-title'
                  }
                >
                  {item.title}
                </span>
                {item.detail && <span className="relay-a2ui-list-detail">{item.detail}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
};

const A2UITableNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
}> = ({ node, ctx }) => {
  const dm = ctx.surface.dataModel;
  const rawCols = Array.isArray(node.props.columns)
    ? node.props.columns
    : resolveBoundValue(node.props.columns, dm);
  const rawRows = Array.isArray(node.props.rows)
    ? node.props.rows
    : resolveBoundValue(node.props.rows, dm);

  const cols = (Array.isArray(rawCols) ? rawCols : [])
    .map((col, idx) => {
      if (typeof col === 'string') return { key: String(idx), label: col.trim(), align: 'left' as const };
      if (!col || typeof col !== 'object') return null;
      const obj = col as Record<string, unknown>;
      const label = resolveBoundString(obj.label ?? obj.title, dm, 60);
      if (!label) return null;
      const key = typeof obj.key === 'string' && obj.key.trim() ? obj.key.trim() : String(idx);
      const align = obj.align === 'right' ? ('right' as const) : ('left' as const);
      return { key, label, align };
    })
    .filter((c): c is { key: string; label: string; align: 'left' | 'right' } => Boolean(c));

  const rows = Array.isArray(rawRows) ? rawRows : [];
  if (!cols.length || !rows.length) return null;

  const renderCell = (rawCell: unknown) => {
    if (rawCell === null || rawCell === undefined) return '—';
    if (typeof rawCell === 'string' || typeof rawCell === 'number') {
      return <span>{resolveBoundString(rawCell, dm, 160)}</span>;
    }
    if (typeof rawCell === 'object') {
      const obj = rawCell as Record<string, unknown>;
      const text = resolveBoundString(obj.text ?? obj.value ?? obj.label, dm, 160);
      const tone = typeof obj.tone === 'string' ? obj.tone : undefined;
      const hasProgress = obj.progress !== undefined && obj.progress !== null;
      const pct = hasProgress
        ? Math.max(0, Math.min(100, Math.round(resolveBoundNumber(obj.progress, dm, 0))))
        : null;
      if (pct !== null) {
        return (
          <div className="relay-a2ui-table-progress">
            <div className="relay-a2ui-mini-track" aria-hidden="true">
              <span style={{ width: `${pct}%` }} />
            </div>
            <span className="relay-a2ui-tabular">{text || `${pct}%`}</span>
          </div>
        );
      }
      return <span className={toneClass(tone)}>{text || '—'}</span>;
    }
    return '—';
  };

  return (
    <div className="relay-a2ui-table-wrap">
      <table className="relay-a2ui-table">
        <thead>
          <tr>
            {cols.map((col, idx) => (
              <th
                key={`${node.id}-th-${idx}`}
                className={col.align === 'right' ? 'relay-a2ui-align-right' : undefined}
              >
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((rawRow, rIdx) => {
            const cells = Array.isArray(rawRow)
              ? cols.map((_, cIdx) => rawRow[cIdx])
              : rawRow && typeof rawRow === 'object'
                ? cols.map((col) => (rawRow as Record<string, unknown>)[col.key])
                : [];
            if (!cells.length) return null;
            return (
              <tr key={`${node.id}-tr-${rIdx}`}>
                {cols.map((col, cIdx) => (
                  <td
                    key={`${node.id}-td-${rIdx}-${cIdx}`}
                    className={col.align === 'right' ? 'relay-a2ui-align-right' : undefined}
                  >
                    {renderCell(cells[cIdx])}
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};

const A2UICarouselNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
}> = ({ node, ctx }) => {
  const dm = ctx.surface.dataModel;
  const rawItems = Array.isArray(node.props.items)
    ? node.props.items
    : resolveBoundValue(node.props.items, dm);
  const list = Array.isArray(rawItems) ? rawItems : [];
  if (!list.length) return null;

  return (
    <div className="relay-a2ui-carousel" role="list">
      {list.map((entry, idx) => {
        if (!entry || typeof entry !== 'object') return null;
        const item = entry as Record<string, unknown>;
        const title = resolveBoundString(item.title ?? item.label, dm, 80);
        const description = resolveBoundString(item.description ?? item.detail, dm, 180);
        const metric = resolveBoundString(item.metric ?? item.value, dm, 40);
        const meta = resolveBoundString(item.meta ?? item.caption, dm, 60);
        const iconName = typeof item.icon === 'string' ? item.icon : undefined;
        if (!title && !description) return null;
        const iconEl = renderCatalogIcon(iconName);

        return (
          <article key={`${node.id}-slide-${idx}`} className="relay-a2ui-slide" role="listitem">
            {iconEl && <span className="relay-a2ui-slide-icon">{iconEl}</span>}
            {title && <h4 className="relay-a2ui-slide-title">{title}</h4>}
            {description && <p className="relay-a2ui-slide-desc">{description}</p>}
            {(metric || meta) && (
              <div className="relay-a2ui-slide-footer">
                {metric && <strong className="relay-a2ui-tabular">{metric}</strong>}
                {meta && <span>{meta}</span>}
              </div>
            )}
          </article>
        );
      })}
    </div>
  );
};

const A2UIChartNode: React.FC<{
  node: A2UIComponentNode;
  ctx: NodeRenderContext;
}> = ({ node, ctx }) => {
  const dm = ctx.surface.dataModel;
  const kind = String(node.props.kind || 'line').toLowerCase();
  const headline = resolveBoundString(node.props.headline, dm, 60);
  const caption = resolveBoundString(node.props.caption, dm, 180);
  const unit = resolveBoundString(node.props.unit, dm, 16);
  const rawData = Array.isArray(node.props.data)
    ? node.props.data
    : resolveBoundValue(node.props.data, dm);
  const points = (Array.isArray(rawData) ? rawData : [])
    .map((entry, idx) => {
      if (!entry || typeof entry !== 'object') return null;
      const obj = entry as Record<string, unknown>;
      const label = resolveBoundString(obj.label ?? obj.name, dm, 24) || `${idx + 1}`;
      const value = resolveBoundNumber(obj.value, dm, NaN);
      if (!Number.isFinite(value)) return null;
      const color =
        typeof obj.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(obj.color.trim())
          ? obj.color.trim()
          : CHART_PALETTE[idx % CHART_PALETTE.length];
      return { label, value, color };
    })
    .filter((p): p is { label: string; value: number; color: string } => Boolean(p));

  if (!points.length) return null;

  if (kind === 'donut') {
    const total = points.reduce((sum, p) => sum + Math.max(0, p.value), 0) || 1;
    const radius = 38;
    const circumference = 2 * Math.PI * radius;
    let offset = 0;

    return (
      <div className="relay-a2ui-chart">
        {(headline || caption) && (
          <div className="relay-a2ui-chart-head">
            {headline && <strong className="relay-a2ui-chart-headline">{headline}</strong>}
            {caption && <span className="relay-a2ui-caption">{caption}</span>}
          </div>
        )}
        <div className="relay-a2ui-donut-layout">
          <svg
            viewBox="0 0 100 100"
            className="relay-a2ui-donut-svg"
            role="img"
            aria-label={headline || '占比图'}
          >
            {points.map((p, idx) => {
              const frac = Math.max(0, p.value) / total;
              const dash = frac * circumference;
              const strokeDasharray = `${dash} ${circumference - dash}`;
              const strokeDashoffset = -offset;
              offset += dash;
              return (
                <circle
                  key={`${node.id}-arc-${idx}`}
                  cx="50"
                  cy="50"
                  r={radius}
                  fill="none"
                  stroke={p.color}
                  strokeWidth="12"
                  strokeDasharray={strokeDasharray}
                  strokeDashoffset={strokeDashoffset}
                  transform="rotate(-90 50 50)"
                />
              );
            })}
          </svg>
          <ul className="relay-a2ui-chart-legend">
            {points.map((p, idx) => (
              <li key={`${node.id}-leg-${idx}`}>
                <span className="relay-a2ui-legend-swatch" style={{ backgroundColor: p.color }} />
                <span className="relay-a2ui-legend-label">{p.label}</span>
                <strong className="relay-a2ui-tabular">
                  {p.value}
                  {unit}
                </strong>
              </li>
            ))}
          </ul>
        </div>
      </div>
    );
  }

  // Pure-SVG clean line chart (lightweight, zero external chart lib)
  const width = 320;
  const height = 112;
  const padX = 14;
  const padTop = 14;
  const padBottom = 10;
  const maxVal = Math.max(...points.map((p) => p.value), 1);
  const minVal = Math.min(...points.map((p) => p.value), 0);
  const span = Math.max(maxVal - minVal, 1);

  const coords = points.map((p, idx) => {
    const x =
      points.length === 1
        ? width / 2
        : padX + (idx / (points.length - 1)) * (width - padX * 2);
    const y = padTop + (1 - (p.value - minVal) / span) * (height - padTop - padBottom);
    return { x, y, ...p };
  });

  const polyline = coords.map((c) => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const areaPath =
    coords.length > 1
      ? `M ${coords[0].x.toFixed(1)} ${(height - padBottom).toFixed(1)} ` +
        coords.map((c) => `L ${c.x.toFixed(1)} ${c.y.toFixed(1)}`).join(' ') +
        ` L ${coords[coords.length - 1].x.toFixed(1)} ${(height - padBottom).toFixed(1)} Z`
      : '';

  return (
    <div className="relay-a2ui-chart">
      {(headline || caption) && (
        <div className="relay-a2ui-chart-head">
          {headline && <strong className="relay-a2ui-chart-headline">{headline}</strong>}
          {caption && <span className="relay-a2ui-caption">{caption}</span>}
        </div>
      )}
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="relay-a2ui-line-svg"
        preserveAspectRatio="none"
        role="img"
        aria-label={headline || '趋势图'}
      >
        <line
          x1={padX}
          y1={height - padBottom}
          x2={width - padX}
          y2={height - padBottom}
          className="relay-a2ui-chart-axis"
        />
        <line
          x1={padX}
          y1={padTop + (height - padTop - padBottom) * 0.5}
          x2={width - padX}
          y2={padTop + (height - padTop - padBottom) * 0.5}
          className="relay-a2ui-chart-grid"
        />
        {areaPath && <path d={areaPath} className="relay-a2ui-chart-area" />}
        <polyline
          fill="none"
          points={polyline}
          className="relay-a2ui-chart-stroke"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        {coords.map((c, idx) => (
          <circle
            key={`${node.id}-pt-${idx}`}
            cx={c.x}
            cy={c.y}
            r="3.2"
            className="relay-a2ui-chart-dot"
          />
        ))}
      </svg>
      <div className="relay-a2ui-chart-labels">
        {points.map((p, idx) => (
          <span key={`${node.id}-xl-${idx}`}>{p.label}</span>
        ))}
      </div>
    </div>
  );
};

const A2UINodeRenderer: React.FC<{
  nodeId: string;
  ctx: NodeRenderContext;
  depth: number;
  visited: Set<string>;
}> = ({ nodeId, ctx, depth, visited }) => {
  if (depth > MAX_RENDER_DEPTH || visited.has(nodeId)) return null;
  const node = ctx.surface.components[nodeId];
  if (!node) return null;

  const nextVisited = new Set(visited);
  nextVisited.add(nodeId);
  const dm = ctx.surface.dataModel;

  switch (node.type) {
    case 'Card': {
      const childIds = getChildIds(node.props);
      return (
        <div className="relay-a2ui-section">
          {childIds.map((cid) => (
            <A2UINodeRenderer
              key={`${nodeId}-${cid}`}
              nodeId={cid}
              ctx={ctx}
              depth={depth + 1}
              visited={nextVisited}
            />
          ))}
        </div>
      );
    }

    case 'Column': {
      const childIds = getChildIds(node.props);
      return (
        <div className="relay-a2ui-column">
          {childIds.map((cid) => (
            <A2UINodeRenderer
              key={`${nodeId}-${cid}`}
              nodeId={cid}
              ctx={ctx}
              depth={depth + 1}
              visited={nextVisited}
            />
          ))}
        </div>
      );
    }

    case 'Row': {
      const childIds = getChildIds(node.props);
      const explicitCols = Number(node.props.columns);
      const allMetrics =
        childIds.length >= 2 &&
        childIds.every((cid) => ctx.surface.components[cid]?.type === 'Metric');
      const isTwoCol = explicitCols === 2 || (allMetrics && (childIds.length === 2 || childIds.length === 4));
      return (
        <div className={isTwoCol ? 'relay-a2ui-row relay-a2ui-row-2col' : 'relay-a2ui-row'}>
          {childIds.map((cid) => (
            <div key={`${nodeId}-${cid}`} className="relay-a2ui-row-cell">
              <A2UINodeRenderer
                nodeId={cid}
                ctx={ctx}
                depth={depth + 1}
                visited={nextVisited}
              />
            </div>
          ))}
        </div>
      );
    }

    case 'Tabs':
      return <A2UITabsNode node={node} ctx={ctx} depth={depth} visited={nextVisited} />;

    case 'Text': {
      const text = resolveBoundString(node.props.text, dm, 1200);
      if (!text) return null;
      const hint = String(node.props.usageHint || node.props.variant || 'body').toLowerCase();
      if (hint === 'h1' || hint === 'title') {
        return <h3 className="relay-a2ui-h1">{text}</h3>;
      }
      if (hint === 'h2') {
        return <h4 className="relay-a2ui-h2">{text}</h4>;
      }
      if (hint === 'h3' || hint === 'subtitle') {
        return <h5 className="relay-a2ui-h3">{text}</h5>;
      }
      if (hint === 'caption' || hint === 'meta') {
        return <p className="relay-a2ui-caption">{text}</p>;
      }
      return <p className="relay-a2ui-body">{text}</p>;
    }

    case 'Metric': {
      const label = resolveBoundString(node.props.label, dm, 80);
      const value = resolveBoundString(node.props.value, dm, 80);
      const delta = resolveBoundString(node.props.delta, dm, 60);
      const caption = resolveBoundString(node.props.caption, dm, 140);
      const tone = typeof node.props.tone === 'string' ? node.props.tone : undefined;
      const iconName = typeof node.props.icon === 'string' ? node.props.icon : undefined;
      const iconEl = renderCatalogIcon(iconName);
      const hasProgress = node.props.progress !== undefined && node.props.progress !== null;
      const progressPct = hasProgress
        ? Math.max(0, Math.min(100, Math.round(resolveBoundNumber(node.props.progress, dm, 0))))
        : null;
      if (!label && !value) return null;
      return (
        <div
          className={
            ctx.surface.frameless ? 'relay-a2ui-metric relay-a2ui-metric-tile' : 'relay-a2ui-metric'
          }
        >
          {label && (
            <span className="relay-a2ui-metric-label">
              {iconEl && <span className="relay-a2ui-metric-icon">{iconEl}</span>}
              <span>{label}</span>
            </span>
          )}
          <div className="relay-a2ui-metric-value-row">
            <strong className="relay-a2ui-metric-value">{value || '—'}</strong>
            {delta && <span className={`relay-a2ui-metric-delta ${toneClass(tone)}`}>{delta}</span>}
          </div>
          {progressPct !== null && (
            <div
              className="relay-a2ui-mini-track"
              role="progressbar"
              aria-label={label || '完成度'}
              aria-valuenow={progressPct}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <span
                className={tone === 'positive' ? 'relay-a2ui-bar-positive' : undefined}
                style={{ width: `${progressPct}%` }}
              />
            </div>
          )}
          {caption && <span className={`relay-a2ui-caption ${toneClass(tone)}`}>{caption}</span>}
        </div>
      );
    }

    case 'KeyValue': {
      const rawItems = Array.isArray(node.props.items)
        ? node.props.items
        : resolveBoundValue(node.props.items, dm);
      const list = Array.isArray(rawItems) ? rawItems : [];
      const rows = list
        .map((entry) => {
          if (!entry || typeof entry !== 'object') return null;
          const item = entry as Record<string, unknown>;
          const label = resolveBoundString(item.label ?? item.key, dm, 80);
          const value = resolveBoundString(item.value, dm, 320);
          if (!label && !value) return null;
          return { label, value };
        })
        .filter((r): r is { label: string; value: string } => Boolean(r));
      if (!rows.length) return null;
      return (
        <dl className="relay-a2ui-kv">
          {rows.map((row, idx) => (
            <div key={`${nodeId}-kv-${idx}`} className="relay-a2ui-kv-row">
              <dt>{row.label}</dt>
              <dd>{row.value}</dd>
            </div>
          ))}
        </dl>
      );
    }

    case 'List': {
      const rawItems = Array.isArray(node.props.items)
        ? node.props.items
        : resolveBoundValue(node.props.items, dm);
      const list = Array.isArray(rawItems) ? rawItems : [];
      const ordered = Boolean(node.props.ordered);
      if (!list.length) return null;

      return (
        <ul className="relay-a2ui-list">
          {list.map((entry, idx) => {
            if (typeof entry === 'string') {
              const text = resolveBoundString(entry, dm, 320);
              if (!text) return null;
              return (
                <li key={`${nodeId}-li-${idx}`} className="relay-a2ui-list-item">
                  <span className="relay-a2ui-list-marker" aria-hidden="true">
                    {ordered ? `${idx + 1}.` : '·'}
                  </span>
                  <div className="relay-a2ui-list-content">
                    <span className="relay-a2ui-list-title">{text}</span>
                  </div>
                </li>
              );
            }
            if (!entry || typeof entry !== 'object') return null;
            const item = entry as Record<string, unknown>;
            const title = resolveBoundString(item.title ?? item.text ?? item.label, dm, 200);
            const detail = resolveBoundString(item.detail ?? item.subtitle ?? item.note, dm, 360);
            const meta = resolveBoundString(item.meta, dm, 80);
            const hasChecked = typeof item.checked === 'boolean';
            const checked = item.checked === true;
            if (!title && !detail) return null;
            return (
              <li key={`${nodeId}-li-${idx}`} className="relay-a2ui-list-item">
                <span
                  className={
                    hasChecked
                      ? checked
                        ? 'relay-a2ui-list-check relay-a2ui-list-check-done'
                        : 'relay-a2ui-list-check'
                      : 'relay-a2ui-list-marker'
                  }
                  aria-label={hasChecked ? (checked ? '已完成' : '待办') : undefined}
                >
                  {hasChecked ? (
                    checked ? (
                      <Check className="h-3.5 w-3.5" aria-hidden="true" />
                    ) : null
                  ) : ordered ? (
                    `${idx + 1}.`
                  ) : (
                    '·'
                  )}
                </span>
                <div className="relay-a2ui-list-content">
                  <div className="relay-a2ui-list-head">
                    <span
                      className={
                        checked ? 'relay-a2ui-list-title relay-a2ui-list-title-done' : 'relay-a2ui-list-title'
                      }
                    >
                      {title}
                    </span>
                    {meta && <span className="relay-a2ui-list-meta">{meta}</span>}
                  </div>
                  {detail && <p className="relay-a2ui-list-detail">{detail}</p>}
                </div>
              </li>
            );
          })}
        </ul>
      );
    }

    case 'Checklist':
      return <A2UIChecklistNode node={node} ctx={ctx} />;

    case 'Table':
      return <A2UITableNode node={node} ctx={ctx} />;

    case 'Carousel':
      return <A2UICarouselNode node={node} ctx={ctx} />;

    case 'Chart':
      return <A2UIChartNode node={node} ctx={ctx} />;

    case 'Progress': {
      const label = resolveBoundString(node.props.label, dm, 100);
      const value = resolveBoundNumber(node.props.value, dm, 0);
      const max = Math.max(1, resolveBoundNumber(node.props.max, dm, 100));
      const pct = Math.max(0, Math.min(100, Math.round((value / max) * 100)));
      const valueText = resolveBoundString(node.props.valueText, dm, 40) || `${pct}%`;
      return (
        <div className="relay-a2ui-progress">
          <div className="relay-a2ui-progress-head">
            <span>{label || '进度'}</span>
            <span className="relay-a2ui-tabular">{valueText}</span>
          </div>
          <div
            className="relay-a2ui-progress-track"
            role="progressbar"
            aria-label={label || '进度'}
            aria-valuenow={pct}
            aria-valuemin={0}
            aria-valuemax={100}
          >
            <span style={{ width: `${pct}%` }} />
          </div>
        </div>
      );
    }

    case 'Image':
      return <A2UIImageNode node={node} ctx={ctx} />;

    case 'Divider':
      return <hr className="relay-a2ui-divider" />;

    default:
      return null;
  }
};

export const A2UIReadingCard: React.FC<A2UIReadingCardProps> = React.memo(({
  surface,
  serverUrl,
  sessionId,
  onOpenLightbox,
  onShowToast,
  inDialog = false,
}) => {
  const [expanded, setExpanded] = useState(false);
  const rootExists = Boolean(surface.rootId && surface.components[surface.rootId]);
  const ctx: NodeRenderContext = { surface, serverUrl, sessionId, onOpenLightbox, onShowToast };

  const body = rootExists ? (
    <A2UINodeRenderer nodeId={surface.rootId} ctx={ctx} depth={0} visited={new Set()} />
  ) : (
    <p className="relay-a2ui-body">{surface.fallbackText || surface.summary || surface.title}</p>
  );

  if (inDialog) {
    return (
      <div className="relay-a2ui-card relay-a2ui-card-dialog">
        {surface.subtitle && <p className="relay-a2ui-subtitle">{surface.subtitle}</p>}
        <div className="relay-a2ui-content">{body}</div>
      </div>
    );
  }

  if (surface.frameless) {
    return (
      <div className="relay-a2ui-frameless" aria-label={surface.title}>
        {body}
      </div>
    );
  }

  return (
    <>
      <section className="relay-a2ui-card" aria-label={surface.title}>
        <header className="relay-a2ui-header">
          <div className="relay-a2ui-header-text">
            <h3 className="relay-a2ui-title">{surface.title}</h3>
            {surface.subtitle && <p className="relay-a2ui-subtitle">{surface.subtitle}</p>}
          </div>
          <button
            type="button"
            className="relay-a2ui-expand"
            onClick={() => setExpanded(true)}
            aria-label={`放大阅读：${surface.title}`}
          >
            <Maximize2 className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>
        <div className="relay-a2ui-content">{body}</div>
      </section>

      {expanded && (
        <CenteredDialog title={surface.title} onClose={() => setExpanded(false)}>
          <A2UIReadingCard
            surface={surface}
            serverUrl={serverUrl}
            sessionId={sessionId}
            onOpenLightbox={onOpenLightbox}
            onShowToast={onShowToast}
            inDialog
          />
        </CenteredDialog>
      )}
    </>
  );
});
