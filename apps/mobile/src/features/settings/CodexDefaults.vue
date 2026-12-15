<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { Monitor } from '@lucide/vue';

interface Defaults { model: string; effort: string }
const props = defineProps<{
  computer: string; offline?: boolean;
  manage: (change: Record<string, unknown>) => Promise<Defaults>;
}>();
const saved = ref<Defaults>();
const model = ref('');
const effort = ref('');
const confirming = ref(false);
const busy = ref(false);
const error = ref('');
const notice = ref('');
const changed = computed(() => model.value.trim() !== saved.value?.model || effort.value !== saved.value?.effort);
const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
async function apply(save: boolean) {
  if (busy.value || props.offline || (save && !confirming.value)) return;
  busy.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await props.manage(save
      ? { action: 'save', model: model.value.trim(), effort: effort.value, before: saved.value, confirm: true }
      : { action: 'list' });
    saved.value = result;
    model.value = result.model;
    effort.value = result.effort;
    confirming.value = false;
    if (save) notice.value = '已保存，重启 ' + props.computer + ' 上的 Codex 后生效。';
  } catch (failure) {
    confirming.value = false;
    error.value = (failure as Error).message || '无法读取或保存 Codex 配置。';
  } finally { busy.value = false; }
}
onMounted(() => apply(false));
</script>

<template>
  <header class="settings-heading"><h2>Codex 配置</h2><p class="machine"><Monitor :size="15" />{{ computer }}</p></header>
  <form v-if="saved" @submit.prevent="confirming = true; notice = ''">
    <fieldset :disabled="busy || offline || confirming">
      <label>默认模型<input v-model="model" maxlength="150" pattern="[a-zA-Z0-9_.:\/\-]*" placeholder="由 Codex 决定" autocomplete="off" spellcheck="false" /></label>
      <label>默认思考强度<select v-model="effort">
        <option value="">由 Codex 决定</option>
        <option v-if="effort && !efforts.includes(effort)" :value="effort">{{ effort }}</option>
        <option v-for="value in efforts" :key="value" :value="value">{{ value }}</option>
      </select></label>
    </fieldset>
    <div v-if="confirming" class="confirm-defaults">
      <strong>修改「{{ computer }}」的默认配置？</strong>
      <p>重启 Codex 后生效。请先等正在执行的任务结束。</p>
      <button type="button" class="secondary-button" :disabled="busy" @click="confirming = false">取消</button>
      <button type="button" class="primary-button" :disabled="busy || offline" @click="apply(true)">确认保存</button>
    </div>
    <button v-else type="submit" class="primary-button" :disabled="busy || offline || !changed">保存</button>
  </form>
  <p v-if="busy" role="status">处理中…</p>
  <p v-if="error" role="alert" class="error-text">{{ error }} <button class="secondary-button" :disabled="offline || busy" @click="apply(false)">重新读取</button></p>
  <p v-else-if="notice && !changed" role="status">{{ notice }}</p>
</template>

<style scoped>
.machine { display: flex; align-items: center; gap: 6px; overflow-wrap: anywhere; }
fieldset { padding: 0; margin: 0 0 24px; border: 0; min-width: 0; }
label { display: grid; grid-template-columns: minmax(116px, 1fr) minmax(0, 2fr); align-items: center; gap: 16px; padding: 18px 0; border-bottom: 1px solid var(--border); font-size: 14px; }
input, select { width: 100%; min-width: 0; background: var(--page); color: var(--text); border-radius: 8px; border: 1px solid var(--border); font: inherit; padding: 9px 12px; }
p { font-size: 13px; line-height: 1.6; margin: 10px 0; }
button + button { margin-left: 10px; }
</style>
