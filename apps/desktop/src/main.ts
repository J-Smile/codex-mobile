import QRCode from 'qrcode';
import { createApp, h, nextTick, ref } from 'vue';
import UsagePanel from '../../mobile/src/features/usage/UsagePanel.vue';
import type { RequestOptions } from '../../mobile/src/api';
import { request, type Status, type RelayPairing } from './api';
import './style.css';

const savedTheme = localStorage.getItem('codex-mobile-desktop-theme');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
document.documentElement.dataset.theme = savedTheme || (systemTheme.matches ? 'dark' : 'light');
document.querySelector('#app')!.innerHTML = `
  <header class="desktop-toolbar" aria-label="客户端工具栏" data-tauri-drag-region="true">
    <div class="workspace-switch" role="group" aria-label="选择电脑">
      <button id="workspace-local" class="nav-button active" type="button" aria-pressed="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg><span>本机</span><small>直接连接</small></button>
      <button id="workspace-remote" class="nav-button" type="button" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M7 18a5 5 0 0 1-1-10 6 6 0 0 1 11-2 6 6 0 0 1 1 12H7Z"/></svg><span>其他电脑</span></button>
    </div>
    <p id="workspace-feedback" class="workspace-feedback" role="status" aria-live="polite"></p>
    <nav aria-label="客户端功能">
      <button id="open-chat" class="nav-button" type="button" hidden><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m14 6-6 6 6 6"/></svg>返回聊天</button>
      <button id="open-home" class="nav-button" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m10 14 4-4m-6 6-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 10a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-1 1"/></svg>手机连接</button>
      <button id="open-usage" class="nav-button" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M4 20h16M6 16V9m6 7V4m6 12v-5"/></svg>本机用量</button>
      <button id="open-settings" class="nav-button" type="button"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M3 7h3m6 0h9M3 17h10m6 0h2"/><circle cx="9" cy="7" r="3"/><circle cx="16" cy="17" r="3"/></svg>设置</button>
    </nav>
    <div id="window-controls" class="window-controls" role="group" aria-label="窗口操作" hidden>
      <button id="window-minimize" type="button" aria-label="最小化" title="最小化"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 8h10"/></svg></button>
      <button id="window-maximize" type="button" aria-label="最大化" title="最大化"><svg viewBox="0 0 16 16" aria-hidden="true"><rect class="maximize-symbol" x="3.5" y="3.5" width="9" height="9"/><path class="restore-symbol" d="M5.5 5.5v-3h8v8h-3m-8-5h8v8h-8Z"/></svg></button>
      <button id="window-close" type="button" aria-label="关闭窗口" title="关闭窗口，连接服务继续运行"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 3.5 9 9m0-9-9 9"/></svg></button>
    </div>
  </header>
  <main class="workspace">
    <section id="chat-page" class="content-page" aria-labelledby="workspace-title">
      <h1 id="workspace-title" tabindex="-1">正在打开本机聊天</h1>
      <p class="workspace-intro">直接连接这台电脑上的 Codex。</p>
    </section>
    <div id="connection-page" class="content-page" hidden>
      <p class="connection-summary" role="status"><span id="connection-dot" class="status-dot" aria-hidden="true"></span><span id="connection-summary">正在读取…</span></p>
      <section id="relay-access" class="relay-access" aria-labelledby="connect-title" data-feedback>
        <div class="connect-copy">
          <h1 id="connect-title" tabindex="-1">手机绑定</h1>
          <p id="connect-description" class="connect-description">正在读取连接配置…</p>
          <div class="connect-actions"><button id="link-phone" class="primary-button" type="button" disabled>添加手机</button><button id="copy-relay" class="quiet-button" type="button" hidden>复制连接链接</button></div>
          <p id="invite-hint" class="hint" hidden>手机网页 <strong id="mobile-address"></strong></p>
        </div>
        <div class="connection-stage">
          <div id="pair-art" class="pair-art" aria-hidden="true"><span class="phone-symbol"></span></div>
          <div id="relay-invite" class="relay-invite" hidden><canvas id="relay-qr" width="240" height="240" role="img" aria-label="电脑连接二维码"></canvas></div>
        </div>
        <p id="notice" class="notice" role="status" hidden></p>
      </section>
      <section class="phones-section" aria-labelledby="phones-title" data-feedback>
        <div class="section-heading"><h2 id="phones-title">已配对手机</h2><span id="phone-count" class="phone-count"></span></div>
        <div id="relay-no-phones" class="phones-empty"><span class="phone-symbol" aria-hidden="true"></span><p><strong>暂无已配对手机</strong></p></div>
        <div id="relay-phones"></div>
      </section>
      <section id="connection-issues" class="connection-issues" aria-label="连接提示" hidden>
        <div id="service-issue" class="status-cell" data-feedback hidden><div class="status-row"><div class="status-copy"><h3>连接服务</h3><p id="service-state" role="status"></p></div><button id="toggle-service" class="secondary-button" disabled>启动服务</button></div><p id="service-error" class="error-text" role="alert" hidden></p></div>
        <div id="sync-issue" class="status-cell" data-feedback hidden><div class="status-row"><div class="status-copy"><h3>Codex 连接</h3><p id="sync-state" role="status"></p></div><div id="sync-actions" hidden><button id="retry-sync" class="secondary-button" disabled>重新连接</button></div></div><p id="sync-error" class="error-text" role="alert" hidden></p></div>
        <div id="relay-issue" class="status-cell" hidden><div class="status-copy"><h3>手机网页</h3><p id="relay-state" role="status"></p></div></div>
      </section>
      <p id="background-hint" class="footer-note" hidden>关闭窗口后，连接服务继续运行。</p>
    </div>
    <div id="usage-page" class="desktop-usage" hidden></div>
    <section id="settings-page" class="settings-page" aria-labelledby="settings-title" hidden>
      <aside class="settings-sidebar">
        <h1 id="settings-title" tabindex="-1">设置</h1>
        <nav class="settings-navigation" aria-label="设置分类">
          <button type="button" data-setting="remote" aria-current="page" aria-controls="settings-remote"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m10 14 4-4m-6 6-1 1a4 4 0 0 1-6-6l4-4a4 4 0 0 1 6 0m2 10a4 4 0 0 0 6 0l4-4a4 4 0 0 0-6-6l-1 1"/></svg><span>远程访问</span></button>
          <button type="button" data-setting="general" aria-controls="settings-general"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 7h3m6 0h9M3 17h10m6 0h2"/><circle cx="9" cy="7" r="3"/><circle cx="16" cy="17" r="3"/></svg><span>通用</span></button>
          <button type="button" data-setting="appearance" aria-controls="settings-appearance"><svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><path d="M12 4v16"/></svg><span>外观</span></button>
          <button type="button" data-setting="updates" aria-controls="settings-updates"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 10a7 7 0 1 0 0 5M19 4v6h-6"/></svg><span>软件更新</span></button>
        </nav>
        <p class="settings-scope">Codex Mobile<span>应用偏好保存在这台电脑</span></p>
      </aside>
      <div class="settings-content">
        <section id="settings-remote" class="settings-panel" aria-labelledby="connection-settings-title">
          <header class="settings-heading"><h2 id="connection-settings-title">远程访问</h2><p>让手机和其他电脑访问这台电脑上的 Codex。</p></header>
          <form id="relay-form" class="relay-form" data-feedback>
            <div class="settings-group">
              <div class="settings-field"><div><label for="relay-name">电脑名称</label><p class="hint">在其他设备上辨认这台电脑</p></div><input id="relay-name" type="text" maxlength="48" placeholder="Codex 电脑" autocomplete="off"></div>
              <div class="settings-field"><div><label for="relay-url">云连接地址</label><p class="hint">手机访问的网页地址</p></div><div><input id="relay-url" type="url" placeholder="https://mobile.example.com" autocomplete="off" spellcheck="false" aria-describedby="relay-url-hint"><p id="relay-url-hint" class="hint">本机聊天无需配置。清空并保存可关闭云连接。</p></div></div>
            </div>
            <button id="save-relay" class="primary-button" type="submit" disabled>保存连接</button>
          </form>
        </section>
        <section id="settings-general" class="settings-panel" aria-labelledby="general-title" hidden>
          <header class="settings-heading"><h2 id="general-title">通用</h2><p>设置 Codex Mobile 在这台电脑上的启动方式。</p></header>
          <div class="settings-group" data-feedback><label class="startup-row" for="launch-on-login"><span><strong id="startup-title">登录时启动</strong><span class="hint">登录电脑后自动启动 Codex Mobile。</span><span id="startup-hint" class="hint" hidden></span></span><span class="startup-switch"><input id="launch-on-login" type="checkbox" role="switch" aria-labelledby="startup-title" aria-describedby="startup-hint" disabled><span class="startup-track" aria-hidden="true"></span></span></label></div>
        </section>
        <section id="settings-appearance" class="settings-panel" aria-labelledby="appearance-title" hidden>
          <header class="settings-heading"><h2 id="appearance-title">外观</h2><p>选择这台电脑上 Codex Mobile 的显示方式。</p></header>
          <div id="theme-preferences" class="settings-group" data-feedback>
            <fieldset class="theme-options"><legend>主题</legend><div class="theme-choices">
              ${[['light', '浅色', '明亮的阅读界面'], ['dark', '深色', '柔和的深色界面'], ['system', '跟随系统', '随系统外观切换']].map(([value, label, description]) => `
                <label class="theme-choice">
                  <input type="radio" name="theme" value="${value}" aria-label="${label}" ${value === 'system' ? 'checked' : ''}>
                  <span class="theme-swatch"><span class="theme-preview-pair" aria-hidden="true">${(value === 'system' ? ['light', 'dark'] : [value]).map(mode => `<span class="theme-preview theme-preview-${mode}"><span class="theme-preview-sidebar"><i></i><i></i><i></i><i></i></span><span class="theme-preview-chat"><span class="theme-preview-bubble"></span><span class="theme-preview-lines"><i></i><i></i><i></i></span><span class="theme-preview-composer"></span></span></span>`).join('')}</span></span>
                  <span class="theme-choice-name">${label}<span class="theme-radio" aria-hidden="true"></span></span><span class="theme-choice-description">${description}</span>
                </label>`).join('')}
            </div></fieldset>
            <div class="theme-footnote"><p>跟随系统时，界面会随系统的浅色或深色设置切换。</p><span id="theme-current" role="status">当前：跟随系统</span></div>
          </div>
        </section>
        <section id="settings-updates" class="settings-panel" aria-labelledby="updates-title" hidden>
          <header class="settings-heading"><h2 id="updates-title">软件更新</h2><p>查看版本并检查可用更新。</p></header>
          <div class="settings-group update-main" data-feedback>
            <div class="update-identity"><img src="/icon.svg" alt=""><div><h3>Codex Mobile</h3><span id="version" class="version"></span></div></div>
            <p id="update-status" class="hint" role="status">正在读取版本信息…</p><div class="inline-actions"><button id="check-update" class="secondary-button" type="button" disabled>检查更新</button><button id="apply-update" class="primary-button" type="button" hidden>安装并重启</button></div><details id="release-preview" hidden><summary><span id="release-title">更新内容</span></summary><div class="details-body"><p id="release-date" class="hint"></p><div id="release-notes" class="release-notes"></div><button id="release-page" class="quiet-button" type="button">在 GitHub 查看版本</button></div></details>
          </div>
        </section>
      </div>
    </section>
  </main>
  <dialog id="restart-reminder" aria-labelledby="reminder-title" aria-describedby="reminder-copy"><span class="monitor-symbol" aria-hidden="true"></span><h2 id="reminder-title">重开一次 Codex</h2><p id="reminder-copy">请在当前任务结束后，正常重开一次 Codex。以后 Codex 和 Mobile 可按任意顺序打开。</p><form method="dialog"><button class="primary-button" autofocus>知道了</button></form></dialog>`;

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const field = (id: string) => element<HTMLInputElement>(id);
const reminder = element<HTMLDialogElement>('restart-reminder');
const reminderKey = 'codex-mobile-desktop-restart-notice';
const pairedDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
let state: Status | undefined;
let relayPairing: RelayPairing | undefined;
let inviteVisible = false;
let invitedPhoneCount = 0;
let phoneRows = '';
let confirmPhone = '';
let busy = false;
let startupEnabled: boolean | undefined;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function feedback(text: string, error = false) {
  const changed = element('notice').textContent !== text;
  element('notice').textContent = text;
  element('notice').hidden = !text;
  element('notice').classList.toggle('error-text', error);
  if (text && changed) {
    element('notice').getAnimations().forEach(animation => animation.cancel());
    element('notice').animate([{ opacity: .35, transform: reducedMotion.matches ? 'none' : 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: reducedMotion.matches ? 100 : 200, easing: 'cubic-bezier(.16,1,.3,1)' });
  }
  if (error) element('notice').scrollIntoView({ block: 'nearest', behavior: 'instant' });
}
function errorMessage(error: unknown) {
  if (typeof error === 'object' && error && 'message' in error) return String(error.message);
  return typeof error === 'string' ? error : '操作未完成，请重试。';
}
function statusText(id: string, text: string) {
  const output = element(id);
  if (output.textContent !== text) output.textContent = text;
}
function render() {
  if (!state) return;
  const running = state.service.running;
  const synced = state.sync.state === 'connected';
  const partial = state.sync.state === 'partial';
  const launching = state.sync.state === 'connecting';
  const restartRequired = state.sync.restartRequired === true;
  const syncError = !restartRequired && state.sync.state === 'error' ? state.sync.message : '';
  const syncLabel = restartRequired ? '等待 Codex 重开' : launching ? '正在连接…' : synced ? '已连接' : partial ? '图片和队列待接入' : '等待 Codex 连接';
  statusText('service-state', running ? '正在运行' : state.service.error ? '启动失败' : '已停止');
  element('service-issue').hidden = running;
  element('sync-issue').hidden = !running || synced;
  element('background-hint').hidden = !running;
  statusText('sync-state', state.sync.state === 'history-only' || partial ? state.sync.message : syncError ? '未连接' : syncLabel);
  button('retry-sync').textContent = restartRequired ? '查看提醒' : '重新连接';
  element('sync-error').hidden = !syncError;
  statusText('sync-error', syncError);
  element('service-error').hidden = !state.service.error;
  element('service-error').textContent = state.service.error || '';
  element('version').textContent = `v${state.version}`;
  const settings = state.updateSettings;
  const mode = settings.mode === 'source' ? '当前为源码运行。发布安装包后可使用自动升级。' : settings.mode === 'paused' ? '自动升级已暂停，可手动检查更新。' : '自动检查正式版本。';
  statusText('update-status', state.update.message || mode);
  if (state.update.phase === 'checking' && button('check-update').getAttribute('aria-busy') === 'true') feedback(state.update.message);
  element('update-status').classList.toggle('error-text', state.update.phase === 'error');
  element('release-preview').hidden = !state.release;
  if (state.release) {
    element('release-title').textContent = 'v' + state.release.version + ' 更新内容';
    element('release-notes').textContent = state.release.notes || '该版本未提供更新说明。';
    element('release-date').textContent = state.release.publishedAt ? '发布于 ' + new Date(state.release.publishedAt).toLocaleDateString() : '';
    element('release-date').hidden = !state.release.publishedAt;
  }
  button('apply-update').textContent = state.update.version ? '安装 v' + state.update.version + ' 并重启' : '安装并重启';
  button('toggle-service').disabled = busy || launching;
  element('sync-actions').hidden = !running || synced || launching;
  button('retry-sync').disabled = busy || launching;
  button('check-update').disabled = busy || settings.mode === 'source' || state.update.phase === 'checking' || state.update.phase === 'applying';
  button('apply-update').hidden = state.update.phase !== 'ready';
  button('apply-update').disabled = busy;
  field('launch-on-login').disabled = busy || startupEnabled === undefined;
  if (!busy) field('launch-on-login').checked = startupEnabled === true;
  if (restartRequired && !busy && !reminder.open && !localStorage.getItem(reminderKey)) {
    void showPage('home').then(() => { if (!reminder.open) reminder.showModal(); });
  }
  const relay = state.relay;
  statusText('relay-state', ({
    disabled: '未启用', stopped: '等待启动服务', unlinked: '待手机扫码', connecting: '连接中…', online: '已连接',
    offline: '暂未连接，正在重连',
  })[relay.state]);
  const relayIssue = !!relay.url && ['connecting', 'offline', 'stopped'].includes(relay.state);
  element('relay-issue').hidden = !relayIssue;
  element('connection-issues').hidden = running && synced && !relayIssue;
  const ready = running && synced;
  element('connection-dot').classList.toggle('connected', ready);
  statusText('connection-summary', !running ? '本机连接服务未启动' : !synced ? syncLabel : '本机已连接');
  button('save-relay').disabled = busy;
  for (const id of ['relay-url', 'relay-name']) field(id).disabled = button('save-relay').getAttribute('aria-busy') === 'true';
  const invitation = !!relayPairing && relay.linkExpiresAt === relayPairing.expiresAt && relayPairing.expiresAt > Date.now();
  const restorePairingFocus = inviteVisible && !invitation && document.activeElement === button('copy-relay');
  button('link-phone').textContent = !relay.url ? '设置网页地址' : invitation ? '刷新二维码' : '生成二维码';
  button('link-phone').disabled = busy;
  element('pair-art').hidden = invitation;
  element('invite-hint').hidden = !invitation;
  statusText('connect-description', relay.url ? '用手机网页的「添加电脑」扫描二维码。确认绑定后，本机可使用账号中的其他电脑。' : '需要从其他设备访问本机时，再设置云连接。本机聊天始终直接连接。');
  button('copy-relay').disabled = busy;
  button('copy-relay').hidden = !invitation;
  element('relay-invite').hidden = !invitation;
  if (restorePairingFocus) button('link-phone').focus();
  if (inviteVisible && !invitation && relayPairing && !busy) {
    element('relay-access').append(element('notice'));
    feedback(relay.linkExpiresAt === relayPairing.expiresAt || relayPairing.expiresAt <= Date.now()
      ? '二维码已过期，可重新生成。'
      : relay.phones.length > invitedPhoneCount ? '手机配对成功。' : '二维码已失效，可重新生成。');
  }
  inviteVisible = invitation;
  element('relay-no-phones').hidden = relay.phones.length > 0;
  element('phone-count').textContent = `${relay.phones.length} 台`;
  const key = JSON.stringify([relay.phones, confirmPhone, busy]);
  if (phoneRows !== key) {
    phoneRows = key;
    const list = element('relay-phones');
    list.replaceChildren(...relay.phones.map(phone => {
      const row = document.createElement('div');
      row.className = 'phone-row';
      const symbol = document.createElement('span');
      symbol.className = 'phone-symbol';
      symbol.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('p');
      const label = document.createElement('strong');
      label.textContent = phone.name;
      const date = document.createElement('span');
      date.textContent = pairedDate.format(phone.pairedAt) + ' 配对';
      copy.append(label, date);
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'quiet-button';
      revoke.textContent = confirmPhone === phone.id ? '确认撤销' : '撤销';
      revoke.disabled = busy;
      revoke.setAttribute('aria-label', revoke.textContent + ' ' + label.textContent);
      revoke.onclick = () => {
        const index = relay.phones.indexOf(phone);
        if (confirmPhone !== phone.id) {
          confirmPhone = phone.id;
          render();
          element('relay-phones').children[index]?.querySelector('button')?.focus();
          return;
        }
        void run('relay-phones', '正在撤销配对…', async () => {
          state = await request<Status>('revoke_relay_phone', { phone: phone.id });
          confirmPhone = '';
          feedback('配对已撤销。');
        }).then(() => {
          if (document.activeElement !== document.body) return;
          const rows = element('relay-phones').children;
          (rows[Math.min(index, rows.length - 1)]?.querySelector('button') || button('link-phone')).focus();
        });
      };
      const actions = document.createElement('div');
      actions.className = 'inline-actions';
      actions.append(revoke);
      if (confirmPhone === phone.id) {
        const cancel = document.createElement('button');
        cancel.className = 'quiet-button';
        cancel.textContent = '取消';
        cancel.onclick = () => {
          confirmPhone = '';
          render();
          element('relay-phones').children[relay.phones.indexOf(phone)]?.querySelector('button')?.focus();
        };
        actions.append(cancel);
      }
      row.append(symbol, copy, actions);
      return row;
    }));
  }
}
async function refresh(initial = false) {
  state = await request<Status>('status');
  if (initial) {
    field('relay-url').value = state.relay.url;
    field('relay-name').value = state.relay.name;
  }
  render();
  renderWorkspace();
}

let openingWorkspace = false;
let activeWorkspace: 'local' | 'remote' = 'local';
function renderWorkspace() {
  const relayUrl = state?.relay.url;
  document.querySelectorAll<HTMLButtonElement>('.desktop-toolbar .nav-button').forEach(button => { button.disabled = openingWorkspace; });
  element('workspace-feedback').title = element('workspace-feedback').textContent || '';
  document.querySelector('.workspace-switch')!.setAttribute('aria-busy', String(openingWorkspace));
  button('workspace-local').title = '直接连接本机，不经过云端中转';
  button('workspace-remote').title = relayUrl ? '连接 ' + new URL(relayUrl).host : '手机绑定本机后同步其他电脑';
  for (const target of ['local', 'remote'] as const) {
    button('workspace-' + target).classList.toggle('active', activeWorkspace === target);
    button('workspace-' + target).setAttribute('aria-pressed', String(activeWorkspace === target));
  }
}

async function openWorkspace(target: 'local' | 'remote') {
  if (target === 'remote' && !state?.relay.url) {
    await showPage('settings');
    selectSettings('remote');
    field('relay-url').focus();
    return;
  }
  if (openingWorkspace) return;
  const feedback = element('workspace-feedback');
  openingWorkspace = true;
  feedback.classList.remove('error-text');
  feedback.textContent = target === 'local' ? '正在连接本机…' : '正在打开远程电脑…';
  renderWorkspace();
  try {
    await request('open_workspace', { target, theme: currentTheme() });
    activeWorkspace = target;
    renderPage('chat');
    feedback.textContent = '';
  } catch (error) {
    feedback.classList.add('error-text');
    feedback.textContent = errorMessage(error);
    if (target === 'remote') {
      await request('hide_workspace');
      renderPage('home');
      element('relay-access').append(element('notice'));
      element('notice').textContent = errorMessage(error);
      element('notice').hidden = false;
      element('notice').classList.add('error-text');
    }
  } finally {
    openingWorkspace = false;
    renderWorkspace();
  }
}
async function run(id: string, message: string, action: () => Promise<void>) {
  if (busy) return;
  const trigger = element(id);
  const hadFocus = document.activeElement === trigger;
  busy = true;
  trigger.setAttribute('aria-busy', 'true');
  trigger.closest('[data-feedback]')?.append(element('notice'));
  feedback(message);render();
  try { await action(); } catch (error) { feedback(errorMessage(error), true); }
  finally {
    busy = false;
    trigger.removeAttribute('aria-busy');
    render();
    if (hadFocus && document.activeElement === document.body && trigger.getClientRects().length) trigger.focus();
  }
}
const on = (id: string, message: string, action: () => Promise<void>) => button(id).addEventListener('click', () => { void run(id, message, action); });
const usageVisible = ref(false);
async function readUsage<T>(url: string, options: RequestOptions = {}): Promise<T> {
  if (options.signal?.aborted) throw options.signal.reason;
  const target = new URL(url, 'http://localhost');
  const result = await request<T>('read_usage', {
    period: target.searchParams.get('period'), timeZone: target.searchParams.get('timeZone'),
    threads: target.pathname === '/api/usage/threads',
    threadId: target.pathname.startsWith('/api/threads/') ? decodeURIComponent(target.pathname.split('/')[3]!) : null,
    search: target.searchParams.get('search'), cursor: target.searchParams.get('cursor'), date: target.searchParams.get('date'),
  }).catch(failure => { throw new Error(errorMessage(failure)); });
  if (options.signal?.aborted) throw options.signal.reason;
  return result;
}
let usageMounted = false;
function renderPage(page: 'chat' | 'home' | 'usage' | 'settings') {
  element('chat-page').hidden = page !== 'chat';
  if (page === 'chat') renderWorkspace();
  element('connection-page').hidden = page !== 'home';
  element('settings-page').hidden = page !== 'settings';
  element('usage-page').hidden = page !== 'usage';
  usageVisible.value = page === 'usage';
  button('open-chat').hidden = page === 'chat';
  if (usageVisible.value && !usageMounted) {
    createApp({ render: () => h(UsagePanel, { visible: usageVisible.value, embedded: true, request: readUsage }) }).mount(element('usage-page'));
    usageMounted = true;
  }
  for (const name of ['chat', 'home', 'usage', 'settings']) {
    const target = button('open-' + name);
    target.classList.toggle('active', name === page);
    if (name === page) target.setAttribute('aria-current', 'page');
    else target.removeAttribute('aria-current');
  }
  if (page === 'usage') void nextTick(() => {
    const heading = element('usage-page').querySelector('h1')!;
    heading.tabIndex = -1;
    heading.focus();
  });
  else if (page !== 'chat') element(page === 'settings' ? 'settings-title' : 'connect-title').focus();
}
async function showPage(page: 'chat' | 'home' | 'usage' | 'settings') {
  if (page === 'chat') return openWorkspace(activeWorkspace);
  if (openingWorkspace) return;
  openingWorkspace = true;
  renderWorkspace();
  try {
    await request('hide_workspace');
    renderPage(page);
    element('workspace-feedback').textContent = '';
  } catch (error) {
    element('workspace-feedback').classList.add('error-text');
    element('workspace-feedback').textContent = errorMessage(error);
  } finally {
    openingWorkspace = false;
    renderWorkspace();
  }
}
function selectSettings(section: string) {
  for (const item of document.querySelectorAll<HTMLButtonElement>('[data-setting]')) {
    if (item.dataset.setting === section) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  for (const panel of document.querySelectorAll<HTMLElement>('.settings-panel')) panel.hidden = panel.id !== 'settings-' + section;
  element('settings-page').querySelector('.settings-content')!.scrollTop = 0;
}
for (const item of document.querySelectorAll<HTMLButtonElement>('[data-setting]')) {
  item.addEventListener('click', () => selectSettings(item.dataset.setting!));
}
button('open-chat').addEventListener('click', () => { void showPage('chat'); });
button('workspace-local').addEventListener('click', () => { void openWorkspace('local'); });
button('workspace-remote').addEventListener('click', () => { void openWorkspace('remote'); });
button('open-settings').addEventListener('click', () => { void showPage('settings'); });
button('open-home').addEventListener('click', () => { void showPage('home'); });
button('open-usage').addEventListener('click', () => { void showPage('usage'); });
for (const event of ['submit', 'cancel']) {
  reminder.addEventListener(event, () => localStorage.setItem(reminderKey, 'acknowledged'));
}

element('relay-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('save-relay', '正在保存云连接…', async () => {
    state = await request<Status>('configure_relay', {
      url: field('relay-url').value, name: field('relay-name').value,
    });
    field('relay-url').value = state.relay.url;
    field('relay-name').value = state.relay.name;
    relayPairing = undefined;
    feedback(state.relay.url ? '云连接已保存。' : '云连接已关闭。');
  });
});
on('link-phone', '正在打开二维码…', async () => {
  if (!state?.relay.url) {
    await showPage('settings');
    selectSettings('remote');
    field('relay-url').focus();
    feedback('');
    return;
  }
  const invite = await request<RelayPairing>('link_relay_desktop');
  await QRCode.toCanvas(element<HTMLCanvasElement>('relay-qr'), invite.link, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
  relayPairing = invite;
  invitedPhoneCount = state?.relay.phones.length || 0;
  statusText('mobile-address', new URL(invite.link).host);
  await refresh();
  field('relay-url').value = state!.relay.url;
  field('relay-name').value = state!.relay.name;
  feedback('');
});
on('copy-relay', '', async () => {
  if (!relayPairing || state?.relay.linkExpiresAt !== relayPairing.expiresAt || relayPairing.expiresAt <= Date.now()) throw new Error('请重新生成二维码。');
  await navigator.clipboard.writeText(relayPairing.link);
  feedback('连接链接已复制。');
});
on('toggle-service', '正在启动连接服务…', async () => {
  state = await request<Status>('start_service');
  feedback(state.service.running ? '' : '连接服务未启动，请重试。');
});
button('retry-sync').addEventListener('click', () => {
  if (state?.sync.restartRequired) reminder.showModal();
  else void run('retry-sync', '正在重新连接 Codex…', async () => { state = await request<Status>('retry_sync'); feedback(''); });
});
const themeInputs = document.querySelectorAll<HTMLInputElement>('input[name="theme"]');
for (const input of themeInputs) input.checked = input.value === (savedTheme || 'system');
function currentTheme() {
  return document.querySelector<HTMLInputElement>('input[name="theme"]:checked')!.value;
}
function applyTheme() {
  const theme = currentTheme();
  document.documentElement.dataset.theme = theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : theme;
  void request('set_workspace_theme', { theme }).catch(error => {
    element('theme-preferences').append(element('notice'));
    feedback(errorMessage(error), true);
  });
}
function renderThemeChoice() {
  const selected = document.querySelector<HTMLInputElement>('input[name="theme"]:checked')!;
  statusText('theme-current', '当前：' + selected.getAttribute('aria-label'));
}
renderThemeChoice();
for (const input of themeInputs) input.addEventListener('change', () => {
  if (input.value === 'system') localStorage.removeItem('codex-mobile-desktop-theme');
  else localStorage.setItem('codex-mobile-desktop-theme', input.value);
  renderThemeChoice();
  applyTheme();
});
systemTheme.addEventListener('change', applyTheme);
field('launch-on-login').addEventListener('change', () => {
  const enabled = field('launch-on-login').checked;
  void run('launch-on-login','正在保存开机启动设置…',async () => {
    startupEnabled = await request<boolean>('set_autostart',{enabled});
    feedback('');
  });
});
on('check-update','正在检查并准备更新…', async () => { state=await request<Status>('check_update');feedback(state.update.message); });
on('apply-update','正在完成当前请求并切换版本…', async () => { await request('apply_update'); });
on('release-page','', async () => { await request('open_external',{destination:'releases'}); });

if (navigator.userAgent.includes('Windows')) {
  element('window-controls').hidden = false;
  document.documentElement.dataset.customTitlebar = '';
  const updateWindowState = async () => {
    const maximized = await request<boolean>('plugin:window|is_maximized', { label: 'main' });
    button('window-maximize').classList.toggle('is-maximized', maximized);
    button('window-maximize').setAttribute('aria-label', maximized ? '还原窗口' : '最大化');
    button('window-maximize').title = maximized ? '还原窗口' : '最大化';
  };
  for (const [id, command] of [['minimize', 'minimize'], ['maximize', 'toggle_maximize'], ['close', 'close']]) {
    button('window-' + id).addEventListener('click', () => {
      void request('plugin:window|' + command, { label: 'main' }).catch(error => {
        statusText('workspace-feedback', errorMessage(error));
      });
    });
  }
  window.addEventListener('resize', () => { void updateWindowState(); });
  await updateWindowState();
}

try { await refresh(true); }
catch (error) { feedback(errorMessage(error), true); statusText('connection-summary', '无法读取桌面状态'); }
try { startupEnabled = await request<boolean>('get_autostart');render(); }
catch (error) { element('startup-hint').textContent=errorMessage(error);element('startup-hint').hidden=false;element('startup-hint').classList.add('error-text'); }
if (state && !reminder.open) await openWorkspace('local');
setInterval(() => { if ((!busy || button('check-update').getAttribute('aria-busy') === 'true') && !document.hidden) void refresh(!state).catch(error => feedback(errorMessage(error), true)); }, 2500);
