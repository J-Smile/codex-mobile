export interface InteractionQuestion {
  id: string;
  header: string;
  question: string;
  secret: boolean;
  options: { label: string; description: string }[];
  deliveryStatus?: 'accepted';
}

export interface InteractionField {
  name: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  label: string;
  description: string;
  required: boolean;
  options?: string[];
  optionNames?: string[];
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
}

export interface PendingInteraction {
  id: string;
  source?: 'async-message';
  turnId?: string;
  kind: 'questions' | 'approval' | 'form' | 'desktop';
  title: string;
  message: string;
  detail?: string;
  replySupported: boolean;
  skipSupported?: boolean;
  questions?: InteractionQuestion[];
  fields?: InteractionField[];
  approveLabel?: string;
  desktopMessage?: string;
  deliveryStatus?: 'accepted' | 'confirming' | 'dispatching' | 'unknown' | null;
}

export interface InteractionDraft {
  requestKey: string;
  choices: Record<string, number | undefined>;
  text: Record<string, string>;
  skipped: Record<string, boolean>;
  fields: Record<string, string | number | boolean | string[] | undefined>;
  step: number;
  minimized: boolean;
  busy: boolean;
  error: string;
  deliveryStatus?: NonNullable<PendingInteraction['deliveryStatus']>;
}

export interface InteractionSubmission {
  threadId: string;
  requestKey: string;
  draft: InteractionDraft;
}

export function interactionRequestKey(threadId: string, entry: PendingInteraction) {
  return JSON.stringify([threadId, entry.turnId || '', entry.id]);
}

export function replyQuestions(entry: PendingInteraction) {
  return (entry.questions || []).filter(question => question.deliveryStatus !== 'accepted');
}

export function questionAnswers(entry: PendingInteraction, draft: InteractionDraft) {
  return Object.fromEntries(replyQuestions(entry).filter(question => !draft.skipped[question.id]).map((question) => {
    const choice = draft.choices[question.id];
    const answer = choice !== undefined && choice >= 0 ? question.options[choice]?.label : draft.text[question.id]?.trim();
    return [question.id, answer ? [answer] : []];
  }));
}

// 本页保留已确认事实，避免流暂时重复旧请求时恢复回复入口。
export class InteractionReplyState {
  threadId = '';
  entries: PendingInteraction[] = [];
  drafts: Record<string, InteractionDraft> = {};
  settled = new Set<string>();

  sync(threadId: string, entries: PendingInteraction[]) {
    const previous = this.entries;
    if (this.threadId !== threadId) this.drafts = {};
    this.threadId = threadId;
    this.entries = entries.map(entry => {
      const old = previous.find(value => interactionRequestKey(threadId, value) === interactionRequestKey(threadId, entry));
      if (!this.drafts[entry.id] || !old?.questions?.some(question => question.deliveryStatus === 'accepted')) return entry;
      return { ...entry, questions: entry.questions?.map(question => old.questions?.some(value => value.id === question.id && value.deliveryStatus === 'accepted')
        ? { ...question, deliveryStatus: 'accepted' as const } : question) };
    });
    for (const entry of this.entries) {
      const requestKey = interactionRequestKey(threadId, entry);
      const draft = this.drafts[entry.id];
      if (draft?.requestKey === requestKey) {
        if (entry.deliveryStatus !== undefined && draft.deliveryStatus !== 'accepted' && draft.deliveryStatus !== (entry.deliveryStatus ?? undefined)) {
          draft.deliveryStatus = entry.deliveryStatus ?? undefined;
          draft.minimized = !!entry.deliveryStatus;
        }
        if (entry.source === 'async-message') {
          const old = previous.find(value => value.id === entry.id);
          const selected = old && replyQuestions(old)[draft.step]?.id;
          draft.step = Math.max(0, replyQuestions(entry).findIndex(question => question.id === selected));
        }
        continue;
      }
      this.drafts[entry.id] = { requestKey, choices: {}, text: {}, skipped: {}, fields: {}, step: 0, minimized: !!entry.deliveryStatus, busy: false, error: '', deliveryStatus: entry.deliveryStatus ?? undefined };
    }
  }

  get pending() {
    return this.entries.filter((entry) => !this.settled.has(interactionRequestKey(this.threadId, entry)));
  }

  get visible() {
    return this.pending.filter(entry => this.drafts[entry.id]?.deliveryStatus !== 'accepted');
  }

  get active() {
    return this.visible.find(entry => entry.replySupported && !this.drafts[entry.id]?.deliveryStatus && !this.drafts[entry.id]?.busy)
      || this.visible[0];
  }

  begin(entry: PendingInteraction): InteractionSubmission | undefined {
    const draft = this.drafts[entry.id];
    const requestKey = interactionRequestKey(this.threadId, entry);
    if (!entry.replySupported || !draft || draft.busy || draft.deliveryStatus || draft.requestKey !== requestKey || !this.pending.some((pending) => interactionRequestKey(this.threadId, pending) === requestKey)) return;
    draft.busy = true;
    draft.error = '';
    return { threadId: this.threadId, requestKey, draft };
  }

  finish(submission: InteractionSubmission) {
    this.settled.add(submission.requestKey);
    submission.draft.busy = false;
  }

  receive(submission: InteractionSubmission, result?: { resolved?: boolean; deliveryStatus?: PendingInteraction['deliveryStatus'] } | null) {
    if (result?.resolved === true) { this.finish(submission); return; }
    if (submission.draft.deliveryStatus === 'accepted') return;
    submission.draft.deliveryStatus = result?.deliveryStatus || (result?.resolved === false ? 'confirming' : 'unknown');
    submission.draft.minimized = true;
    submission.draft.error = '';
  }

  fail(submission: InteractionSubmission, error: string, outcome?: string) {
    submission.draft.busy = false;
    if (submission.draft.deliveryStatus === 'accepted') return;
    submission.draft.deliveryStatus = outcome === 'not-dispatched' ? undefined : 'unknown';
    submission.draft.minimized = outcome !== 'not-dispatched';
    submission.draft.error = error;
  }
}
