// 顶栏账户入口：未登录 → 登录/注册弹窗；已登录 → 个人中心（资料 + 剩余积分 + 充值入口）
// 后端接口：/api/auth/{config,me,request-code,register,login,logout,google}（见 worker/api.ts）
// 积分接口：/api/agent/credits、/api/agent/checkout（见 src/credits.ts）

import { fetchCredits, onCredits, startCheckout } from './credits';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  picture: string;
  provider: 'email' | 'google';
  createdAt: string;
  lastLoginAt: string;
  loginCount: number;
}

interface AuthConfig {
  googleClientId: string;
  kvReady: boolean;
}

type Tab = 'login' | 'register';

let user: PublicUser | null = null;
let config: AuthConfig = { googleClientId: '', kvReady: false };
let activeTab: Tab = 'login';
let cooldown = 0;
let cooldownTimer: number | null = null;
let codeSent = false;
let busy = false;
let googleRendered = false;
let buying = false;

let loginModal: HTMLDivElement | null = null;
let profileModal: HTMLDivElement | null = null;

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setHidden(node: HTMLElement | null, hidden: boolean): void {
  if (node) node.hidden = hidden;
}

function fmtDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// ---------------- 通用 API ----------------

async function api<T>(path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T }> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  return { ok: res.ok, status: res.status, data: data as T };
}

const ERROR_ZH: Record<string, string> = {
  'Please enter a valid email address.': '请输入有效的邮箱地址。',
  'An account with this email already exists.': '该邮箱已注册，请直接登录。',
  'Please wait a moment before requesting another code.': '请求过于频繁，请稍候再试。',
  'Please request a verification code first.': '请先获取邮箱验证码。',
  'Verification code is invalid or expired.': '验证码无效或已过期。',
  'Verification code is incorrect.': '验证码不正确。',
  'Verification code expired. Please request a new one.': '验证码已过期，请重新获取。',
  'Too many attempts. Please request a new code.': '尝试次数过多，请重新获取验证码。',
  'Incorrect email or password.': '邮箱或密码不正确。',
  'Password must be at least 8 characters.': '密码至少 8 位。',
  'Password is too long.': '密码过长。',
  'Email and password are required.': '请输入邮箱和密码。',
  'Google sign-in is not configured yet.': 'Google 登录尚未配置。',
  'Google sign-in token is invalid.': 'Google 登录校验失败，请重试。',
  'Google email is not verified.': '该 Google 账号邮箱未验证。',
  'Google client ID mismatch.': 'Google Client ID 不匹配。',
  'Google token expired.': 'Google 登录已过期，请重试。',
  'Missing Google credential.': '缺少 Google 凭据。',
  'Authentication storage is not configured.': '服务端存储未配置。',
};

function errorText(data: unknown, status: number): string {
  let raw = '';
  if (data && typeof data === 'object') {
    const err = (data as { error?: unknown }).error;
    if (typeof err === 'string' && err) raw = err;
    else if (err && typeof err === 'object') {
      const msg = (err as { message?: unknown }).message;
      if (typeof msg === 'string' && msg) raw = msg;
    }
  }
  if (raw) {
    if (ERROR_ZH[raw]) return ERROR_ZH[raw];
    if (/mail gateway|not configured/iu.test(raw)) return '邮件服务暂不可用，请稍后再试。';
    return raw;
  }
  return `请求失败（HTTP ${status}）`;
}

// ---------------- 登录 / 注册弹窗 ----------------

function setError(text: string): void {
  const p = byId<HTMLParagraphElement>('acctError');
  if (!p) return;
  p.textContent = text;
  p.hidden = !text;
}

function setBusy(next: boolean): void {
  busy = next;
  for (const id of ['acctSubmit', 'acctSendCode']) {
    const b = byId<HTMLButtonElement>(id);
    if (b) b.disabled = next || (id === 'acctSendCode' && (cooldown > 0 || !emailValue() || !passwordValue()));
  }
  const submit = byId<HTMLButtonElement>('acctSubmit');
  if (submit) submit.textContent = next ? '请稍候…' : activeTab === 'login' ? '登录' : '创建账号';
}

function emailValue(): string {
  return (byId<HTMLInputElement>('acctEmail')?.value ?? '').trim().toLowerCase();
}

function passwordValue(): string {
  return byId<HTMLInputElement>('acctPassword')?.value ?? '';
}

