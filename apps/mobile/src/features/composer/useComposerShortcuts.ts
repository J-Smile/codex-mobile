import { computed, nextTick, shallowRef, watch, type Ref } from 'vue';
import type { Turn } from '../../types';
import type PlainTextInput from './PlainTextInput.vue';
import type ComposerContext from './ComposerContext.vue';
import { chatCreationRequestText, questionReplyText, userMessageText } from '../conversation/itemPresentation.ts';
import { splitDraftContext } from './composerContext.ts';

export function useComposerShortcuts(options: {
  draftKey: Ref<string>;
  text: Ref<string>;
  editor: Ref<InstanceType<typeof PlainTextInput> | undefined>;
  picker: Ref<InstanceType<typeof ComposerContext> | undefined>;
  commands: () => { id: string; label: string; enabled: boolean; run: () => void }[];
  canReference: () => boolean;
  canRecall: () => boolean;
  turns: () => Turn[];
}) {
  const { text, editor, picker } = options;
  const token = shallowRef<{ source: string; start: number; end: number; trigger: string; query: string }>();
  const commands = computed(() => {
    if (token.value?.trigger !== '/') return;
    const filter = token.value.query.toLowerCase();
    return options.commands().filter(command => command.enabled && (command.id.startsWith(filter) || command.label.includes(filter)));
  });
  const inline = computed(() => {
    const entry = token.value;
    if (!entry || entry.source !== text.value) return;
    if (entry.trigger === '@' ? options.canReference() : commands.value?.length) return entry;
  });
  let history: { pending: string[][]; messages: string[]; index: number } | undefined;

  function dismiss() {
    token.value = undefined;
    history = undefined;
  }
  watch(options.draftKey, dismiss);

  function input(caret: number) {
    dismiss();
    const source = text.value;
    // 只有光标前最近的触发符可能有效。常见空格和换行直接截断，命中后再核对其余空白。
    for (let index = Math.min(caret, source.length) - 1; index >= 0; index--) {
      const trigger = source[index];
      if (trigger === ' ' || trigger === '\n') return;
      if (trigger !== '@' && trigger !== '/') continue;
      if (index > 0 && !/\s/.test(source[index - 1])) return;
      const query = source.slice(index + 1, caret);
      if (/\s/.test(query)) return;
      token.value = { source, start: caret - query.length - 1, end: caret, trigger, query };
      return;
    }
  }

  function replaceText(value: string, caret: number, write?: (value: string) => void) {
    const field = editor.value;
    if (write) write(value);
    else text.value = value;
    void nextTick(() => field?.setCaret(caret));
  }

  function consume(write?: (value: string) => void) {
    const entry = inline.value;
    if (!entry) return false;
    dismiss();
    replaceText(entry.source.slice(0, entry.start) + entry.source.slice(entry.end), entry.start, write);
    return true;
  }

  function command(id: string) {
    const action = commands.value?.find(item => item.id === id);
    if (!action || !inline.value) return;
    consume();
    action.run();
  }

  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) {
      if (inline.value && event.key === 'Enter' && !event.shiftKey) event.preventDefault();
      if (!['Shift', 'Control', 'Meta', 'Alt'].includes(event.key)) dismiss();
      return;
    }
    if (inline.value) {
      if (event.key === 'Escape') event.preventDefault();
      else if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab'].includes(event.key)) {
        picker.value?.navigate(event);
        return;
      }
    }
    if (!['ArrowDown', 'ArrowUp'].includes(event.key)) {
      if (['Escape', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'Enter'].includes(event.key)) dismiss();
      return;
    }
    if (!options.canRecall() || window.getSelection()?.isCollapsed === false) return dismiss();
    if (history && text.value !== history.messages[history.index]) return dismiss();
    if (!history) {
      if (text.value || event.key !== 'ArrowUp') return;
      // 只快照已加载的文字片段，避免历史换版影响本次翻阅，也不保留整轮和图片。
      const pending: string[][] = [];
      for (const turn of options.turns()) {
        for (const item of turn.items) {
          if (item.contentSource === 'desktop-summary') continue;
          if (item.type === 'userMessage') {
            const parts = userMessageText(item);
            if (parts.length) pending.push(parts);
          } else if (item.type === 'functionCallOutput') {
            const request = chatCreationRequestText(item);
            if (request) pending.push([request]);
          }
        }
      }
      history = { pending, messages: [], index: -1 };
    }
    const { pending, messages } = history;
    const next = history.index + (event.key === 'ArrowUp' ? 1 : -1);
    // 从最近一条开始，只有越过已读边界才解析更早的问答和引用。
    while (next === messages.length && pending.length) {
      const message = pending.pop()!.map(questionReplyText).join('\n');
      const body = splitDraftContext(message).text;
      if (body.trim()) messages.push(body);
    }
    if (!messages.length) {
      history = undefined;
      return;
    }
    event.preventDefault();
    history.index = Math.min(next, messages.length - 1);
    const value = messages[history.index] || '';
    if (!value) history = undefined;
    replaceText(value, value.length);
  }
  return { inline, commands, dismiss, input, consume, command, keydown };
}
