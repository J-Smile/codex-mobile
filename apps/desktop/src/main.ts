import QRCode from 'qrcode';
import { createApp, h, nextTick, ref, render as renderIcon } from 'vue';
import { ToolbarButton, ToolbarRoot } from 'reka-ui';
import { ChartNoAxesColumn, ChevronLeft, Globe, Monitor, RefreshCw, SlidersHorizontal, Smartphone, SunMoon } from '@lucide/vue';
import UsagePanel from '../../mobile/src/features/usage/UsagePanel.vue';
import type { RequestOptions } from '../../mobile/src/api';
import { request, type Status, type RelayPairing } from './api';
import './style.css';
import '../../../shared/dopamine.css';

const savedTheme = localStorage.getItem('codex-mobile-desktop-theme');
const systemTheme = matchMedia('(prefers-color-scheme: dark)');
document.querySelector('#app')!.insertAdjacentHTML('beforeend', `
  <section id="management" class="management" hidden>
  <p id="workspace-feedback" class="workspace-feedback" tabindex="0" role="status" aria-live="polite"></p>
  <main class="workspace">
    <section id="settings-page" class="settings-page" aria-labelledby="settings-title" hidden>
      <aside class="settings-sidebar">
        <header class="management-toolbar" aria-label="客户端设置">
          <button id="open-chat" class="nav-button" type="button" aria-label="返回聊天"><span id="back-icon"></span>返回聊天</button>
        </header>
        <h1 id="settings-title" tabindex="-1">设置</h1>
        <div id="settings-tools"></div>
      </aside>
      <div class="settings-content">
    <div id="connection-page" class="settings-panel" hidden>
      <p class="connection-summary" role="status"><span id="connection-dot" class="status-dot" aria-hidden="true"></span><span id="connection-summary" tabindex="-1">正在读取…</span></p>
      <section class="phones-section" aria-labelledby="account-title" data-feedback>
        <h2 id="account-title">云账号</h2>
        <p class="hint">登录后可访问同账号的电脑。确认开启远程访问后，电脑和手机也能访问本机。</p>
        <div class="connect-actions"><button id="login-account" class="primary-button" type="button">使用 GitHub 登录</button><button id="cancel-account-login" class="quiet-button" type="button" hidden>取消登录</button><button id="logout-account" class="quiet-button" type="button" hidden>退出账号并关闭远程访问</button></div>
        <p id="account-login-state" class="hint" role="status"></p>
        <canvas id="account-login-qr" width="200" height="200" role="img" aria-label="扫描以批准此电脑登录" hidden></canvas>
      </section>
      <section id="relay-access" class="relay-access" aria-labelledby="connect-title" data-feedback>
        <div class="connect-copy">
          <h1 id="connect-title" tabindex="-1">备用扫码连接</h1>
          <p id="connect-description" class="connect-description">正在读取连接配置…</p>
          <div class="connect-actions"><button id="link-phone" class="primary-button" type="button" disabled>添加手机</button><button id="copy-relay" class="quiet-button" type="button" hidden>复制连接链接</button></div>
          <p id="invite-hint" class="hint" hidden>手机网页 <strong id="mobile-address"></strong></p>
          <p id="invite-result" class="hint" role="status" hidden></p>
        </div>
        <div class="connection-stage">
          <div id="pair-art" class="pair-art" aria-hidden="true"><span class="phone-symbol"></span></div>
          <div id="relay-invite" class="relay-invite" hidden><canvas id="relay-qr" width="240" height="240" role="img" aria-label="电脑连接二维码"></canvas></div>
        </div>
        <p id="notice" class="notice" role="status" hidden></p>
      </section>
      <section class="phones-section" aria-labelledby="phones-title" data-feedback>
        <div class="section-heading"><h2 id="phones-title" tabindex="-1">已配对手机</h2><span id="phone-count" class="phone-count"></span></div>
        <div id="relay-no-phones" class="phones-empty" hidden><span class="phone-symbol" aria-hidden="true"></span><p><strong>暂无已配对手机</strong></p></div>
        <div id="relay-phones"></div>
      </section>
      <section id="connection-issues" class="connection-issues" aria-label="连接提示" hidden>
        <div id="service-issue" class="status-cell" data-feedback hidden><div class="status-row"><div class="status-copy"><h3>连接服务</h3><p id="service-state" role="status"></p></div><button id="toggle-service" class="secondary-button" disabled>启动服务</button></div><p id="service-error" class="error-text" role="alert" hidden></p></div>
        <div id="sync-issue" class="status-cell" data-feedback hidden>
          <div class="status-row">
            <div class="status-copy">
              <h3>Codex 连接</h3>
              <p id="sync-state" role="status"></p>
              <details id="sync-help" hidden>
                <summary>图片与官方队列</summary>
                <p id="sync-guide" class="details-body"></p>
              </details>
            </div>
            <div id="sync-actions" hidden><button id="retry-sync" class="secondary-button" disabled>重新连接</button></div>
          </div>
          <p id="sync-error" class="error-text" role="alert" hidden></p>
        </div>
        <div id="relay-issue" class="status-cell" hidden><div class="status-copy"><h3>手机网页</h3><p id="relay-state" role="status"></p></div></div>
      </section>
      <p id="background-hint" class="footer-note" hidden>关闭窗口后，连接服务继续运行。</p>
    </div>
    <div id="usage-page" class="settings-panel desktop-usage" hidden></div>

        <section id="settings-remote" class="settings-panel" aria-labelledby="connection-settings-title" hidden>
          <header class="settings-heading"><h2 id="connection-settings-title">远程访问</h2><p>让手机和其他电脑访问这台电脑上的 Codex。</p></header>
          <form id="relay-form" class="relay-form" data-feedback>
            <div class="settings-group">
              <div class="settings-field"><div><label for="relay-name">电脑名称</label><p class="hint">在其他设备上辨认这台电脑</p></div><input id="relay-name" type="text" maxlength="48" placeholder="Codex 电脑" autocomplete="off"></div>
              <div class="settings-field"><div><label for="relay-url">云连接地址</label><p class="hint">手机访问的网页地址</p></div><div><input id="relay-url" type="url" placeholder="https://mobile.example.com" autocomplete="off" spellcheck="false" aria-describedby="relay-url-hint"><p id="relay-url-hint" class="hint">本机聊天无需配置。清空并保存可关闭云连接。</p></div></div>
            </div>
            <button id="save-relay" class="primary-button" type="submit" disabled>保存连接</button>
            <p id="relay-notice" class="notice" role="status" hidden></p>
          </form>
        </section>
        <section id="settings-general" class="settings-panel" aria-labelledby="general-title" hidden>
          <header class="settings-heading"><h2 id="general-title">通用</h2></header>
          <div class="settings-group">
            <label class="startup-row" for="launch-on-login">
              <strong id="startup-title">登录时启动</strong>
              <span class="startup-switch"><input id="launch-on-login" type="checkbox" role="switch" aria-labelledby="startup-title" aria-describedby="startup-hint" disabled><span class="startup-track" aria-hidden="true"></span></span>
            </label>
            <button id="retry-autostart" class="quiet-button" type="button" aria-describedby="startup-hint" hidden>重试读取</button>
            <p id="startup-hint" class="hint" hidden></p>
          </div>
        </section>
        <section id="settings-appearance" class="settings-panel" aria-labelledby="appearance-title" hidden>
          <header class="settings-heading"><h2 id="appearance-title">外观</h2></header>
          <div id="theme-preferences" class="settings-group">
            <fieldset class="theme-options"><legend>主题</legend><div class="theme-choices">
              ${[['light', '浅色'], ['dark', '深色'], ['dopamine', '多巴胺'], ['system', '跟随系统']].map(([value, label]) => `
                <label class="theme-choice">
                  <input type="radio" name="theme" value="${value}" aria-label="${label}" ${value === 'system' ? 'checked' : ''}>
                  <span class="theme-swatch"><span class="theme-preview-pair" aria-hidden="true">${(value === 'system' ? ['light', 'dark'] : [value]).map(mode => `<span class="theme-preview theme-preview-${mode} ${mode}-theme"><span class="theme-preview-sidebar"><i></i><i></i><i></i><i></i></span><span class="theme-preview-chat"><span class="theme-preview-bubble"></span><span class="theme-preview-lines"><i></i><i></i><i></i></span><span class="theme-preview-composer"></span></span></span>`).join('')}</span></span>
                  <span class="theme-choice-name">${label}<span class="theme-radio" aria-hidden="true"></span></span>
                </label>`).join('')}
            </div></fieldset>
            <span id="theme-current" role="status">当前：跟随系统</span>
            <p id="theme-error" class="notice error-text" role="alert" hidden></p>
          </div>
        </section>
        <section id="settings-updates" class="settings-panel" aria-labelledby="updates-title" hidden>
          <header class="settings-heading"><h2 id="updates-title">软件更新</h2></header>
          <div class="settings-group update-main" data-feedback>
            <div class="update-identity"><img src="/icon.svg" alt=""><div><h3>Codex Mobile</h3><span id="version" class="version"></span></div></div>
            <p id="update-status" class="hint" role="status">正在读取版本信息…</p><div class="inline-actions"><button id="check-update" class="secondary-button" type="button" disabled>检查更新</button><button id="apply-update" class="primary-button" type="button" hidden>安装并重启</button></div><details id="release-preview" hidden><summary><span id="release-title">更新内容</span></summary><div class="details-body"><p id="release-date" class="hint"></p><div id="release-notes" class="release-notes"></div><button id="release-page" class="quiet-button" type="button">在 GitHub 查看版本</button></div></details>
          </div>
        </section>
      </div>
    </section>
  </main>
  </section>
  <dialog id="restart-reminder" aria-labelledby="reminder-title" aria-describedby="reminder-copy"><span class="monitor-symbol" aria-hidden="true"></span><h2 id="reminder-title">重开一次 Codex</h2><p id="reminder-copy">请在当前任务结束后，正常重开一次 Codex。以后 Codex 和 Mobile 可按任意顺序打开。</p><form method="dialog"><button class="primary-button" autofocus>知道了</button></form></dialog>`);

