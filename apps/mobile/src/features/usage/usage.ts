export type UsagePeriod = 'today' | '7d' | '30d' | 'all';
export type UsageMetrics = {
  totalTokens: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedInputTokens: number | null;
  cacheWriteInputTokens: number | null;
  reasoningOutputTokens: number | null;
};
export type UsageCoverage = {
  discoveredSources: number;
  processedSources: number;
  missingSources: number;
  unreadableSources: number;
  unassignedEvents: number;
  firstRecordedAt: string | null;
  lastRecordedAt: string | null;
  unsupportedSources?: number;
  gapEvents?: number;
  indexUnavailable?: boolean;
  unavailableThreads?: number;
};
// 参考价估算：仅在至少一条记录命中内置参考价时给出金额，未计价不算作零。
export type UsageFigures = {
  cost: number | null;
  cacheSaved: number | null;
  pricedEvents?: number;
  pricedTokens?: number;
  unpricedTokens?: number;
};
export type UsagePricing = { estimated: boolean; asOf: string; currency: string };
export type UsageHour = { hour: number; tokens: number };
export type UsageOverview = {
  status: 'indexing' | 'ready' | 'partial';
  refreshing?: boolean;
  dataState?: 'available' | 'empty' | 'unavailable' | 'indexing';
  date?: string | null;
  topThreads?: UsageThread[];
  generatedAt: string;
  timeZone: string;
  period: UsagePeriod;
  periodEnd?: string;
  scope: { kind: 'local' } | { kind: 'thread'; threadId: string; title: string };
  lifetime: UsageMetrics | null;
  today: UsageMetrics | null;
  selected: UsageMetrics | null;
  daily: Array<{ date: string; metrics: UsageMetrics }>;
  models: Array<{ model: string | null; metrics: UsageMetrics; figures?: UsageFigures }>;
  coverage: UsageCoverage;
  figures?: UsageFigures;
  pricing?: UsagePricing;
  hours?: UsageHour[];
};
export type UsageThread = { threadId: string; title: string; metrics: UsageMetrics | null; status?: string; lastRecordedAt?: string | null; parentThreadId?: string | null };
export type UsageThreads = { status: UsageOverview['status']; generatedAt?: string; refreshing?: boolean; period?: UsagePeriod; periodEnd?: string; date?: string | null; items: UsageThread[]; nextCursor: string | null; coverage: UsageCoverage };
