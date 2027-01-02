<script setup lang="ts">
import { onMounted, ref, shallowRef } from 'vue';
import { accountChangeKey, accountPath, readAccount, removeAccountDesktop, type AccountDirectory } from './devices';
import { approveLogin, type LoginConfig } from './login';
import { useBrowserTheme } from '../../browserChrome';

const props = defineProps<{ config: LoginConfig; initialAccount?: Promise<AccountDirectory | undefined> }>();
useBrowserTheme(() => 'pairing');
const account = shallowRef<AccountDirectory>();
const details = shallowRef<{ github: string | null; clients: { id: string; name: string; current: boolean; expiresAt: number }[] }>();
const pendingKey = 'codex-mobile-pending-login';
const flow = ref(new URLSearchParams(location.hash.slice(1)).get('authorize') || sessionStorage.getItem(pendingKey) || '');
if (flow.value) sessionStorage.setItem(pendingKey, flow.value);
const pending = shallowRef<{ kind: 'web' | 'desktop'; name: string }>();
const loading = ref(true);
const busy = ref(false);
const complete = ref(false);
const confirmRemove = ref('');
const failure = ref('');
const oauthError = new URLSearchParams(location.hash.slice(1)).get('error');
if (oauthError) failure.value = ({ expired: '登录已过期，请重新开始。', cancelled: '已取消 GitHub 登录。', linked: 'GitHub 已关联其他账号，不能合并或覆盖。' } as Record<string, string>)[oauthError] || 'GitHub 登录暂未完成，请重试。';
// 回调结果读取后清理地址；未完成的授权编号仅用于当前页面。
history.replaceState(null, '', location.pathname);

async function load(initial = false) {
  account.value = await (initial && props.initialAccount ? props.initialAccount : readAccount());
  if (!account.value) { details.value = undefined; return; }
  const response = await fetch('/relay/account/login', { cache: 'no-store' });
  if (!response.ok) throw new Error('无法读取账号管理信息，请刷新重试。');
  details.value = await response.json();
  if (flow.value) {
    const preview = await fetch('/relay/auth/approve/' + encodeURIComponent(flow.value), { cache: 'no-store' });
    if (!preview.ok) { clearFlow(); throw new Error('登录请求已过期或取消，请回到发起设备重试。'); }
    pending.value = await preview.json();
  }
}

async function act(action: () => Promise<void>) {
  if (busy.value) return;
  busy.value = true; failure.value = '';
  try { await action(); } catch (error) { failure.value = (error as Error).message; }
  finally { busy.value = false; }
}

function authorize() {
  void act(async () => {
    const result = await approveLogin(flow.value);
    clearFlow();
    if (result.redirect) { location.replace(result.redirect); return; }
    complete.value = true;
    await load();
  });
}

function clearFlow() {
  flow.value = ''; pending.value = undefined; sessionStorage.removeItem(pendingKey);
}

function cancel() {
  void act(async () => {
    const response = await fetch('/relay/auth/approve/' + encodeURIComponent(flow.value), { method: 'DELETE' });
    if (!response.ok) throw new Error('取消失败，请返回发起设备确认登录状态。');
    clearFlow();
  });
}

function signOut() {
  void act(async () => {
    const response = await fetch(accountPath, { method: 'DELETE' });
    if (!response.ok) throw new Error('退出失败，请重试。');
    account.value = undefined; details.value = undefined; pending.value = undefined; complete.value = false;
    localStorage.setItem(accountChangeKey, crypto.randomUUID());
  });
}

function linkGithub() {
  void act(async () => {
    const response = await fetch('/relay/auth/github/link', { method: 'POST', redirect: 'error' });
    if (!response.ok) throw new Error('无法开始关联，请重新登录旧账号后重试。');
    const result = await response.json() as { url: string };
    location.assign(result.url);
  });
}

function revoke(id: string) {
  void act(async () => {
    const response = await fetch('/relay/account/clients/' + encodeURIComponent(id), { method: 'DELETE' });
    if (!response.ok) throw new Error('无法退出此设备，请重试。');
    await load();
  });
}

function removeDesktop(id: string) {
  void act(async () => { await removeAccountDesktop(id); confirmRemove.value = ''; await load(); });
}

onMounted(async () => {
  try { await load(true); } catch (error) { failure.value = (error as Error).message; }
  finally { loading.value = false; }
});
</script>

