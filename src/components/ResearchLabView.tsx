import React, { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { ExternalLink, Pencil, X } from 'lucide-react';
import type { AgentProfile, ResearchItem } from '../types/relay';
import { MuseAvatarHeader } from './MuseAvatarHeader';
import {
  ArrowUpRight,
  Flask,
  Plus,
  Trash,
} from './AppIcons';

interface ResearchLabViewProps {
  items: ResearchItem[];
  agentProfile?: AgentProfile;
  isVoiceActive?: boolean;
  onOpenDrawer?: () => void;
  onTapAvatar?: () => void;
  onAddItem: (item: Omit<ResearchItem, 'id' | 'updatedAt'>) => void;
  onUpdateItem: (id: string, patch: Partial<ResearchItem>) => void;
  onDeleteItem: (id: string) => void;
  onAskAgent: (item: ResearchItem) => void;
  onShowToast: (msg: string) => void;
}

type CategoryFilter = 'all' | 'paper' | 'experiment' | 'idea';

const CATEGORY_LABELS: Record<ResearchItem['category'], string> = {
  paper: '论文',
  experiment: '实验',
  idea: '想法',
};

const STATUS_LABELS: Record<ResearchItem['status'], string> = {
  reading: '阅读中',
  running: '进行中',
  writing: '撰写中',
  archived: '已归档',
};

const STATUS_ORDER: ResearchItem['status'][] = ['reading', 'running', 'writing', 'archived'];

export const ResearchLabView: React.FC<ResearchLabViewProps> = ({
  items,
  agentProfile,
  isVoiceActive = false,
  onOpenDrawer,
  onTapAvatar,
  onAddItem,
  onUpdateItem,
  onDeleteItem,
  onAskAgent,
  onShowToast,
}) => {
  const [filter, setFilter] = useState<CategoryFilter>('all');
  const [showAddSheet, setShowAddSheet] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Composer draft
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<ResearchItem['category']>('paper');
  const [status, setStatus] = useState<ResearchItem['status']>('reading');
  const [venueOrSource, setVenueOrSource] = useState('');
  const [url, setUrl] = useState('');
  const [notes, setNotes] = useState('');
  const [progress, setProgress] = useState(0);

  const openComposer = (item?: ResearchItem) => {
    setEditingId(item?.id || null);
    setTitle(item?.title || '');
    setCategory(item?.category || 'paper');
    setStatus(item?.status || 'reading');
    setVenueOrSource(item?.venueOrSource || '');
    setUrl(item?.url || '');
    setNotes(item?.notes || '');
    setProgress(item?.progress || 0);
    setSelectedId(null);
    setShowAddSheet(true);
  };

  const counts = useMemo(
    () => ({
      all: items.length,
      paper: items.filter((i) => i.category === 'paper').length,
      experiment: items.filter((i) => i.category === 'experiment').length,
      idea: items.filter((i) => i.category === 'idea').length,
    }),
    [items]
  );

  const visibleItems = useMemo(() => {
    if (filter === 'all') return items;
    return items.filter((i) => i.category === filter);
  }, [items, filter]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? null,
    [items, selectedId]
  );

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = title.trim();
    if (!cleanTitle) return;
    const content = {
      title: cleanTitle,
      category,
      status,
      progress: status === 'archived' ? 100 : Math.min(100, Math.max(0, progress)),
      venueOrSource: venueOrSource.trim(),
      url: url.trim(),
      notes: notes.trim(),
    };
    if (editingId) onUpdateItem(editingId, content);
    else onAddItem(content);
    setTitle('');
    setVenueOrSource('');
    setUrl('');
    setNotes('');
    setShowAddSheet(false);
    onShowToast(editingId ? '已保存科研修改' : '已添加到科研工作台');
  };

  const handleStepProgress = (item: ResearchItem) => {
    const nextProgress = item.progress >= 100 ? 0 : Math.min(100, item.progress + 25);
    const nextStatus = nextProgress >= 100 ? 'archived' : item.status === 'archived' ? 'running' : item.status;
    onUpdateItem(item.id, { progress: nextProgress, status: nextStatus });
  };

  const handleCycleStatus = (item: ResearchItem) => {
    const idx = STATUS_ORDER.indexOf(item.status);
    const nextStatus = STATUS_ORDER[(idx + 1) % STATUS_ORDER.length];
    onUpdateItem(item.id, {
      status: nextStatus,
      progress: nextStatus === 'archived' ? 100 : item.progress,
    });
  };

  return (
    <div className="mx-auto w-full max-w-[680px] px-4 pt-3 pb-28 sm:px-6 lg:pt-7 lg:pb-14 space-y-4">
      <MuseAvatarHeader
        agentProfile={agentProfile}
        isVoiceActive={isVoiceActive}
        onOpenDrawer={onOpenDrawer}
        onTapAvatar={onTapAvatar}
        rightSlot={
          <button
            type="button"
            onClick={() => openComposer()}
            aria-label="添加科研条目"
            className="flex h-10 w-10 items-center justify-center rounded-full border border-black/[0.08] bg-white text-zinc-900 shadow-xs transition-colors hover:bg-zinc-50 active:scale-95 dark:border-white/10 dark:bg-zinc-900 dark:text-zinc-100"
          >
            <Plus weight="bold" className="h-[18px] w-[18px]" />
          </button>
        }
      />

      {/* Overview Header Card */}
      <section className="muse-card rounded-[26px] p-5 space-y-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span className="flex h-9 w-9 items-center justify-center rounded-2xl bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100">
              <Flask weight="regular" className="h-[19px] w-[19px]" />
            </span>
            <div>
              <h1 className="text-[18px] font-semibold tracking-tight text-[var(--relay-text)] leading-tight">
                Research
              </h1>
            </div>
          </div>

        </div>

        {/* 3-Column Compact Metrics */}
        <div className="grid grid-cols-3 divide-x divide-black/[0.06] rounded-2xl border border-black/[0.06] bg-zinc-50/70 py-3 dark:divide-white/10 dark:border-white/10 dark:bg-zinc-900/60">
          <button
            type="button"
            onClick={() => setFilter(filter === 'paper' ? 'all' : 'paper')}
            className="flex flex-col items-center justify-center gap-0.5 px-2 transition-opacity hover:opacity-80"
          >
            <span className="font-mono-tabular text-lg font-semibold text-[var(--relay-text)]">
              {counts.paper}
            </span>
            <span className="text-[11px] text-[var(--relay-text-muted)]">论文</span>
          </button>
          <button
            type="button"
            onClick={() => setFilter(filter === 'experiment' ? 'all' : 'experiment')}
            className="flex flex-col items-center justify-center gap-0.5 px-2 transition-opacity hover:opacity-80"
          >
            <span className="font-mono-tabular text-lg font-semibold text-[var(--relay-text)]">
              {counts.experiment}
            </span>
            <span className="text-[11px] text-[var(--relay-text-muted)]">实验</span>
          </button>
          <button
            type="button"
            onClick={() => setFilter(filter === 'idea' ? 'all' : 'idea')}
            className="flex flex-col items-center justify-center gap-0.5 px-2 transition-opacity hover:opacity-80"
          >
            <span className="font-mono-tabular text-lg font-semibold text-[var(--relay-text)]">
              {counts.idea}
            </span>
            <span className="text-[11px] text-[var(--relay-text-muted)]">想法</span>
          </button>
        </div>

        {/* Filter Bar */}
        <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5">
          {(
            [
              ['all', '全部'],
              ['paper', '论文'],
              ['experiment', '实验'],
              ['idea', '想法'],
            ] as [CategoryFilter, string][]
          ).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setFilter(k)}
              className={`inline-flex min-h-[34px] shrink-0 items-center gap-1.5 rounded-full px-3.5 text-xs font-medium transition-colors whitespace-nowrap ${
                filter === k
                  ? 'bg-zinc-950 text-white dark:bg-zinc-100 dark:text-zinc-950'
                  : 'bg-zinc-100 text-zinc-600 hover:text-zinc-950 dark:bg-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-100'
              }`}
            >
              <span>{label}</span>
              {counts[k] > 0 && (
                <span className="font-mono-tabular text-[11px] opacity-65">{counts[k]}</span>
              )}
            </button>
          ))}
        </div>
      </section>

      {/* Quick Add Card */}
      <button
        type="button"
        onClick={() => openComposer()}
        className="muse-card flex w-full items-center justify-between rounded-[24px] px-5 py-4 text-left transition-transform active:scale-[0.99]"
      >
        <div className="flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-full bg-zinc-100 text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100">
            <Plus weight="bold" className="h-4 w-4" />
          </span>
          <span className="text-[15px] font-semibold text-[var(--relay-text)]">
            New research item
          </span>
        </div>
        <Plus weight="bold" className="h-4 w-4 text-zinc-400" />
      </button>

      {/* Research Items List */}
      {visibleItems.length === 0 ? (
        <section className="muse-card flex flex-col items-center justify-center rounded-[26px] py-14 text-center px-6">
          <Flask weight="regular" className="h-7 w-7 text-zinc-300 dark:text-zinc-600" />
          <p className="mt-2.5 text-xs text-[var(--relay-text-faint)]">
            点击上方添加论文、实验记录或灵感
          </p>
        </section>
      ) : (
        <section className="muse-card overflow-hidden rounded-[26px] divide-y divide-black/[0.06] dark:divide-white/10">
          {visibleItems.map((item) => (
            <article
              key={item.id}
              onClick={() => setSelectedId(item.id)}
              className="cursor-pointer px-5 py-4 transition-colors hover:bg-zinc-50/80 dark:hover:bg-zinc-800/40"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-[11px] text-[var(--relay-text-faint)]">
                    <span className="font-medium text-zinc-700 dark:text-zinc-300">
                      {CATEGORY_LABELS[item.category]}
                    </span>
                  </div>
                  <h2 className="mt-1 line-clamp-2 text-[15px] font-semibold leading-snug text-[var(--relay-text)]">
                    {item.title}
                  </h2>
                  {item.notes && (
                    <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--relay-text-muted)]">
                      {item.notes}
                    </p>
                  )}
                </div>

                <div
                  className="flex items-center gap-1 shrink-0"
                  onClick={(e) => e.stopPropagation()}
                >
                  <button
                    type="button"
                    onClick={() => onAskAgent(item)}
                    aria-label="交给助理分析"
                    title="交给助理"
                    className="flex h-8 w-8 items-center justify-center rounded-full text-zinc-400 transition-colors hover:bg-zinc-100 hover:text-zinc-950 dark:hover:bg-zinc-800 dark:hover:text-white"
                  >
                    <ArrowUpRight weight="bold" className="h-4 w-4" />
                  </button>
                </div>
              </div>

            </article>
          ))}
        </section>
      )}

      {/* Portal Modal: Add Research Item */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {showAddSheet && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setShowAddSheet(false)}
                className="fixed inset-0 z-[100] flex items-end justify-center bg-black/40 p-3 backdrop-blur-xs sm:items-center"
              >
                <motion.form
                  initial={{ y: 24, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: 20, opacity: 0 }}
                  onClick={(e) => e.stopPropagation()}
                  onSubmit={handleCreate}
                  className="mac-card max-h-[86dvh] w-full max-w-md overflow-y-auto rounded-[28px] p-5 text-[var(--relay-text)] space-y-3.5"
                >
                  <div className="flex items-center justify-between border-b border-black/[0.06] pb-3 dark:border-white/10">
                    <span className="text-sm font-semibold">{editingId ? '编辑科研条目' : '添加科研条目'}</span>
                    <button
                      type="button"
                      onClick={() => setShowAddSheet(false)}
                      aria-label="关闭"
                      className="flex h-8 w-8 items-center justify-center rounded-full text-[var(--relay-text-muted)] hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  <input
                    type="text"
                    autoFocus
                    aria-label="科研标题"
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    placeholder="论文标题 / 实验主题 / 研究想法"
                    className="min-h-[44px] w-full rounded-2xl border border-black/[0.09] bg-zinc-50 px-3.5 text-sm text-[var(--relay-text)] placeholder:text-[var(--relay-text-faint)] focus:border-zinc-900 focus:bg-white focus:outline-none dark:border-white/12 dark:bg-zinc-900 dark:focus:border-zinc-400"
                  />

                  <div className="grid grid-cols-2 gap-2">
                    <select
                      value={category}
                      onChange={(e) => setCategory(e.target.value as ResearchItem['category'])}
                      aria-label="类型"
                      className="min-h-[42px] rounded-2xl border border-black/[0.09] bg-zinc-50 px-3 text-xs text-[var(--relay-text)] dark:border-white/12 dark:bg-zinc-900"
                    >
                      <option value="paper">论文</option>
                      <option value="experiment">实验</option>
                      <option value="idea">想法</option>
                    </select>
                    <select
                      value={status}
                      onChange={(e) => setStatus(e.target.value as ResearchItem['status'])}
                      aria-label="状态"
                      className="min-h-[42px] rounded-2xl border border-black/[0.09] bg-zinc-50 px-3 text-xs text-[var(--relay-text)] dark:border-white/12 dark:bg-zinc-900"
                    >
                      <option value="reading">阅读中</option>
                      <option value="running">进行中</option>
                      <option value="writing">撰写中</option>
                      <option value="archived">已归档</option>
                    </select>
                  </div>

                  <input
                    type="text"
                    value={venueOrSource}
                    aria-label="科研来源"
                    onChange={(e) => setVenueOrSource(e.target.value)}
                    placeholder="来源 / 会议 / 实验编号（可选）"
                    className="min-h-[42px] w-full rounded-2xl border border-black/[0.09] bg-zinc-50 px-3.5 text-xs text-[var(--relay-text)] placeholder:text-[var(--relay-text-faint)] focus:border-zinc-900 focus:bg-white focus:outline-none dark:border-white/12 dark:bg-zinc-900"
                  />

                  <input
                    type="url"
                    value={url}
                    aria-label="科研链接"
                    onChange={(e) => setUrl(e.target.value)}
                    placeholder="arXiv / 仓库链接（可选）"
                    className="min-h-[42px] w-full rounded-2xl border border-black/[0.09] bg-zinc-50 px-3.5 text-xs text-[var(--relay-text)] placeholder:text-[var(--relay-text-faint)] focus:border-zinc-900 focus:bg-white focus:outline-none dark:border-white/12 dark:bg-zinc-900"
                  />

                  <textarea
                    rows={3}
                    value={notes}
                    aria-label="科研笔记"
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="关键结论、指标或待验证假设"
                    className="w-full rounded-2xl border border-black/[0.09] bg-zinc-50 px-3.5 py-2.5 text-xs text-[var(--relay-text)] placeholder:text-[var(--relay-text-faint)] focus:border-zinc-900 focus:bg-white focus:outline-none dark:border-white/12 dark:bg-zinc-900"
                  />

                  <label className="flex items-center gap-3 text-xs text-[var(--relay-text-muted)]">
                    <span className="shrink-0">进度 %</span>
                    <input aria-label="科研进度" type="number" min="0" max="100" value={progress}
                      onChange={event => setProgress(Number(event.target.value))}
                      className="min-h-[40px] min-w-0 flex-1 rounded-xl border border-black/[0.09] bg-zinc-50 px-3 dark:border-white/12 dark:bg-zinc-900" />
                  </label>

                  <button
                    type="submit"
                    disabled={!title.trim()}
                    className="flex h-11 w-full items-center justify-center rounded-full bg-zinc-950 text-xs font-semibold text-white transition-colors hover:bg-zinc-800 disabled:opacity-40 dark:bg-zinc-100 dark:text-zinc-950"
                  >
                    保存
                  </button>
                </motion.form>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}

      {/* Portal Modal: Research Detail Drawer */}
      {typeof document !== 'undefined' &&
        createPortal(
          <AnimatePresence>
            {selectedItem && (
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                onClick={() => setSelectedId(null)}
                className="fixed inset-0 z-[100] flex items-end justify-center bg-black/40 p-3 backdrop-blur-xs sm:items-center"
              >
                <motion.div
                  initial={{ y: 24, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: 20, opacity: 0 }}
                  onClick={(e) => e.stopPropagation()}
                  className="mac-card max-h-[86dvh] w-full max-w-md overflow-y-auto rounded-[28px] p-5 text-[var(--relay-text)] space-y-4"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5 text-[11px] text-[var(--relay-text-faint)]">
                        <span>{CATEGORY_LABELS[selectedItem.category]}</span>
                        <span>·</span>
                        <span>{STATUS_LABELS[selectedItem.status]}</span>
                        {selectedItem.venueOrSource && (
                          <>
                            <span>·</span>
                            <span className="truncate">{selectedItem.venueOrSource}</span>
                          </>
                        )}
                      </div>
                      <h2 className="mt-1 text-base font-semibold leading-snug text-[var(--relay-text)]">
                        {selectedItem.title}
                      </h2>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelectedId(null)}
                      aria-label="关闭"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--relay-text-muted)] hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>

                  {selectedItem.notes && (
                    <p className="whitespace-pre-wrap text-xs leading-relaxed text-[var(--relay-text-muted)]">
                      {selectedItem.notes}
                    </p>
                  )}

                  <div className="space-y-2 rounded-2xl border border-black/[0.06] bg-zinc-50 p-3.5 dark:border-white/10 dark:bg-zinc-900">
                    <div className="flex items-center justify-between text-xs">
                      <span className="text-[var(--relay-text-muted)]">进度</span>
                      <span className="font-mono-tabular font-semibold">{selectedItem.progress}%</span>
                    </div>
                    <div className="h-2 overflow-hidden rounded-full bg-zinc-200 dark:bg-zinc-800">
                      <div
                        className="h-full rounded-full bg-zinc-950 transition-all dark:bg-zinc-100"
                        style={{ width: `${selectedItem.progress}%` }}
                      />
                    </div>
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        onClick={() => handleStepProgress(selectedItem)}
                        className="flex h-9 flex-1 items-center justify-center rounded-full border border-black/[0.08] bg-white text-xs font-medium text-[var(--relay-text)] hover:bg-zinc-100 dark:border-white/10 dark:bg-zinc-800"
                      >
                        进度 +25%
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCycleStatus(selectedItem)}
                        className="flex h-9 flex-1 items-center justify-center rounded-full border border-black/[0.08] bg-white text-xs font-medium text-[var(--relay-text)] hover:bg-zinc-100 dark:border-white/10 dark:bg-zinc-800"
                      >
                        状态：{STATUS_LABELS[selectedItem.status]}
                      </button>
                    </div>
                  </div>

                  {selectedItem.url && (
                    <a
                      href={selectedItem.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700 hover:underline dark:text-zinc-300"
                    >
                      <ExternalLink className="h-3.5 w-3.5" />
                      <span>打开链接</span>
                    </a>
                  )}

                  <div className="flex items-center gap-2 border-t border-black/[0.06] pt-3 dark:border-white/10">
                    <button type="button" onClick={() => openComposer(selectedItem)}
                      className="inline-flex h-10 items-center justify-center gap-1.5 rounded-full border border-black/[0.08] px-3 text-xs font-medium hover:bg-zinc-50 dark:border-white/10 dark:hover:bg-zinc-800">
                      <Pencil className="h-3.5 w-3.5" />编辑
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        onDeleteItem(selectedItem.id);
                        setSelectedId(null);
                      }}
                      aria-label="删除"
                      className="flex h-10 w-10 items-center justify-center rounded-full border border-black/[0.08] text-[var(--relay-text-muted)] hover:bg-rose-50 hover:text-rose-600 dark:border-white/10 dark:hover:bg-rose-500/15"
                    >
                      <Trash weight="duotone" className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const target = selectedItem;
                        setSelectedId(null);
                        onAskAgent(target);
                      }}
                      className="flex h-10 flex-1 items-center justify-center gap-1.5 rounded-full bg-zinc-950 px-4 text-xs font-semibold text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-950"
                    >
                      <span>交给助理</span>
                      <ArrowUpRight weight="bold" className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </motion.div>
              </motion.div>
            )}
          </AnimatePresence>,
          document.body
        )}
    </div>
  );
};