function updateSendButton(): void {
  const btn = byId<HTMLButtonElement>('acctSendCode');
  if (!btn) return;
  const can = !busy && cooldown <= 0 && Boolean(emailValue()) && passwordValue().length >= 8 && activeTab === 'register';
  btn.disabled = !can;
  btn.textContent = cooldown > 0 ? `${cooldown}s 后重发` : codeSent ? '重新发送验证码' : '发送验证码';
}

function startCooldown(seconds: number): void {
  cooldown = seconds;
  updateSendButton();
  if (cooldownTimer !== null) window.clearInterval(cooldownTimer);
  cooldownTimer = window.setInterval(() => {
    cooldown -= 1;
    if (cooldown <= 0) {
      cooldown = 0;
      if (cooldownTimer !== null) window.clearInterval(cooldownTimer);
      cooldownTimer = null;
    }
    updateSendButton();
  }, 1000);
}

function switchTab(tab: Tab): void {
  activeTab = tab;
  codeSent = false;
  setError('');
  const isReg = tab === 'register';
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.acct-tab')) {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  }
  setHidden(byId<HTMLElement>('acctConfirmRow'), !isReg);
  setHidden(byId<HTMLElement>('acctCodeRow'), !isReg);
  setHidden(byId<HTMLElement>('acctSendRow'), !isReg);
  updateSendButton();
  setBusy(false);
}

// ---------------- Google Identity Services ----------------

interface GsiWindow extends Window {
  google?: {
    accounts?: {
      id?: {
        initialize: (opts: { client_id: string; callback: (resp: { credential?: string }) => void }) => void;
        renderButton: (parent: HTMLElement, opts: Record<string, unknown>) => void;
      };
    };
  };
}

