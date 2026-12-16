export interface MessageModel {
  channelId?: string;
  channelKeyId?: string;
  model?: string;
  thinking?: string;
}

export interface DesktopThread {
  id: string;
  title: string;
  cwd?: string;
  status?: string | { type: string; activeFlags?: string[] };
  model?: string | null;
  mode?: string | null;
  reasoningEffort?: string | null;
  permissionMode?: string;
  permissionProfile?: string | null;
  pinnedIndex?: number;
  archived?: boolean;
  isUnread?: boolean;
  projectId?: string | null;
  updatedAt?: number;
  goal?: import('./features/goals/goals').ThreadGoal | null;
  completedGoal?: import('./features/goals/goals').ThreadGoal | null;
}

export interface Project {
  projectId: string;
  label: string;
  path: string;
}

// 保留桌面端的条目结构，新的工具输出也能通过详情展示。
export interface ThreadItem {
  id: string;
  type: string;
  [field: string]: any;
}

export interface Turn {
  id: string;
  status: string;
  startedAt?: number;
  completedAt?: number | null;
  durationMs?: number | null;
  error?: unknown;
  retrying?: boolean;
  plan?: {
    explanation?: string | null;
    steps: { step: string; status: 'pending' | 'inProgress' | 'completed' }[];
  };
  modelReroute?: { fromModel: string; toModel: string; reason: string };
  items: ThreadItem[];
  itemsPartial?: boolean;
}

export interface HistoryPage {
  thread: DesktopThread;
  turns: Turn[];
  nextCursor: string | null;
}

export type StreamSnapshot = Omit<HistoryPage, 'nextCursor'> & {
  checkpoint?: string;
  firstTurnPending?: boolean;
  syncMode?: 'desktop-poll';
  syncError?: string | null;
  capabilities?: Record<string, boolean>;
  nextCursor?: string | null;
  changedFileCount?: number;
  connection: 'live' | 'history';
  interactions?: PendingInteraction[];
  queue?: QueueSnapshot | null;
  queueError?: string | null;
};

type StreamTextAppend = { turnId: string; itemId: string; offset: number; text: string };

export type StreamUpdate = {
  checkpoint?: string;
  connection: StreamSnapshot['connection'];
} & ({
  thread: DesktopThread;
  turns: (Omit<Turn, 'items'> & { itemOrder: string[] })[];
  updates: { turnId: string; item: ThreadItem }[];
  changedFileCount?: number;
  textAppends?: StreamTextAppend[];
  interactions?: PendingInteraction[];
} | {
  turns?: never;
  updates?: { turnId: string; item: ThreadItem }[];
  textAppends: StreamTextAppend[];
});
import type { PendingInteraction } from './features/conversation/interactions';
export type MessageMode = 'now' | 'queue';
export type QueuedMessage = {
  id: string;
  sending?: boolean;
  prompt: string;
  status: string;
  createdAt?: number;
  pausedReason?: string;
  attachmentCount?: number;
  images?: string[];
};
export type QueueSnapshot = {
  revision: string;
  messages: QueuedMessage[];
  error?: string | null;
  bridgeQueue?: boolean;
};
