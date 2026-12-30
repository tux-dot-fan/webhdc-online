// 顶栏账户入口：未登录 → 登录/注册弹窗；已登录 → 下拉菜单（个人中心链接 /account、退出登录）
// 后端接口：/api/auth/{config,me,request-code,register,login,logout,google}（见 worker/api.ts）
// 个人中心是独立页面（account.html + src/account-page.ts → /account）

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

let loginModal: HTMLDivElement | null = null;
let menu: HTMLDivElement | null = null;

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

/** 与个人页共用的语言偏好（localStorage webhdc.lang，默认 zh-CN） */
function savedLocale(): string {
  try {
    return localStorage.getItem('webhdc.lang') || 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

/** 登录成功后的跳转：支持 ?next=/account（只允许站内路径） */
function redirectNext(): void {
  const next = new URLSearchParams(location.search).get('next') ?? '';
  if (next.startsWith('/') && !next.startsWith('//')) {
    location.assign(next);
  }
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
    redirectNext();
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
      { email, locale: savedLocale() },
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
      redirectNext();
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
    redirectNext();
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
  closeMenu();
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

// ---------------- 已登录下拉菜单 ----------------

function closeMenu(): void {
  if (menu) menu.hidden = true;
}

function positionMenu(): void {
  const btn = byId<HTMLButtonElement>('btnAccount');
  if (!btn || !menu) return;
  const rect = btn.getBoundingClientRect();
  menu.style.top = `${Math.round(rect.bottom + 8)}px`;
  const width = 240;
  const left = Math.min(window.innerWidth - width - 12, Math.max(12, Math.round(rect.right - width)));
  menu.style.left = `${left}px`;
}

function renderMenu(): void {
  if (!menu || !user) return;
  menu.textContent = '';
  const head = el('div', 'acct-menu-head');
  head.append(el('div', 'acct-menu-email', user.email));
  head.append(el('div', 'acct-menu-sub', user.provider === 'google' ? 'Google 登录' : '邮箱登录'));
  menu.append(head);

  const profileLink = el('a', 'acct-menu-item', '个人中心');
  profileLink.href = '/account';
  profileLink.append(el('span', 'acct-menu-arrow', '→'));
  menu.append(profileLink);

  const out = el('button', 'acct-menu-item acct-menu-logout', '退出登录');
  out.type = 'button';
  out.addEventListener('click', () => {
    void logout();
  });
  menu.append(out);
}

async function logout(): Promise<void> {
  await api('/api/auth/logout', {});
  applyUser(null);
}

function buildMenu(): void {
  if (menu) return;
  menu = el('div', 'acct-menu');
  menu.hidden = true;
  document.body.append(menu);
  document.addEventListener('click', (ev) => {
    const btn = byId<HTMLButtonElement>('btnAccount');
    const target = ev.target as Node;
    if (menu && !menu.hidden && !menu.contains(target) && target !== btn && !btn?.contains(target)) {
      closeMenu();
    }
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
  closeMenu();
  if (user && loginModal && !loginModal.hidden) closeLogin();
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
  buildMenu();

  byId<HTMLButtonElement>('btnAccount')?.addEventListener('click', () => {
    if (!user) {
      openLogin('login');
      return;
    }
    renderMenu();
    if (menu) {
      menu.hidden = !menu.hidden;
      if (!menu.hidden) positionMenu();
    }
  });

  document.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Escape') return;
    if (loginModal && !loginModal.hidden) closeLogin();
    closeMenu();
  });
  window.addEventListener('resize', closeMenu);

  await Promise.all([loadConfig(), refreshMe()]);
  applyUser(user);

  const params = new URLSearchParams(location.search);
  if (params.get('login') === '1' && !user) {
    params.delete('login');
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
    openLogin('login');
  }
}
