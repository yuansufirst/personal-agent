import type { BriefingItem, ChatMessage } from '../types/relay';

const STORAGE_KEY = 'relay_app_sync_ledger_v1';
const normalized = (value: unknown) => typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, ' ') : '';
function fingerprint(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let i = 0; i < value.length; i++) hash = BigInt.asUintN(64, (hash ^ BigInt(value.charCodeAt(i))) * 0x100000001b3n);
  return hash.toString(16);
}

export function briefingDeletionKeys(item: BriefingItem): string[] {
  return [
    ...(typeof item.id === 'string' && item.id ? [`id:${item.id}`] : []),
    `article:${fingerprint(JSON.stringify([normalized(item.title), normalized(item.url), normalized(item.summary)]))}`,
  ];
}

/** Same committed reply has one identity across live, history and reconnect paths. */
export function appSyncMessageKey(serverUrl: string, sessionId: string, message: ChatMessage, useLocalMessageId = false): string {
  const scope = fingerprint(JSON.stringify([serverUrl.trim().replace(/\/+$/, ''), sessionId]));
  const identity = typeof message.turnId === 'number' ? `turn:${message.turnId}`
    : typeof message.seq === 'number' ? `seq:${message.seq}`
    : useLocalMessageId ? `message:${message.id}` : `payload:${fingerprint(JSON.stringify(message.syncPayloads || []))}`;
  return `${scope}/${identity}`;
}

/** Keep explicit deletions and applied mutations across app restarts. */
export class AppSyncLedger {
  readonly processed = new Set<string>();
  readonly deletedBriefingKeys = new Set<string>();
  constructor(private storage: Pick<Storage, 'getItem' | 'setItem'>) {
    try {
      const saved = JSON.parse(storage.getItem(STORAGE_KEY) || 'null');
      if (saved?.version !== 1) return;
      for (const key of Array.isArray(saved.processed) ? saved.processed : []) if (typeof key === 'string') this.processed.add(key);
      for (const key of Array.isArray(saved.deletedBriefingKeys) ? saved.deletedBriefingKeys : []) if (typeof key === 'string') this.deletedBriefingKeys.add(key);
    } catch { /* Start with an empty ledger when storage is unavailable or malformed. */ }
  }
  markApplied(key: string) { this.processed.add(key); this.persist(); }
  deleteBriefing(item: BriefingItem) { briefingDeletionKeys(item).forEach(key => this.deletedBriefingKeys.add(key)); this.persist(); }
  restoreBriefing(item: BriefingItem) { briefingDeletionKeys(item).forEach(key => this.deletedBriefingKeys.delete(key)); this.persist(); }
  private persist() {
    try {
      this.storage.setItem(STORAGE_KEY, JSON.stringify({ version: 1,
        processed: [...this.processed], deletedBriefingKeys: [...this.deletedBriefingKeys] }));
    } catch { /* In-memory protection remains active if the storage quota is exhausted. */ }
  }
}
