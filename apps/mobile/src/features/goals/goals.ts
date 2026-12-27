import { reactive } from 'vue';

export type GoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

export interface ThreadGoal {
  threadId: string;
  objective: string;
  status: GoalStatus;
  tokenBudget: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
}

export interface GoalInput {
  objective: string;
  tokenBudget?: number | null;
}

export const MAX_TOKEN_BUDGET = Number.MAX_SAFE_INTEGER;

export interface GoalState {
  goal: ThreadGoal | null;
  completedGoal?: ThreadGoal | null;
}

export function matchesGoal(goal: ThreadGoal | null | undefined, threadId: string, input: GoalInput) {
  return goal?.threadId === threadId && goal.objective === input.objective
    && goal.tokenBudget === (input.tokenBudget ?? null);
}

interface GoalDraft {
  requestId: string;
  input: GoalInput;
  clearComposer?: () => void;
}

// 创建回执到达前按项目保稿，得到正式聊天后把同一份目标草稿移到该聊天。
export function useGoalDrafts(storageKey: string) {
  const entries = reactive<Record<string, GoalDraft>>({});
  try {
    const saved = JSON.parse(sessionStorage.getItem(storageKey) || '{}');
    for (const [key, draft] of Object.entries(saved) as [string, GoalDraft][]) {
      if (typeof draft?.requestId === 'string' && typeof draft.input?.objective === 'string') entries[key] = draft;
    }
  } catch { /* 无法恢复时仍可读取电脑上的目标。 */ }
  function persist(nextEntries = entries) {
    sessionStorage.setItem(storageKey, JSON.stringify(nextEntries));
  }
  return {
    entries,
    save(key: string, requestId: string, input: GoalInput, clearComposer: () => void) {
      const entry = { requestId, input, clearComposer };
      try { persist({ ...entries, [key]: entry }); }
      catch { throw new Error('无法保存目标草稿，聊天尚未创建。请检查浏览器存储空间。'); }
      entries[key] = entry;
    },
    bind(key: string, requestId: string, threadId: string) {
      const entry = entries[key];
      if (entry?.requestId !== requestId) return false;
      const nextEntries = { ...entries, [threadId]: entry };
      delete nextEntries[key];
      try { persist(nextEntries); }
      catch { return false; }
      entries[threadId] = entry;
      delete entries[key];
      return true;
    },
    finish(threadId: string) {
      const entry = entries[threadId];
      if (!entry) return false;
      const nextEntries = { ...entries };
      delete nextEntries[threadId];
      try { persist(nextEntries); }
      catch { return false; }
      delete entries[threadId];
      entry.clearComposer?.();
      return true;
    },
    clear() {
      for (const key of Object.keys(entries)) delete entries[key];
      try { sessionStorage.removeItem(storageKey); } catch { /* 当前页面已清除。 */ }
    },
  };
}

export const goalStatusLabels: Record<GoalStatus, string> = {
  active: '进行中',
  paused: '已暂停',
  blocked: '等待处理',
  usageLimited: '用量受限',
  budgetLimited: '因预算暂停',
  complete: '已完成',
};
