<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { ChevronDown, Trash2, X } from '@lucide/vue';
import NativeSheet from '../../components/NativeSheet.vue';
import type { ImageNote, UploadedImage } from './useImageAttachments';

const props = defineProps<{ src: string; image: UploadedImage }>();
const emit = defineEmits<{ save: [notes: ImageNote[]]; closed: [] }>();
const open = ref(true);
const notes = ref((props.image.notes || []).map(note => ({ ...note })));
const index = ref(0);
const canvas = ref<HTMLButtonElement>();
const list = ref<HTMLElement>();
const active = computed(() => notes.value[index.value]);
const loaded = ref(false);
const failed = ref(false);
function mark(event: MouseEvent) {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const percent = (ratio: number) => Math.min(100, Math.max(0, Math.round(1000 * ratio) / 10));
  const x = event.detail ? percent((event.clientX - bounds.left) / bounds.width) : 50;
  const y = event.detail ? percent((event.clientY - bounds.top) / bounds.height) : 50;
  if (active.value && !active.value.text.trim()) Object.assign(active.value, { x, y });
  else {
    index.value = notes.value.length;
    notes.value.push({ x, y, text: '' });
  }
  void nextTick(focusCurrentNote);
}
function focusCurrentNote() {
  list.value?.querySelector<HTMLInputElement>('.current input')?.focus();
}
async function removeNote(event: MouseEvent) {
  const restoreFocus = event.detail === 0 && event.currentTarget === document.activeElement;
  notes.value.splice(index.value, 1);
  index.value = Math.max(0, index.value - 1);
  if (!restoreFocus) return;
  await nextTick();
  if (!open.value || document.activeElement !== document.body) return;
  if (active.value) focusCurrentNote();
  else if (canvas.value && !canvas.value.disabled) canvas.value.focus();
}
function save() {
  emit('save', notes.value.filter(note => note.text.trim()));
  open.value = false;
}
</script>

<template>
  <NativeSheet :open="open" labelledby="image-notes-title" style="--sheet-width: 820px" @close="open = false" @after-close="emit('closed')">
    <section class="notes">
      <header class="modal-heading"><h2 id="image-notes-title">标注图片</h2><button class="icon-button" type="button" aria-label="取消标注" @click="open = false"><X /></button></header>
      <p v-if="!notes.length">轻点图片，标出想讨论的位置。</p>
      <button ref="canvas" class="canvas" type="button" :disabled="!loaded" aria-label="在图片上添加标注"
        @keydown.enter="$event.repeat && $event.preventDefault()" @click="mark">
        <img :src="src" :alt="image.name" draggable="false" @load="loaded = true" @error="failed = true" />
        <span v-for="(note, i) in notes" :key="i" class="image-marker" aria-hidden="true" :class="{ current: i === index, reverse: note.x > 50 }"
          :data-number="i + 1" :style="{ left: note.x + '%', top: note.y + '%' }" />
      </button>
      <p v-if="failed" role="alert">无法载入图片，请检查附件。</p>
      <div v-if="notes.length" ref="list" class="note-list" role="group" aria-label="图片标注">
        <div v-for="(note, i) in notes" :key="i" class="note" :class="{ current: index === i }">
          <span>{{ i + 1 }}</span>
          <input v-model="note.text" maxlength="300" placeholder="输入短评" :aria-label="'标注 ' + (i + 1) + ' 短评'" @focus="index = i" @keydown.enter="!$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()" />
          <button v-if="index === i" class="icon-button" type="button" aria-label="删除当前标注"
            @keydown.enter="$event.repeat && $event.preventDefault()" @click="removeNote"><Trash2 /></button>
        </div>
      </div>
      <details v-if="active">
        <summary>微调标注 {{ index + 1 }} 的位置<ChevronDown /></summary>
        <div class="coordinates">
          <label>距左 {{ active.x }}%<input type="range" v-model.number="active.x" min="0" max="100" step="0.1" /></label>
          <label>距顶 {{ active.y }}%<input type="range" v-model.number="active.y" min="0" max="100" step="0.1" /></label>
        </div>
      </details>
      <p v-if="notes.length">轻点图片继续添加。发送时保留原图，附上坐标和短评。</p>
      <button type="button" class="primary-button" :disabled="notes.some(note => !note.text.trim())" @click="save">保存到草稿</button>
    </section>
  </NativeSheet>
</template>

<style scoped>
.notes { padding: 0 var(--sheet-inset) max(20px, var(--safe-bottom-visible)); }
.notes p, .coordinates { margin: 4px 0 16px; font-size: 13px; line-height: 1.55; color: var(--muted); }
.canvas { position: relative; display: block; width: fit-content; max-width: 100%; padding: 0; margin: 12px auto 20px; border: none; border-radius: 12px; background: var(--panel); cursor: crosshair; }
.canvas img { display: block; max-width: 100%; max-height: 42dvh; width: auto; height: auto; border-radius: inherit; }
.note-list { border-radius: 16px; background: var(--page); padding-inline: 14px 6px; }
.note, .coordinates, summary { display: flex; align-items: center; gap: 12px; }
.note { min-height: 52px; }
.note + .note { border-top: 1px solid var(--border); }
.note span { min-width: 22px; line-height: 22px; text-align: center; color: var(--muted); background: var(--panel); border-radius: 50%; font-weight: 600; font-size: 12px; }
.note.current span { background: #175cd3; color: white; }
.note input { flex: 1; min-height: 44px; min-width: 0; padding: 0; border: 0; background: transparent; color: var(--text); font-size: 16px; outline-offset: 0; }
.note .icon-button { color: var(--muted); }
summary { min-height: 44px; justify-content: space-between; color: var(--muted); font-size: 13px; cursor: pointer; }
summary::-webkit-details-marker { display: none; }
summary svg { width: 16px; }
details[open] summary svg { transform: rotate(180deg); }
.coordinates label { min-width: 0; flex: 1; }
.coordinates input { display: block; width: 100%; height: 44px; }
</style>
