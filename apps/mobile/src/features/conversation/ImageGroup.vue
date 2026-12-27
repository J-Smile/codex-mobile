<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import { ArrowDown, Picture } from '@element-plus/icons-vue';
import CollapseMotion from '../../components/CollapseMotion.vue';
import ItemView from './ItemView.vue';
import type { ThreadItem } from '../../types';
import { useConversationDisclosure } from './useConversationHistory';

const props = defineProps<{ items: ThreadItem[]; threadId: string; theme: 'dark' | 'light' }>();
const id = useId();
const toggle = ref<HTMLButtonElement>();
const choice = useConversationDisclosure(() => JSON.stringify([props.threadId, 'images', props.items[0]?.id]));
const expanded = computed(() => choice.value ?? true);
</script>

<template>
  <section class="activity-group image-group">
    <button ref="toggle" type="button" class="activity-toggle" :data-history-row="'images:' + items.at(-1)!.id" :aria-expanded="expanded" :aria-controls="id"
      @keydown.enter="$event.repeat && !$event.isComposing && $event.keyCode !== 229 && $event.preventDefault()"
      @click="choice = !expanded">
      <Picture aria-hidden="true" /><span>已查看 {{ items.length }} 张图像</span><ArrowDown class="disclosure-icon" :class="{ expanded }" aria-hidden="true" />
    </button>
    <CollapseMotion :id="id" :open="expanded" :focus-target="toggle">
      <div class="activity-items image-group-grid">
        <ItemView v-for="item in items" :key="item.id" :data-history-row="item.id" :item="item" :thread-id="threadId" :theme="theme" />
      </div>
    </CollapseMotion>
  </section>
</template>