function loadGsiScript(): Promise<void> {
  return new Promise((resolve, reject) => {
    if ((window as GsiWindow).google?.accounts?.id) {
      resolve();
      return;
    }
    const existing = document.querySelector<HTMLScriptElement>('script[data-gsi]');
    if (existing) {
      existing.addEventListener('load', () => resolve(), { once: true });
      existing.addEventListener('error', () => reject(new Error('GIS 脚本加载失败')), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.src = 'https://accounts.google.com/gsi/client';
    script.async = true;
    script.defer = true;
    script.dataset.gsi = '1';
    script.addEventListener('load', () => resolve(), { once: true });
    script.addEventListener('error', () => reject(new Error('GIS 脚本加载失败')), { once: true });
    document.head.append(script);
  });
}

async function mountGoogleButton(): Promise<void> {
  const host = byId<HTMLDivElement>('acctGoogle');
  const divider = byId<HTMLDivElement>('acctDivider');
  if (!host) return;
  if (!config.googleClientId) {
    host.hidden = true;
    if (divider) divider.hidden = true;
    return;
  }
  host.hidden = false;
  if (divider) divider.hidden = false;
  if (googleRendered) return;
  try {
    await loadGsiScript();
    const gis = (window as GsiWindow).google?.accounts?.id;
    if (!gis) throw new Error('GIS 不可用');
    gis.initialize({
      client_id: config.googleClientId,
      callback: (resp) => {
        if (resp.credential) void googleLogin(resp.credential);
      },
    });
    host.textContent = '';
    gis.renderButton(host, { theme: 'outline', size: 'large', width: 300, text: 'signin_with' });
    googleRendered = true;
  } catch {
    host.textContent = 'Google 登录暂时不可用（浏览器可能无法访问 accounts.google.com）';
    host.classList.add('acct-google-err');
    if (divider) divider.hidden = false;
  }
}

async function googleLogin(credential: string): Promise<void> {
  setError('');
  setBusy(true);
  try {
    const { ok, status, data } = await api<{ user?: PublicUser; error?: unknown }>('/api/auth/google', { credential });
    if (!ok || !data?.user) {
      setError(errorText(data, status));
      return;
    }
    applyUser(data.user);
    openProfile();
  } catch {
    setError('网络错误，请稍后再试。');
  } finally {
    setBusy(false);
  }
}

// ---------------- 邮箱注册 / 登录 ----------------

async function sendCode(): Promise<void> {
  setError('');
  const email = emailValue();
  const password = passwordValue();
  if (!email) {
    setError('请输入邮箱地址。');
    return;
  }
  if (password.length < 8) {
    setError('密码至少 8 位。');
    return;
  }
  setBusy(true);
  try {
    const { ok, status, data } = await api<{ ok?: boolean; resendAfter?: number; error?: unknown }>(
      '/api/auth/request-code',
      { email, locale: 'zh-CN' },
    );
    if (!ok) {
      setError(errorText(data, status));
      return;
    }
    codeSent = true;
    startCooldown(Number(data?.resendAfter ?? 60) || 60);
    setError('');
    const hint = byId<HTMLElement>('acctCodeHint');
    if (hint) hint.textContent = `验证码已发送到 ${email}，10 分钟内有效。`;
    const codeInput = byId<HTMLInputElement>('acctCode');
    codeInput?.focus();
  } catch {
    setError('网络错误，请稍后再试。');
  } finally {
    setBusy(false);
    updateSendButton();
  }
}

async function submitForm(ev: SubmitEvent): Promise<void> {
  ev.preventDefault();
  if (busy) return;
  setError('');
  const email = emailValue();
  const password = passwordValue();
  if (!email) {
    setError('请输入邮箱地址。');
    return;
  }
  if (password.length < 8) {
    setError('密码至少 8 位。');
    return;
  }
  if (activeTab === 'register') {
    const confirm = byId<HTMLInputElement>('acctConfirm')?.value ?? '';
    if (confirm !== password) {
      setError('两次输入的密码不一致。');
      return;
    }
    const code = (byId<HTMLInputElement>('acctCode')?.value ?? '').trim();
    if (!codeSent) {
      setError('请先点击「发送验证码」。');
      return;
    }
    if (code.length !== 6) {
      setError('请输入 6 位验证码。');
      return;
    }
    setBusy(true);
    try {
      const { ok, status, data } = await api<{ user?: PublicUser; error?: unknown }>('/api/auth/register', {
        email,
        password,
        code,
      });
      if (!ok || !data?.user) {
        setError(errorText(data, status));
        return;
      }
      applyUser(data.user);
      openProfile();
    } catch {
      setError('网络错误，请稍后再试。');
    } finally {
      setBusy(false);
    }
    return;
  }

  setBusy(true);
  try {
    const { ok, status, data } = await api<{ user?: PublicUser; error?: unknown }>('/api/auth/login', { email, password });
    if (!ok || !data?.user) {
      setError(errorText(data, status));
      return;
    }
    applyUser(data.user);
    openProfile();
  } catch {
    setError('网络错误，请稍后再试。');
  } finally {
    setBusy(false);
  }
}

// ---------------- 登录弹窗 DOM ----------------

const LOGIN_HTML = `
<div class="acct-modal" id="acctModal" hidden>
  <div class="acct-dialog" role="dialog" aria-modal="true" aria-labelledby="acctTitle">
    <div class="acct-head">
      <span class="acct-title" id="acctTitle">账户</span>
      <button id="acctClose" type="button" title="关闭（Esc）" aria-label="关闭">✕</button>
    </div>
    <div class="acct-tabs" role="tablist">
      <button class="acct-tab active" type="button" role="tab" data-tab="login">登录</button>
      <button class="acct-tab" type="button" role="tab" data-tab="register">注册</button>
    </div>
    <form class="acct-form" id="acctForm" novalidate>
      <label class="field"><span>邮箱</span>
        <input id="acctEmail" type="email" autocomplete="email" spellcheck="false" placeholder="you@example.com" required />
      </label>
      <label class="field"><span>密码</span>
        <input id="acctPassword" type="password" autocomplete="current-password" placeholder="至少 8 位" required />
      </label>
      <label class="field" id="acctConfirmRow" hidden><span>确认密码</span>
        <input id="acctConfirm" type="password" autocomplete="new-password" placeholder="再输入一次密码" />
      </label>
      <div class="acct-send-row" id="acctSendRow" hidden>
        <button id="acctSendCode" type="button">发送验证码</button>
        <span class="acct-muted">注册需要邮箱验证，验证码 10 分钟内有效</span>
      </div>
      <label class="field" id="acctCodeRow" hidden><span>邮箱验证码</span>
        <input id="acctCode" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code" placeholder="6 位数字" />
        <span class="acct-muted" id="acctCodeHint"></span>
      </label>
      <p class="acct-error" id="acctError" hidden></p>
      <button class="primary acct-submit" id="acctSubmit" type="submit">登录</button>
      <p class="acct-note">登录后可在个人中心查看剩余积分与充值；账号仅用于登录与积分归属，不会读取你的设备数据。</p>
      <div class="acct-google" id="acctGoogle" hidden></div>
      <div class="acct-divider" id="acctDivider" hidden><span>或</span></div>
    </form>
  </div>
</div>`;

function openLogin(tab: Tab): void {
  if (!loginModal) return;
  closeProfile();
  loginModal.hidden = false;
  switchTab(tab);
  const pw = byId<HTMLInputElement>('acctPassword');
  if (pw) {
    pw.autocomplete = tab === 'login' ? 'current-password' : 'new-password';
  }
  void mountGoogleButton();
  const email = byId<HTMLInputElement>('acctEmail');
  email?.focus();
}

function closeLogin(): void {
  if (loginModal) loginModal.hidden = true;
  setError('');
}

function buildLoginModal(): void {
  if (loginModal) return;
  const host = el('div');
  host.innerHTML = LOGIN_HTML;
  loginModal = host.firstElementChild as HTMLDivElement;
  document.body.append(loginModal);

  loginModal.addEventListener('click', (ev) => {
    if (ev.target === loginModal) closeLogin();
  });
  byId<HTMLButtonElement>('acctClose')?.addEventListener('click', closeLogin);
  byId<HTMLFormElement>('acctForm')?.addEventListener('submit', (ev) => {
    void submitForm(ev);
  });
  for (const btn of loginModal.querySelectorAll<HTMLButtonElement>('.acct-tab')) {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab === 'register' ? 'register' : 'login'));
  }
  byId<HTMLButtonElement>('acctSendCode')?.addEventListener('click', () => {
    void sendCode();
  });
  for (const input of loginModal.querySelectorAll<HTMLInputElement>('input')) {
    input.addEventListener('input', () => {
      setError('');
      updateSendButton();
    });
  }
}