const element = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const button = (id: string) => element<HTMLButtonElement>(id);
const field = (id: string) => element<HTMLInputElement>(id);
renderIcon(h(ChevronLeft, { size: 16 }), element('back-icon'));
document.querySelectorAll('.phone-symbol').forEach(node => renderIcon(h(Smartphone), node));
renderIcon(h(Monitor, { size: 28 }), document.querySelector('.monitor-symbol')!);
const reminder = element<HTMLDialogElement>('restart-reminder');
const reminderKey = 'codex-mobile-desktop-restart-notice';
const pairedDate = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const copyRelay = button('copy-relay');
let state: Status | undefined;
let relayPairing: (RelayPairing & { confirmation: 'pending' | 'failed' | 'confirmed' }) | undefined;
let inviteVisible = false;
let invitedPhoneCount = 0;
let phoneRows = '';
let phoneRowsPending = false;
let confirmPhone = '';
let busy = false;
let startupEnabled: boolean | undefined;
let autostartPending = false;
let autostartReadFailed = false;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

function feedback(text: string, error = false, notice = element('notice')) {
  if (notice.textContent === text && notice.classList.contains('error-text') === error) return;
  notice.textContent = text;
  notice.hidden = !text;
  notice.classList.toggle('error-text', error);
  if (text) {
    notice.getAnimations().forEach(animation => animation.cancel());
    notice.animate([{ opacity: .35, transform: reducedMotion.matches ? 'none' : 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: reducedMotion.matches ? 100 : 200, easing: 'cubic-bezier(.16,1,.3,1)' });
  }
}
function errorMessage(error: unknown) {
  if (typeof error === 'object' && error && 'message' in error) return String(error.message);
  return typeof error === 'string' ? error : '操作未完成，请重试。';
}
function statusText(id: string, text: string) {
  const output = element(id);
  if (output.textContent !== text) output.textContent = text;
}
async function showRestartReminder() {
  if (element('management').hidden) await showPage('home');
  // 先让设置页或操作按钮恢复焦点，关闭提醒时才能回到原位。
  await nextTick();
  if (element('management').hidden || !state?.sync.restartRequired || reminder.open) return;
  const trigger = element('connection-issues').querySelector<HTMLElement>(':focus');
  // 旧的 close 可能在重开后才送达，保留本次入口直到提醒真正关闭。
  reminder.onclose = () => {
    if (reminder.open || !trigger) return;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== trigger && !reminder.contains(focused)) return;
    const target = trigger.closest('[hidden]') ? element('connection-summary') : trigger;
    if (focused !== target) target.focus();
  };
  reminder.showModal();
}
function renderAutostart() {
  const toggle = field('launch-on-login');
  const retry = button('retry-autostart');
  const locked = busy || autostartPending;
  toggle.toggleAttribute('disabled', locked || startupEnabled === undefined);
  retry.toggleAttribute('hidden', !autostartReadFailed);
  retry.toggleAttribute('disabled', locked);
  if (!autostartPending && startupEnabled !== undefined && toggle.checked !== startupEnabled) {
    toggle.checked = startupEnabled;
  }
}
function currentInvitation() {
  if (relayPairing?.confirmation === 'confirmed' && state?.relay.linkExpiresAt === relayPairing.expiresAt && relayPairing.expiresAt > Date.now()) return relayPairing;
}
function renderInvitation(relay: Status['relay']) {
  const invitation = !!currentInvitation();
  const restorePairingFocus = inviteVisible && !invitation && document.activeElement === copyRelay;
  const confirming = relayPairing?.confirmation === 'pending';
  const action = !relay.url ? '设置网页地址' : invitation ? '刷新二维码' : '生成二维码';
  statusText('link-phone', confirming ? '正在确认…' : action);
  const linkPhone = button('link-phone');
  linkPhone.toggleAttribute('disabled', busy);
  const ariaDisabled = confirming ? 'true' : null;
  if (linkPhone.ariaDisabled !== ariaDisabled) linkPhone.ariaDisabled = ariaDisabled;
  copyRelay.toggleAttribute('disabled', busy || copyRelay.hasAttribute('aria-busy'));
  if (inviteVisible !== invitation) {
    element('pair-art').hidden = invitation;
    element('invite-hint').hidden = !invitation;
    copyRelay.hidden = !invitation;
    element('relay-invite').hidden = !invitation;
    if (restorePairingFocus) linkPhone.focus();
  }
  const result = element('invite-result');
  if (inviteVisible !== invitation || (!relayPairing && !result.hidden)) {
    result.hidden = true;
    result.classList.remove('error-text');
  }
  // 首次确认可能晚于有效期，尚未显示过二维码也要说明结果。
  if (!invitation && relayPairing?.confirmation === 'confirmed' && result.hidden) {
    const expired = relay.linkExpiresAt === relayPairing.expiresAt || relayPairing.expiresAt <= Date.now();
    if (!expired && element('notice').parentElement === element('relay-access')) feedback('');
    result.textContent = expired
      ? '二维码已过期，可重新生成。'
      : relay.phones.length > invitedPhoneCount ? '手机配对成功。' : '二维码已失效，可重新生成。';
    result.hidden = false;
  }
  inviteVisible = invitation;
}
function render(statusChanged = false, previousRelease?: Status['release']) {
  if (!state) return;
  const focused = document.activeElement;
  const running = state.service.running;
  const synced = state.sync.state === 'connected';
  const partial = state.sync.state === 'partial';
  const launching = state.sync.state === 'connecting';
  const restartRequired = state.sync.restartRequired === true;
  const syncError = !restartRequired && state.sync.state === 'error' ? state.sync.message : '';
  const syncLabel = restartRequired ? '等待 Codex 重开' : launching ? '正在连接…' : synced ? '已连接' : partial ? '文字已连接' : '等待 Codex 连接';
  statusText('service-state', running ? '正在运行' : state.service.error ? '启动失败' : '已停止');
  element('service-issue').toggleAttribute('hidden', running);
  element('sync-issue').toggleAttribute('hidden', !running || synced);
  element('background-hint').toggleAttribute('hidden', !running);
  element('sync-state').toggleAttribute('hidden', partial);
  statusText('sync-state', state.sync.state === 'history-only' ? state.sync.message : syncError ? '未连接' : syncLabel);
  const syncHelp = element<HTMLDetailsElement>('sync-help');
  syncHelp.toggleAttribute('hidden', !running || !partial);
  if (syncHelp.hidden && syncHelp.open) syncHelp.open = false;
  statusText('sync-guide', partial ? state.sync.message : '');
  statusText('retry-sync', restartRequired ? '查看提醒' : '重新连接');
  element('sync-error').toggleAttribute('hidden', !syncError);
  statusText('sync-error', syncError);
  const notice = element('notice');
  if (state.service.error && notice.parentElement === element('service-issue') && notice.textContent === state.service.error) {
    feedback('');
  }
  element('service-error').toggleAttribute('hidden', !state.service.error);
  statusText('service-error', state.service.error || '');
  statusText('version', `v${state.version}`);
  const settings = state.updateSettings;
  const mode = settings.mode === 'source' ? '当前为源码运行。发布安装包后可使用自动升级。' : settings.mode === 'paused' ? '自动升级已暂停，可手动检查更新。' : '自动检查正式版本。';
  statusText('update-status', state.update.message || mode);
  element('update-status').classList.toggle('error-text', state.update.phase === 'error');
  statusText('check-update', state.update.phase === 'error' ? '重试更新' : '检查更新');
  const release = state.release;
  element('release-preview').toggleAttribute('hidden', !release);
  if (release) {
    if (release.version !== previousRelease?.version) statusText('release-title', 'v' + release.version + ' 更新内容');
    if (release.notes !== previousRelease?.notes) statusText('release-notes', release.notes || '该版本未提供更新说明。');
    if (release.publishedAt !== previousRelease?.publishedAt) {
      statusText('release-date', release.publishedAt ? '发布于 ' + new Date(release.publishedAt).toLocaleDateString() : '');
      element('release-date').toggleAttribute('hidden', !release.publishedAt);
    }
  }
  statusText('apply-update', state.update.version ? '安装 v' + state.update.version + ' 并重启' : '安装并重启');
  button('toggle-service').toggleAttribute('disabled', busy || launching);
  element('sync-actions').toggleAttribute('hidden', !running || synced || launching);
  button('retry-sync').toggleAttribute('disabled', busy || launching);
  button('check-update').toggleAttribute('disabled', busy || settings.mode === 'source' || state.update.phase === 'checking' || state.update.phase === 'applying');
  const applyUpdate = button('apply-update');
  applyUpdate.toggleAttribute('hidden', state.update.phase !== 'ready');
  applyUpdate.toggleAttribute('disabled', busy);
  renderAutostart();
  if (restartRequired && !busy && !openingWorkspace.value && !reminder.open && !localStorage.getItem(reminderKey)) {
    void showRestartReminder();
  }
  const relay = state.relay;
  statusText('relay-state', ({
    disabled: '未启用', stopped: '等待启动服务', unlinked: '未登录账号', connecting: '连接中…', online: '已连接',
    offline: '暂未连接，正在重连',
  })[relay.state]);
  const relayIssue = !!relay.url && ['connecting', 'offline', 'stopped'].includes(relay.state);
  element('relay-issue').toggleAttribute('hidden', !relayIssue);
  element('connection-issues').toggleAttribute('hidden', running && synced && !relayIssue);
  // 本地切换确认按钮或忙碌状态时，不能用上次的连接结果清除读取错误。
  if (statusChanged) {
    if (relayPairing) relayPairing.confirmation = 'confirmed';
    element('connection-dot').classList.toggle('connected', running && synced);
    statusText('connection-summary', !running ? '本机连接服务未启动' : !synced ? syncLabel : '本机已连接');
    if (focused?.closest('#connection-issues') && focused.closest('[hidden]')) element('connection-summary').focus();
    element('connect-description').classList.remove('error-text');
    statusText('connect-description', relay.url ? '日常连接请先登录云账号；旧设备仍可通过二维码添加。' : '需要从其他设备访问本机时，再设置云连接。本机聊天始终直接连接。');
  }
  const saveRelay = button('save-relay');
  saveRelay.toggleAttribute('disabled', busy);
  renderWorkspace();
  const saving = saveRelay.getAttribute('aria-busy') === 'true';
  for (const id of ['relay-url', 'relay-name']) field(id).toggleAttribute('disabled', saving);
  renderInvitation(relay);
  renderAccountLogin();
  // 隐藏期间也要撤掉已消失设备的确认，避免同一设备再次出现时直接撤销。
  if (confirmPhone && !relay.phones.some(phone => phone.id === confirmPhone)) confirmPhone = '';
  renderPhones(relay);
}
function renderPendingPhones() {
  if (phoneRowsPending && state) renderPhones(state.relay);
}
function renderPhones(relay: Status['relay']) {
  if (currentSection.value !== 'home' || document.hidden || element('management').hasAttribute('hidden')) {
    phoneRowsPending = true;
    return;
  }
  const list = element('relay-phones');
  renderPhoneRows(list, relay);
  // 切回时撤销可能已失败，另一项操作仍在进行。此时撤销仍禁用，取消却要解锁。
  const syncCancel = phoneRowsPending && busy && !!confirmPhone;
  phoneRowsPending = false;
  const firstRevoke = list.querySelector('button');
  if (firstRevoke && (firstRevoke.disabled !== busy || syncCancel)) {
    for (const action of list.querySelectorAll('button')) {
      action.disabled = action.name === 'cancel' ? list.hasAttribute('aria-busy') : busy;
    }
  }
}
function renderPhoneRows(list: HTMLElement, relay: Status['relay']) {
  element('relay-no-phones').toggleAttribute('hidden', relay.phones.length > 0);
  statusText('phone-count', `${relay.phones.length} 台`);
  const key = JSON.stringify([relay.phones, confirmPhone]);
  if (phoneRows !== key) {
    phoneRows = key;
    const nameCounts = new Map<string, number>();
    for (const { name } of relay.phones) nameCounts.set(name, (nameCounts.get(name) ?? 0) + 1);
    list.replaceChildren(...relay.phones.map((phone, index) => {
      const row = document.createElement('div');
      row.className = 'phone-row';
      const symbol = document.createElement('span');
      symbol.className = 'phone-symbol';
      renderIcon(h(Smartphone), symbol);
      symbol.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('p');
      const label = document.createElement('strong');
      label.textContent = nameCounts.get(phone.name) === 1 ? phone.name : phone.name + ' · ' + phone.id.slice(0, 8);
      const date = document.createElement('span');
      date.textContent = pairedDate.format(phone.pairedAt) + ' 配对';
      copy.append(label, date);
      const revoke = document.createElement('button');
      revoke.type = 'button';
      revoke.className = 'quiet-button';
      revoke.textContent = confirmPhone === phone.id ? '确认撤销' : '撤销';
      revoke.setAttribute('aria-label', revoke.textContent + ' ' + label.textContent);
      revoke.onclick = () => {
        if (confirmPhone !== phone.id) {
          confirmPhone = phone.id;
          render();
          list.children[index]?.querySelector('button')?.focus();
          return;
        }
        void run('relay-phones', '正在撤销配对…', async () => {
          state = await request<Status>('revoke_relay_phone', { phone: phone.id });
          confirmPhone = '';
          feedback('配对已撤销。');
        }).then(() => {
          if (phoneRowsPending || document.activeElement !== document.body) return;
          const rows = list.children;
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
        cancel.name = 'cancel';
        cancel.onclick = () => {
          confirmPhone = '';
          render();
          list.children[index]?.querySelector('button')?.focus();
        };
        actions.append(cancel);
      }
      row.append(symbol, copy, actions);
      return row;
    }));
  }
}
let statusTimer: number | undefined;
let statusVersion = 0;
async function refresh(version?: number) {
  const next = await request<Status>('status');
  if (version !== undefined && version !== statusVersion) return;
  if (!state) {
    // 首次读取失败后仍可先填草稿，恢复时只为未编辑的输入框补上配置。
    field('relay-url').defaultValue = next.relay.url;
    field('relay-name').defaultValue = next.relay.name;
  }
  // 手机列表按标识排序，新增设备后同一行号可能已是另一台手机。
  const focused = document.activeElement;
  const row = focused?.closest('.phone-row');
  const list = row?.parentElement;
  const phone = row && list && state?.relay.phones[Array.from(list.children).indexOf(row)];
  const previousRelease = state?.release;
  state = next;
  render(true, previousRelease);
  if (phone && list && document.activeElement === document.body) {
    const index = next.relay.phones.findIndex(item => item.id === phone.id);
    const actions = list.children[index]?.querySelectorAll('button');
    const actionIndex = focused?.getAttribute('name') === 'cancel' ? 1 : 0;
    (actions?.[actionIndex] ?? element('phones-title')).focus();
  }
}
function statusFailed(error: unknown) {
  if (relayPairing?.confirmation === 'pending' && state) {
    relayPairing.confirmation = 'failed';
    renderInvitation(state.relay);
  }
  element('connection-dot').classList.remove('connected');
  statusText('connection-summary', state ? '无法读取桌面状态' : '无法读取桌面状态，将自动重试。');
  element('connect-description').classList.add('error-text');
  statusText('connect-description', errorMessage(error));
}
function scheduleStatus(resume = false) {
  window.clearTimeout(statusTimer);
  const version = ++statusVersion;
  if (document.hidden) return;
  const panelOpen = !element('management').hidden;
  // 后台期间可能已过期，恢复时不用等待宿主返回才能撤下旧二维码。
  if (panelOpen && state && inviteVisible && !currentInvitation()) renderInvitation(state.relay);
  if (busy && !button('check-update').hasAttribute('aria-busy')) return;
  if (!panelOpen) {
    // 启动或从托盘唤起时，宿主会异步接入。首次提醒未确认时核对一次，仅接入中继续等待。
    const sync = state?.sync.state;
    if (sync === 'connected' || localStorage.getItem(reminderKey)) return;
    if (!resume && sync !== 'connecting') return;
  }
  async function poll() {
    try { await refresh(version); }
    catch (error) {
      if (version !== statusVersion || element('management').hidden) return;
      statusFailed(error);
    }
    if (version === statusVersion) scheduleStatus();
  }
  if (panelOpen && (resume || relayPairing?.confirmation === 'pending')) void poll();
  else statusTimer = window.setTimeout(poll, 2500);
}

const openingWorkspace = ref(false);
let activeWorkspace: 'local' | 'remote' | undefined;
let accountLoginTimer: ReturnType<typeof setTimeout> | undefined;
let accountLoginWaiting = false;

function renderAccountLogin() {
  button('login-account').toggleAttribute('disabled', busy || accountLoginWaiting);
  button('cancel-account-login').toggleAttribute('hidden', !accountLoginWaiting);
  button('logout-account').toggleAttribute('hidden', accountLoginWaiting || !state?.relay.url || ['disabled', 'unlinked'].includes(state.relay.state));
  element('account-login-qr').toggleAttribute('hidden', !accountLoginWaiting);
}

async function checkAccountLogin() {
  if (!accountLoginWaiting) return;
  try {
    const complete = await request<boolean>('poll_relay_login');
    if (!accountLoginWaiting) return;
    if (complete === true) {
      accountLoginWaiting = false;
      state = await request<Status>('status');
      renderAccountLogin();
      statusText('account-login-state', '已登录，可从聊天中的电脑名称切换电脑。');
      scheduleStatus(true);
      return;
    }
  } catch (error) {
    if (!accountLoginWaiting) return;
    statusText('account-login-state', errorMessage(error) + ' 可取消后重新登录。');
    if (typeof error === 'object' && error && 'status' in error && [400, 410].includes(Number(error.status))) {
      accountLoginWaiting = false;
      renderAccountLogin();
    }
  }
  if (accountLoginWaiting) accountLoginTimer = setTimeout(checkAccountLogin, 2000);
}

button('login-account').addEventListener('click', () => {
  if (accountLoginWaiting) return;
  if (!state?.relay.url) { selectSettings('remote'); field('relay-url').focus(); return; }
  void run('login-account', '正在打开 GitHub 登录…', async () => {
    const attempt = await request<{ url: string }>('begin_relay_login');
    accountLoginWaiting = true;
    statusText('account-login-state', '请在系统浏览器完成登录并确认这台电脑。也可用手机扫描下方二维码批准，完成后此窗口会自动更新。');
    renderAccountLogin();
    accountLoginTimer = setTimeout(checkAccountLogin, 2000);
    await QRCode.toCanvas(element<HTMLCanvasElement>('account-login-qr'), attempt.url, { width: 200, margin: 3 });
  });
});
button('cancel-account-login').addEventListener('click', () => {
  void run('cancel-account-login', '正在取消登录…', async () => {
    await request('cancel_relay_login');
    accountLoginWaiting = false;
    clearTimeout(accountLoginTimer);
    renderAccountLogin();
    statusText('account-login-state', '已取消登录，可重新开始或返回本机聊天。');
  });
});
button('logout-account').addEventListener('click', () => {
  void run('logout-account', '正在退出账号…', async () => {
    await request('logout_relay_account');
    state = await request<Status>('status');
    renderAccountLogin();
    statusText('account-login-state', '已退出账号。本机聊天和文件保留。');
    if (activeWorkspace === 'remote') { activeWorkspace = undefined; await openWorkspace({ target: 'local' }); }
  });
});
function renderWorkspace() {
  button('open-chat').disabled = openingWorkspace.value || button('save-relay').getAttribute('aria-busy') === 'true';
  const feedback = element('workspace-feedback');
  if (feedback.title !== feedback.textContent) feedback.title = feedback.textContent || '';
}

function workspaceFailed(error: unknown) {
  const feedback = element('workspace-feedback');
  const focused = document.activeElement;
  feedback.classList.add('error-text');
  const message = errorMessage(error);
  if (feedback.textContent !== message) {
    // 顶部错误会压缩正文，只保住原本可见的焦点，不打断已滚到别处的阅读。
    const panel = focused?.closest('.settings-content')?.getBoundingClientRect();
    const rect = panel && focused?.getBoundingClientRect();
    feedback.textContent = message;
    feedback.scrollTop = 0;
    if (panel && rect && rect.top >= panel.top && rect.bottom <= panel.bottom) {
      focused?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  if (focused === document.body) feedback.focus();
}

async function openWorkspace(destination: { target: 'local'; threadId?: string } | { target: 'remote'; desktopId: string }) {
  if (openingWorkspace.value) return;
  const feedback = element('workspace-feedback');
  openingWorkspace.value = true;
  feedback.classList.remove('error-text');
  feedback.textContent = destination.target === 'local' ? '正在连接本机…' : '';
  renderWorkspace();
  try {
    await request('open_workspace', { ...destination, theme: currentTheme() });
    activeWorkspace = destination.target;
    renderPage('chat');
    feedback.textContent = '';
  } catch (error) {
    // 远程失败由宿主通知发起切换的聊天页，保留当前工作区。
    if (destination.target === 'remote') return;
    let panelError: unknown;
    try {
      await request('set_workspace_panel', { open: true });
    } catch (failure) {
      panelError = failure;
    }
    if (element('management').hidden) renderPage('settings');
    if (panelError) {
      workspaceFailed(new Error(`${errorMessage(error)}；设置面板打开失败：${errorMessage(panelError)}`));
    } else {
      workspaceFailed(error);
    }
  } finally {
    openingWorkspace.value = false;
    renderWorkspace();
  }
}
async function run(id: string, message: string, action: () => Promise<void>) {
  if (busy) return;
  const previousStatus = state;
  const trigger = element(id);
  const form = trigger.closest('form');
  const focusTarget = form?.querySelector<HTMLInputElement>('input:focus') ?? trigger;
  const hadFocus = document.activeElement === focusTarget;
  busy = true;
  trigger.setAttribute('aria-busy', 'true');
  const notice = form?.querySelector<HTMLElement>('.notice') ?? element('notice');
  const updating = id === 'check-update' || id === 'apply-update';
  if (updating && state) {
    if (notice.closest('#settings-updates')) feedback('');
    state.update = { phase: id === 'check-update' ? 'checking' : 'applying', message };
  } else {
    trigger.closest('[data-feedback]')?.append(notice);
    feedback(message, false, notice);
  }
  render();
  // 检查更新期间仍可轮询，沿用本页正在确认二维码的读取。
  if (id !== 'check-update' || relayPairing?.confirmation !== 'pending') scheduleStatus();
  let formFailed = false;
  try {
    await action();
  } catch (error) {
    if (updating && state) {
      state.update = { phase: 'error', message: errorMessage(error) };
      return;
    }
    // 短窗内首个输入框和表单末尾无法同时显示，错误跟随提交字段。
    focusTarget.closest('.settings-field')?.append(notice);
    feedback(errorMessage(error), true, notice);
    if (form) formFailed = true;
    else notice.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  } finally {
    busy = false;
    trigger.removeAttribute('aria-busy');
    render(state !== previousStatus);
    scheduleStatus();
    if (hadFocus && document.activeElement === document.body) {
      if (focusTarget.getClientRects().length) focusTarget.focus({ preventScroll: formFailed });
      else if (id === 'apply-update' && state?.update.phase === 'error') button('check-update').focus();
      else if (trigger.closest('#connection-issues')) element('connection-summary').focus();
    }
    // 长错误从名称移到地址时，地址框可能一直持焦，仍需按新位置滚动。
    if (formFailed && (document.activeElement === document.body || (hadFocus && document.activeElement === focusTarget))) {
      focusTarget.scrollIntoView({ block: 'center', behavior: 'instant' });
      const panel = notice.closest('.settings-content');
      if (panel) {
        const panelBounds = panel.getBoundingClientRect();
        const fieldBounds = focusTarget.getBoundingClientRect();
        const errorBounds = notice.getBoundingClientRect();
        const lineHeight = parseFloat(getComputedStyle(notice).lineHeight) || 0;
        const needed = Math.max(0, errorBounds.top + lineHeight - panelBounds.bottom);
        const available = Math.max(0, fieldBounds.top - panelBounds.top);
        if (needed && available) panel.scrollTop += Math.min(needed, available);
      }
    }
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
  const boot = document.querySelector('.boot');
  boot?.remove();
  const opening = element('management').hidden && page !== 'chat';
  element('management').hidden = page === 'chat';
  element('settings-page').hidden = page === 'chat';
  if (page === 'chat') {
    usageVisible.value = false;
    // 返回请求进行时收到的首次重开提醒，待工作区切换完成后再核对。
    scheduleStatus(!!boot || state?.sync.restartRequired);
    return;
  }
  scheduleStatus(!boot && opening);
  selectSettings(page === 'settings' ? 'home' : page);
  if (opening) void nextTick(() => {
    const title = element('settings-title');
    (title.getClientRects().length ? title : button('open-chat')).focus();
  });
}
async function showPage(page: 'chat' | 'home' | 'usage' | 'settings') {
  if (openingWorkspace.value) return;
  if (page === 'chat') {
    if (button('open-chat').disabled) return;
    if (!activeWorkspace) return openWorkspace({ target: 'local' });
  }
  openingWorkspace.value = true;
  renderWorkspace();
  try {
    await request('set_workspace_panel', { open: page !== 'chat' });
    renderPage(page);
    element('workspace-feedback').textContent = '';
  } catch (error) {
    // 启动时还没有可返回的聊天，面板切换失败也要留下可操作的宿主页。
    if (document.querySelector('.boot')) renderPage('home');
    workspaceFailed(error);
  } finally {
    openingWorkspace.value = false;
    renderWorkspace();
  }
}
const sections = [
  { key: 'home', name: '手机连接', icon: Smartphone, id: 'open-home', panel: 'connection-page' },
  { key: 'usage', name: '本机用量', icon: ChartNoAxesColumn, id: 'open-usage', panel: 'usage-page' },
  { key: 'remote', name: '远程访问', icon: Globe, id: 'open-settings' },
  { key: 'general', name: '通用', icon: SlidersHorizontal },
  { key: 'appearance', name: '外观', icon: SunMoon },
  { key: 'updates', name: '软件更新', icon: RefreshCw },
].map(item => ({ ...item, panel: item.panel ?? 'settings-' + item.key }));
const currentSection = ref('home');
const settingsTools = element('settings-tools');
function revealSetting(target = settingsTools.querySelector('[aria-current]')) {
  target?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function revealFocusedSetting() {
  revealSetting(settingsTools.querySelector('button:focus') ?? undefined);
}
function keepSettingsFocusVisible() {
  const title = element('settings-title');
  if (title.getClientRects().length || !element('settings-page').getClientRects().length) return;
  if (document.activeElement === title || document.activeElement === document.body) button('open-chat').focus();
}
function mountSettingsNavigation() {
  const orientation = ref<'vertical' | 'horizontal'>('vertical');
  createApp({
    render: () => h(ToolbarRoot, {
      class: 'settings-navigation', 'aria-label': '设置分类', orientation: orientation.value,
    }, () => sections.flatMap(item => [
      ...(['remote', 'general'].includes(item.key)
        ? [h('div', { class: 'settings-section-label', 'aria-hidden': true }, item.key === 'remote' ? '连接' : '应用')]
        : []),
      h(ToolbarButton, {
        key: item.key, id: item.id, 'data-setting': item.key, 'aria-controls': item.panel,
        'aria-current': currentSection.value === item.key ? 'page' : undefined,
        disabled: openingWorkspace.value, onClick: () => selectSettings(item.key),
      }, () => [h(item.icon, { 'aria-hidden': true }), h('span', item.name)]),
    ])),
  }).mount(settingsTools);
  const navigation = settingsTools.firstElementChild!;
  navigation.addEventListener('focusin', revealFocusedSetting);
  new ResizeObserver(() => {
    if (element('settings-page').hidden) return;
    orientation.value = getComputedStyle(navigation).display === 'flex' ? 'horizontal' : 'vertical';
    keepSettingsFocusVisible();
    revealFocusedSetting();
  }).observe(navigation);
}
function selectSettings(section: string) {
  currentSection.value = section;
  if (!settingsTools.firstElementChild) mountSettingsNavigation();
  renderPendingPhones();
  for (const item of sections) element(item.panel).hidden = item.key !== section;
  usageVisible.value = section === 'usage';
  if (usageVisible.value && !usageMounted) {
    createApp({ render: () => h(UsagePanel, { visible: usageVisible.value, embedded: true, request: readUsage }) }).mount(element('usage-page'));
    usageMounted = true;
  }
  element('settings-page').querySelector('.settings-content')!.scrollTop = 0;
  void nextTick(revealSetting);
}
button('open-chat').addEventListener('click', () => { void showPage('chat'); });
for (const event of ['submit', 'cancel']) {
  reminder.addEventListener(event, () => localStorage.setItem(reminderKey, 'acknowledged'));
}

element('relay-form').addEventListener('submit', event => {
  event.preventDefault();
  void run('save-relay', '正在保存云连接…', async () => {
    const previousUrl = state?.relay.url;
    state = await request<Status>('configure_relay', {
      url: field('relay-url').value, name: field('relay-name').value,
    });
    if (activeWorkspace === 'remote' && previousUrl !== state.relay.url) activeWorkspace = undefined;
    field('relay-url').value = state.relay.url;
    field('relay-name').value = state.relay.name;
    relayPairing = undefined;
    if (element('notice').parentElement === element('relay-access')) feedback('');
    feedback(state.relay.url ? '云连接已保存。' : '云连接已关闭。', false, element('relay-notice'));
  });
});
function preventHeldRelayEnter(event: KeyboardEvent) {
  if (event.key === 'Enter' && event.repeat && !event.isComposing && event.keyCode !== 229) event.preventDefault();
}
element('relay-form').addEventListener('keydown', preventHeldRelayEnter);
element('relay-phones').addEventListener('keydown', preventHeldRelayEnter);
button('link-phone').addEventListener('keydown', preventHeldRelayEnter);
button('retry-autostart').addEventListener('keydown', preventHeldRelayEnter);
button('toggle-service').addEventListener('keydown', preventHeldRelayEnter);
button('retry-sync').addEventListener('keydown', event => {
  if (!state?.sync.restartRequired) preventHeldRelayEnter(event);
});
button('link-phone').addEventListener('click', () => {
  if (relayPairing?.confirmation === 'pending') return;
  const relay = state?.relay;
  if (!relay?.url) {
    selectSettings('remote');
    field('relay-url').focus();
    return;
  }
  void run('link-phone', '正在打开二维码…', async () => {
    const invite = await request<RelayPairing>('link_relay_desktop');
    // 宿主已替换旧邀请，先收起画布，等状态确认新邀请后再展示。
    relayPairing = undefined;
    renderInvitation(relay);
    await QRCode.toCanvas(element<HTMLCanvasElement>('relay-qr'), invite.link, { width: 240, margin: 4, errorCorrectionLevel: 'M' });
    relayPairing = { ...invite, confirmation: 'pending' };
    invitedPhoneCount = relay.phones.length;
    statusText('mobile-address', new URL(invite.link).host);
    feedback('');
  });
});
copyRelay.addEventListener('keydown', preventHeldRelayEnter);
copyRelay.addEventListener('click', async () => {
  if (!state) return;
  const invitation = currentInvitation();
  if (!invitation) {
    renderInvitation(state.relay);
    return;
  }
  // 复制只等待本机剪贴板，保留宿主轮询和其他分类的操作反馈。
  const hadFocus = document.activeElement === copyRelay;
  const result = element('invite-result');
  result.hidden = true;
  copyRelay.setAttribute('aria-busy', 'true');
  copyRelay.disabled = true;
  let failure = '';
  try {
    await navigator.clipboard.writeText(invitation.link);
  } catch (error) {
    failure = errorMessage(error);
  }
  copyRelay.removeAttribute('aria-busy');
  renderInvitation(state.relay);
  if (hadFocus && document.activeElement === document.body) {
    (copyRelay.hidden ? button('link-phone') : copyRelay).focus();
  }
  if (currentInvitation() !== invitation) return;
  result.textContent = failure || '连接链接已复制。';
  result.classList.toggle('error-text', !!failure);
  result.hidden = false;
});
on('toggle-service', '正在启动连接服务…', async () => {
  state = await request<Status>('start_service');
  feedback(state.service.running ? '' : '连接服务未启动，请重试。');
});
button('retry-sync').addEventListener('click', () => {
  if (state?.sync.restartRequired) void showRestartReminder();
  else void run('retry-sync', '正在重新连接 Codex…', async () => { state = await request<Status>('retry_sync'); feedback(''); });
});
const themeInputs = document.querySelectorAll<HTMLInputElement>('input[name="theme"]');
const forcedColors = matchMedia('(forced-colors: active)');
function captionColors() {
  if (forcedColors.matches) return null;
  const style = getComputedStyle(document.documentElement);
  // 将 Radix 在广色域屏幕上使用的 Display P3 颜色也转换为 Windows 所需的 sRGB。
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return null;
  return [style.getPropertyValue('--sidebar').trim(), style.color].map(color => {
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3));
  });
}
for (const input of themeInputs) input.checked = input.value === (savedTheme || 'system');
function currentTheme() {
  return document.querySelector<HTMLInputElement>('input[name="theme"]:checked')!.value;
}
let themeVersion = 0;
async function applyTheme() {
  const version = ++themeVersion;
  const theme = currentTheme();
  const color = theme === 'system' ? (systemTheme.matches ? 'dark' : 'light') : theme;
  document.documentElement.dataset.theme = color;
  document.documentElement.classList.toggle('dark-theme', color === 'dark');
  let failure = '';
  try {
    await request('set_workspace_theme', { theme, caption: captionColors() });
  } catch (error) {
    failure = errorMessage(error);
  }
  if (version !== themeVersion) return;
  statusText('theme-error', failure);
  element('theme-error').hidden = !failure;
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
  void applyTheme();
});
systemTheme.addEventListener('change', () => {
  if (currentTheme() === 'system') void applyTheme();
});
forcedColors.addEventListener('change', applyTheme);
void applyTheme();
async function updateAutostart(enabled?: boolean) {
  const toggle = field('launch-on-login');
  const retry = button('retry-autostart');
  const writing = enabled !== undefined;
  if (autostartPending || (writing && toggle.disabled)) return;
  const trigger = writing ? toggle : retry;
  const restoreFocus = document.activeElement === trigger;
  const hint = element('startup-hint');
  autostartPending = true;
  trigger.setAttribute('aria-busy', 'true');
  hint.removeAttribute('role');
  hint.classList.remove('error-text');
  hint.textContent = writing ? '正在保存登录时启动设置…' : '正在读取登录时启动状态…';
  hint.hidden = false;
  renderAutostart();

  let failure = '';
  if (writing) {
    try {
      startupEnabled = await request<boolean>('set_autostart', { enabled });
    } catch (error) {
      // 宿主可能已经写入，只在回读时出错。先恢复上次确认值，再单独核对一次。
      toggle.checked = startupEnabled === true;
      startupEnabled = undefined;
      failure = '保存登录时启动设置时出错：' + errorMessage(error);
      hint.textContent = '写入未确认，正在核对登录时启动状态…';
    }
  }
  if (startupEnabled === undefined) {
    try {
      startupEnabled = await request<boolean>('get_autostart');
      if (failure) failure += startupEnabled ? ' 当前已开启。' : ' 当前已关闭。';
    } catch (error) {
      failure += (failure ? ' ' : '') + '无法读取登录时启动状态：' + errorMessage(error);
    }
  }
  autostartPending = false;
  autostartReadFailed = startupEnabled === undefined;
  trigger.removeAttribute('aria-busy');
  hint.textContent = failure;
  hint.hidden = !failure;
  if (failure) {
    hint.classList.add('error-text');
    hint.setAttribute('role', 'alert');
  }
  renderAutostart();
  if (restoreFocus && (document.activeElement === trigger || document.activeElement === document.body)) {
    if (autostartReadFailed) retry.focus();
    else toggle.focus();
  }
}
field('launch-on-login').addEventListener('change', () => { void updateAutostart(field('launch-on-login').checked); });
button('retry-autostart').addEventListener('click', () => { void updateAutostart(); });
button('check-update').addEventListener('keydown', preventHeldRelayEnter);
on('check-update', '正在检查并准备更新…', async () => {
  state = await request<Status>('check_update');
});
on('apply-update','正在完成当前请求并切换版本…', async () => { await request('apply_update'); });
on('release-page','', async () => { await request('open_external',{destination:'releases'}); });

window.addEventListener('codex-desktop-navigation', event => {
  const detail = (event as CustomEvent<{ action: string; source: string; desktopId?: string }>).detail;
  if (!detail || !activeWorkspace || detail.source !== 'workspace-' + activeWorkspace) return;
  if (detail.action === 'remote') {
    if (activeWorkspace !== 'local' || typeof detail.desktopId !== 'string' || !/^[0-9a-f]{64}$/.test(detail.desktopId)) return;
    void openWorkspace({ target: 'remote', desktopId: detail.desktopId });
  } else if (detail.action === 'local') void openWorkspace({ target: 'local' });
  else if (detail.action === 'settings' || detail.action === 'home' || detail.action === 'usage') void showPage(detail.action);
});
window.addEventListener('keydown', event => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229
    || element('management').hidden || reminder.open) return;
  if (event.target instanceof HTMLInputElement && event.target.type === 'search' && event.target.value) return;
  event.preventDefault();
  void showPage('chat');
});

void updateAutostart();
try { await refresh(); }
catch (error) {
  await showPage('home');
  statusFailed(error);
}
if (state && !reminder.open && element('management').hidden) await openWorkspace({ target: 'local' });
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) renderPendingPhones();
  scheduleStatus(true);
});
