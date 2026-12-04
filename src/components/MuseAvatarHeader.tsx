import React from 'react';
import { motion } from 'motion/react';
import { Microphone, NavMenuIcon } from './AppIcons';
import type { AgentProfile } from '../types/relay';
import { resolveAvatarSrc } from '../services/avatarPresets';

interface MuseAvatarHeaderProps {
  agentProfile?: AgentProfile;
  isVoiceActive?: boolean;
  onOpenDrawer?: () => void;
  onTapAvatar?: () => void;
  rightSlot?: React.ReactNode;
}

/**
 * Shared Muse-style companion header:
 * - Left: floating circular drawer button on mobile
 * - Center: circular AI avatar + Name pill (tapping starts in-place voice input)
 * - Right: optional compact icon action slot
 */
export const MuseAvatarHeader: React.FC<MuseAvatarHeaderProps> = ({
  agentProfile,
  isVoiceActive = false,
  onOpenDrawer,
  onTapAvatar,
  rightSlot,
}) => {
  const avatarSrc = agentProfile ? resolveAvatarSrc(agentProfile) : undefined;
  const aiName = agentProfile?.name || 'Relay';

  return (
    <div className="relative flex min-h-[76px] items-start justify-center pt-1">
      {onOpenDrawer && (
        <button
          type="button"
          onClick={onOpenDrawer}
          aria-label="菜单"
          className="relay-icon-button absolute top-1 left-0 lg:hidden"
        >
          <NavMenuIcon className="h-[26px] w-[26px]" />
        </button>
      )}

      <motion.button
        type="button"
        whileTap={{ scale: 0.94 }}
        onClick={onTapAvatar}
        aria-label="点击语音对话"
        className="group relative flex flex-col items-center focus:outline-none"
      >
        <div className="relative">
          {isVoiceActive && (
            <span className="pointer-events-none absolute -inset-1.5 rounded-full bg-sky-400/25 animate-ping" />
          )}
          {avatarSrc ? (
            <img
              src={avatarSrc}
              alt={aiName}
              className={`relay-agent-avatar relative h-14 w-14 rounded-full object-cover shadow-sm ring-2 transition-all ${
                isVoiceActive
                  ? 'ring-sky-500 shadow-sky-500/25'
                  : 'ring-white group-hover:ring-sky-300/80 dark:ring-zinc-800'
              }`}
            />
          ) : (
            <div
              className={`relative flex h-14 w-14 items-center justify-center rounded-full border bg-white text-sm font-semibold text-zinc-800 shadow-sm dark:bg-zinc-900 dark:text-zinc-100 ${
                isVoiceActive
                  ? 'border-sky-500 ring-2 ring-sky-400/40'
                  : 'border-black/[0.08] dark:border-white/10'
              }`}
            >
              {aiName.slice(0, 2)}
            </div>
          )}

        </div>

        <span className="relay-avatar-name max-w-[180px] truncate text-[var(--relay-text)]">
          {aiName}
        </span>
      </motion.button>

      {rightSlot && (
        <div className="absolute top-1 right-0 flex items-center gap-1.5">{rightSlot}</div>
      )}
    </div>
  );
};
