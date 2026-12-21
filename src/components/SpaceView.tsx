import React, { useState } from 'react';
import type { AgentProfile, ChatAttachment, DeviceContextConfig } from '../types/relay';
import { LibraryHome, type LibrarySection } from './LibraryHome';
import { DeviceHubView } from './DeviceHubView';
import { FinanceView } from './FinanceView';
import { MuseAvatarHeader } from './MuseAvatarHeader';

type SpaceTab = 'home' | 'finance' | 'device';

interface SpaceViewProps {
  agentProfile?: AgentProfile;
  isVoiceActive?: boolean;
  onOpenDrawer?: () => void;
  onTapAvatar?: () => void;
  initialSubTab?: SpaceTab;
  onOpenLibrarySection: (section: LibrarySection) => void;
  deviceContextConfig: DeviceContextConfig;
  onUpdateDeviceContextConfig: (next: DeviceContextConfig) => void;
  onSendContextToAgent: (promptText: string, attachments?: ChatAttachment[]) => void;
  onShowToast: (msg: string) => void;
}

export const SpaceView: React.FC<SpaceViewProps> = ({
  agentProfile,
  isVoiceActive = false,
  onOpenDrawer,
  onTapAvatar,
  initialSubTab = 'home',
  onOpenLibrarySection,
  deviceContextConfig,
  onUpdateDeviceContextConfig,
  onSendContextToAgent,
  onShowToast,
}) => {
  const [subTab, setSubTab] = useState<SpaceTab>(initialSubTab);
  React.useLayoutEffect(() => {
    setSubTab(initialSubTab);
  }, [initialSubTab]);

  return (
    <div className="mx-auto w-full max-w-5xl px-4 pt-3 pb-28 sm:px-6 lg:pt-7 lg:pb-14 space-y-5">
      <MuseAvatarHeader
        agentProfile={agentProfile}
        isVoiceActive={isVoiceActive}
        onOpenDrawer={onOpenDrawer}
        onTapAvatar={onTapAvatar}
      />

      {subTab === 'home' && <LibraryHome onSelect={onOpenLibrarySection} />}
      {subTab === 'finance' && <FinanceView onShowToast={onShowToast} />}
      {subTab === 'device' && (
        <DeviceHubView
          contextConfig={deviceContextConfig}
          onUpdateContextConfig={onUpdateDeviceContextConfig}
          onSendContextToAgent={onSendContextToAgent}
          onShowToast={onShowToast}
        />
      )}
    </div>
  );
};