// ---------------- 个人中心弹窗 ----------------

const PROFILE_HTML = `
<div class="acct-modal" id="acctProfile" hidden>
  <div class="acct-dialog acct-profile" role="dialog" aria-modal="true" aria-labelledby="profileTitle">
    <div class="acct-head">
      <span class="acct-title" id="profileTitle">个人中心</span>
      <button id="profileClose" type="button" title="关闭（Esc）" aria-label="关闭">✕</button>
    </div>
    <div class="acct-profile-body">
      <div class="acct-user">
        <div class="acct-avatar" id="profileAvatar">?</div>
        <div class="acct-user-info">
          <div class="acct-user-name" id="profileName">—</div>
          <div class="acct-user-mail" id="profileEmail">—</div>
          <div class="acct-user-meta" id="profileMeta"></div>
        </div>
      </div>
      <div class="acct-credits-card">
        <div class="acct-credits-top">
          <span class="acct-credits-label">云端 AI 剩余积分</span>
          <button class="acct-link-btn" id="profileRefresh" type="button" title="刷新剩余积分">刷新</button>
        </div>
        <div class="acct-credits-num"><b id="profileCredits">—</b><span>积分</span></div>
        <div class="acct-credits-note">每次向「WebHDC 云端」提问消耗 1 积分；一次提问中模型调用工具后的后续轮不重复扣费。</div>
        <div class="acct-credits-actions">
          <button class="primary" id="profileBuy" type="button">充值 / 购买积分</button>
        </div>
        <p class="acct-profile-status" id="profileStatus" hidden></p>
      </div>
      <div class="acct-profile-foot">
        <p class="acct-note">积分与当前浏览器绑定（浏览器本地 clientId）：清除站点数据、换浏览器或换设备后，积分不会自动跟随账号迁移。</p>
        <button id="profileLogout" type="button">退出登录</button>
      </div>
    </div>
  </div>
</div>`;

function setProfileStatus(text: string, isError = false): void {
  const p = byId<HTMLParagraphElement>('profileStatus');
  if (!p) return;
  p.textContent = text;
  p.hidden = !text;
  p.classList.toggle('err', isError);
}

function renderProfile(): void {
  if (!user) return;
  const name = user.name || user.email.split('@')[0];
  const nameEl = byId<HTMLElement>('profileName');
  const mailEl = byId<HTMLElement>('profileEmail');
  const metaEl = byId<HTMLElement>('profileMeta');
  const avatarEl = byId<HTMLElement>('profileAvatar');
  if (nameEl) nameEl.textContent = name;
  if (mailEl) mailEl.textContent = user.email;
  const providerLabel = user.provider === 'google' ? 'Google 登录' : '邮箱登录';
  const parts = [providerLabel, `注册于 ${fmtDate(user.createdAt)}`];
  if (user.loginCount > 1) parts.push(`已登录 ${user.loginCount} 次`);
  if (metaEl) metaEl.textContent = parts.join(' · ');
  if (avatarEl) {
    avatarEl.textContent = '';
    if (user.picture && /^https:\/\//u.test(user.picture)) {
      const img = document.createElement('img');
      img.src = user.picture;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', () => {
        avatarEl.textContent = name.slice(0, 1).toUpperCase();
      });
      avatarEl.append(img);
    } else {
      avatarEl.textContent = name.slice(0, 1).toUpperCase();
    }
  }
}