<template>
  <main class="login-screen account-screen">
    <section class="login-card account-card" :aria-busy="busy || loading">
      <header><img src="/icon.svg" width="36" height="36" alt="" /><h1>{{ account ? '账号管理' : '登录 Codex Mobile' }}</h1><p class="muted">{{ account?.name || '使用 GitHub 登录，首次登录自动创建账号。' }}</p></header>
      <p v-if="loading" role="status">正在读取账号…</p>
      <p v-if="failure" class="error-text" role="alert">{{ failure }}</p>
      <template v-if="!loading && !account">
        <a v-if="config.githubEnabled" class="primary-button account-action" :href="config.loginOrigin + '/relay/auth/github/start' + (flow ? '?flow=' + encodeURIComponent(flow) : '')">使用 GitHub 登录</a>
        <p v-else class="muted">站点尚未配置 GitHub 登录，请联系部署者完成配置。</p>
        <a class="text-button account-action" :href="config.loginOrigin + '/relay/auth/migration'">迁移已有账号</a>
        <p class="muted account-note">已有电脑和聊天会保留。先验证旧账号，再关联 GitHub。</p>
      </template>
      <template v-else-if="account">
        <section v-if="pending" class="account-section">
          <h2>{{ pending.kind === 'desktop' ? '登录电脑并开启远程访问' : '继续登录' }}</h2>
          <p>{{ pending.name }}</p>
          <p v-if="pending.kind === 'desktop'" class="muted">同账号的电脑和手机可访问这台电脑的对话与文件，请核对电脑名称。</p>
          <button class="primary-button" :disabled="busy" @click="authorize">{{ pending.kind === 'desktop' ? '确认登录并开启远程访问' : '继续' }}</button>
          <button class="text-button" :disabled="busy" @click="cancel">取消</button>
        </section>
        <p v-if="complete" role="status">电脑已登录，请返回 Codex Mobile 客户端。</p>
        <a class="primary-button account-action" :href="config.webOrigin + '/relay/auth/web'">进入工作区</a>
        <section class="account-section">
          <h2>登录方式</h2>
          <p v-if="details?.github">GitHub · {{ details.github }}</p>
          <button v-else-if="config.githubEnabled" class="secondary-button" :disabled="busy" @click="linkGithub">关联 GitHub，保留此账号</button>
        </section>
        <section v-if="details" class="account-section">
          <h2>登录设备</h2>
          <div v-for="client in details.clients" :key="client.id" class="account-row">
            <span>{{ client.name }}<small>{{ client.current ? '当前设备' : '有效至 ' + new Date(client.expiresAt).toLocaleDateString() }}</small></span>
            <button class="text-button" :disabled="busy" @click="client.current ? signOut() : revoke(client.id)">{{ client.current ? '退出账号' : '退出此设备' }}</button>
          </div>
        </section>
        <section class="account-section">
          <h2>电脑</h2>
          <p v-if="!account.desktops.length" class="muted">在电脑客户端设置中登录账号，即可添加电脑。</p>
          <div v-for="desktop in account.desktops" :key="desktop.id" class="account-computer">
            <div class="account-row"><span>{{ desktop.name }}<small>{{ desktop.online ? '在线' : '离线' }} · {{ desktop.publicKey ? '已开启远程访问' : '未开启远程访问' }}</small></span><button class="text-button" :disabled="busy" @click="confirmRemove = desktop.id">移除</button></div>
            <div v-if="confirmRemove === desktop.id"><p class="muted">移除后，所有设备将断开这台电脑，电脑上的聊天和文件保留。</p><button class="text-button" :disabled="busy" @click="removeDesktop(desktop.id)">确认移除</button><button class="text-button" :disabled="busy" @click="confirmRemove = ''">取消</button></div>
          </div>
        </section>
        <button class="text-button" :disabled="busy" @click="signOut">退出当前设备</button>
      </template>
    </section>
  </main>
</template>

<style scoped>
.account-screen { overflow: auto; background: var(--sidebar); padding: max(24px, var(--safe-top)) max(20px, var(--safe-right)) max(24px, var(--safe-bottom)) max(20px, var(--safe-left)); }
.account-card {
  display: grid; gap: 20px; width: min(100%, 560px); min-width: 0; margin: auto;
  padding: clamp(20px, 5vw, 36px); border-radius: 16px; background: var(--raised); box-shadow: var(--composer-shadow);
}
@media (max-width: 520px) {
  .account-screen, .account-card { background: var(--page); }
  .account-card { padding: 0; box-shadow: none; }
}
h1 { margin: 14px 0 8px; font-size: 28px; } h2 { font-size: 16px; margin: 0 0 12px; }
p { line-height: 1.6; overflow-wrap: anywhere; } .account-note { font-size: 13px; }
.account-action { display: flex; justify-content: center; align-items: center; min-height: 44px; text-decoration: none; }
.account-section { border-top: 1px solid var(--hairline); padding-top: 20px; }
.account-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding-block: 8px; }
.account-row span { min-width: 0; overflow-wrap: anywhere; } .account-row small { display: block; color: var(--muted); margin-top: 5px; }
.account-row button { flex-shrink: 0; min-height: 44px; color: var(--control); } .account-computer + .account-computer { border-top: 1px solid var(--border); }
</style>
