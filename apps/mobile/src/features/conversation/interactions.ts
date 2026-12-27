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
  pattern?: string;
  minItems?: number;
  maxItems?: number;
}

export interface PendingInteraction {
  id: string;
  source?: 'async-message';
  turnId?: string;
  kind: 'questions' | 'approval' | 'form' | 'desktop';
  title: string;
  server?: string;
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

// 原生桌面的降级快照只枚举异步问题，不能确认共享控制通道上的审批。
export type InteractionAuthority = boolean | 'async';

export function interactionRequestKey(threadId: string, entry: PendingInteraction) {
  return JSON.stringify([threadId, entry.turnId || '', entry.source || '', entry.id]);
}

export function replyQuestions(entry: PendingInteraction) {
  return (entry.questions || []).filter(question => question.deliveryStatus !== 'accepted');
}

export function questionAnswer(question: InteractionQuestion, draft: InteractionDraft) {
  const choice = draft.choices[question.id];
  return choice !== undefined && choice >= 0 ? question.options[choice]?.label : draft.text[question.id]?.trim();
}

export function questionAnswers(entry: PendingInteraction, draft: InteractionDraft) {
  return Object.fromEntries(replyQuestions(entry).filter(question => !draft.skipped[question.id]).map((question) => {
    const answer = questionAnswer(question, draft);
    return [question.id, answer ? [answer] : []];
  }));
}

// 本页保留已确认事实，避免流暂时重复旧请求时恢复回复入口。
export class InteractionReplyState {
  threadId = '';
  ready: InteractionAuthority = true;
  conversations: Record<string, { entries: PendingInteraction[]; drafts: Record<string, InteractionDraft>; selectedId: string }> = {
    '': { entries: [], drafts: {}, selectedId: '' },
  };
  settled = new Set<string>();

  get current() { return this.conversations[this.threadId]!; }
  get entries() { return this.current.entries; }
  get drafts() { return this.current.drafts; }

  confirmed(entry: PendingInteraction) {
    return this.ready === true || this.ready === 'async' && entry.source === 'async-message';
  }

  sync(threadId: string, entries: PendingInteraction[], ready: InteractionAuthority = true, editing = false) {
    this.threadId = threadId;
    this.ready = ready;
    this.conversations[threadId] ||= { entries: [], drafts: {}, selectedId: '' };
    // 切换时的空列表不是请求已结束，等真实快照再清理旧草稿。
    if (!ready) return;
    const previous = this.entries;
    // 单题接受状态按完整请求匹配，题号和收起判断仍取同 ID 的首项。
    const previousByKey = new Map<string, PendingInteraction>();
    const previousById = new Map<string, PendingInteraction>();
    for (const entry of previous) {
      const key = interactionRequestKey(threadId, entry);
      if (!previousByKey.has(key)) previousByKey.set(key, entry);
      if (!previousById.has(entry.id)) previousById.set(entry.id, entry);
    }

    const next: PendingInteraction[] = [];
    for (let entry of entries) {
      if (!this.confirmed(entry)) continue;
      const requestKey = interactionRequestKey(threadId, entry);
      const draft = this.drafts[entry.id];
      const accepted = previousByKey.get(requestKey)?.questions?.filter(question => question.deliveryStatus === 'accepted');
      if (draft && accepted?.length) {
        const acceptedIds = new Set(accepted.map(question => question.id));
        entry = { ...entry, questions: entry.questions?.map(question => acceptedIds.has(question.id)
          ? { ...question, deliveryStatus: 'accepted' } : question) };
      }
      next.push(entry);
      const deferReply = editing && entry.replySupported;
      if (draft?.requestKey === requestKey) {
        if (entry.deliveryStatus !== undefined && draft.deliveryStatus !== 'accepted' && draft.deliveryStatus !== (entry.deliveryStatus ?? undefined)) {
          draft.deliveryStatus = entry.deliveryStatus ?? undefined;
          draft.minimized = !!entry.deliveryStatus || deferReply;
        }
        const old = previousById.get(entry.id);
        if (deferReply && old?.replySupported === false) draft.minimized = true;
        if (entry.source === 'async-message') {
          const selected = old && replyQuestions(old)[draft.step]?.id;
          draft.step = Math.max(0, replyQuestions(entry).findIndex(question => question.id === selected));
        }
        continue;
      }
      this.drafts[entry.id] = { requestKey, choices: {}, text: {}, skipped: {}, fields: {}, step: 0, minimized: !!entry.deliveryStatus || deferReply, busy: false, error: '', deliveryStatus: entry.deliveryStatus ?? undefined };
    }
    if (ready === 'async') next.push(...previous.filter(entry => !this.confirmed(entry)));
    this.current.entries = next;
    const retainedIds = new Set(next.map(entry => entry.id));
    for (const id of Object.keys(this.drafts)) {
      if (!retainedIds.has(id)) delete this.drafts[id];
    }
    if (!retainedIds.has(this.current.selectedId)) this.current.selectedId = '';
  }

  get pending() {
    return this.entries.filter(entry => this.confirmed(entry) && !this.settled.has(interactionRequestKey(this.threadId, entry)));
  }

  isVisible(entry: PendingInteraction) {
    return !this.settled.has(interactionRequestKey(this.threadId, entry)) && this.drafts[entry.id]?.deliveryStatus !== 'accepted';
  }

  get visible() {
    return this.entries.filter(entry => this.isVisible(entry));
  }

  get active() { return this.activeFrom(this.visible); }

  activeFrom(visible: readonly PendingInteraction[]) {
    return visible.find(entry => entry.id === this.current.selectedId)
      || visible.find(entry => this.confirmed(entry) && entry.replySupported && !this.drafts[entry.id]?.deliveryStatus && !this.drafts[entry.id]?.busy)
      || visible[0];
  }

  select(id: string) {
    if (!this.entries.some(entry => entry.id === id && this.isVisible(entry))) return;
    this.current.selectedId = id;
    this.drafts[id]!.minimized = false;
  }

  begin(entry: PendingInteraction): InteractionSubmission | undefined {
    const id = entry.id;
    const draft = this.drafts[id];
    const requestKey = interactionRequestKey(this.threadId, entry);
    if (!entry.replySupported || !draft || draft.busy || draft.deliveryStatus || draft.requestKey !== requestKey
      || this.settled.has(requestKey)) return;
    if (!this.entries.some(pending => pending.id === id && pending.replySupported
      && this.confirmed(pending) && interactionRequestKey(this.threadId, pending) === requestKey)) return;
    this.current.selectedId = '';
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