function setProfileCredits(n: number | null): void {
  const elNode = byId<HTMLElement>('profileCredits');
  if (elNode) elNode.textContent = n === null ? '—' : String(n);
}

async function refreshProfileCredits(): Promise<void> {
  const n = await fetchCredits();
  setProfileCredits(n);
}

function openProfile(): void {
  if (!profileModal || !user) return;
  closeLogin();
  setProfileStatus('');
  renderProfile();
  profileModal.hidden = false;
  setProfileCredits(null);
  void refreshProfileCredits();
  byId<HTMLButtonElement>('profileClose')?.focus();
}

function closeProfile(): void {
  if (profileModal) profileModal.hidden = true;
  setProfileStatus('');
}

async function buyCredits(): Promise<void> {
  const btn = byId<HTMLButtonElement>('profileBuy');
  if (!btn || buying) return;
  buying = true;
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = '正在创建支付…';
  setProfileStatus('');
  const r = await startCheckout();
  buying = false;
  btn.disabled = false;
  btn.textContent = prev;
  if (r.url) {
    window.open(r.url, '_blank', 'noopener,noreferrer');
    setProfileStatus('已在新标签页打开 Stripe 支付页面。支付完成后回到本页，余额会自动刷新；如未刷新请点「刷新」。');
  } else {
    setProfileStatus(r.error ?? '支付暂不可用，请稍后再试。', true);
  }
}

async function logout(): Promise<void> {
  await api('/api/auth/logout', {});
  applyUser(null);
}

function buildProfileModal(): void {
  if (profileModal) return;
  const host = el('div');
  host.innerHTML = PROFILE_HTML;
  profileModal = host.firstElementChild as HTMLDivElement;
  document.body.append(profileModal);

  profileModal.addEventListener('click', (ev) => {
    if (ev.target === profileModal) closeProfile();
  });
  byId<HTMLButtonElement>('profileClose')?.addEventListener('click', closeProfile);
  byId<HTMLButtonElement>('profileRefresh')?.addEventListener('click', () => {
    void refreshProfileCredits();
  });
  byId<HTMLButtonElement>('profileBuy')?.addEventListener('click', () => {
    void buyCredits();
  });
  byId<HTMLButtonElement>('profileLogout')?.addEventListener('click', () => {
    void logout();
  });
}

// ---------------- 状态同步 ----------------

function applyUser(next: PublicUser | null): void {
  user = next;
  const btn = byId<HTMLButtonElement>('btnAccount');
  const label = byId<HTMLSpanElement>('acctLabel');
  if (label) {
    label.textContent = user ? (user.name || user.email.split('@')[0]) : '登录';
  }
  if (btn) {
    btn.classList.toggle('on', Boolean(user));
    btn.title = user ? '个人中心' : '登录 / 注册';
  }
  if (!user) {
    closeProfile();
  } else if (loginModal && !loginModal.hidden) {
    closeLogin();
  }
}

async function refreshMe(): Promise<void> {
  try {
    const { ok, data } = await api<{ user: PublicUser | null }>('/api/auth/me');
    if (ok) applyUser(data?.user ?? null);
  } catch {
    // 忽略网络错误
  }
}

async function loadConfig(): Promise<void> {
  try {
    const { ok, data } = await api<AuthConfig>('/api/auth/config');
    if (ok && data) {
      config = { googleClientId: data.googleClientId || '', kvReady: Boolean(data.kvReady) };
    }
  } catch {
    // 忽略
  }
}

export async function initAccount(): Promise<void> {
  if (!byId<HTMLButtonElement>('btnAccount')) return;
  buildLoginModal();
  buildProfileModal();

  byId<HTMLButtonElement>('btnAccount')?.addEventListener('click', () => {
    if (user) openProfile();
    else openLogin('login');
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (loginModal && !loginModal.hidden) closeLogin();
    if (profileModal && !profileModal.hidden) closeProfile();
  });

  onCredits((n) => setProfileCredits(n));
  window.addEventListener('focus', () => {
    if (profileModal && !profileModal.hidden) void refreshProfileCredits();
  });

  await Promise.all([loadConfig(), refreshMe()]);
  applyUser(user);
}
