// /admin 管理后台（独立静态页面，noindex）
// 与 WebADB.online 的 /admin 功能对应：模型服务 / Google 登录 / 积分规则 / 支付 / 用户统计 / 手动充值
// 所有配置通过 /api/admin/config 局部保存（只提交当前分区的字段）。

const TOKEN_KEY = 'webhdc.admin.token';

interface AdminConfig {
  upstreamUrl: string;
  upstreamApiKey: string;
  model: string;
  freeCredits: number;
  creditsPerPurchase: number;
  stripeSecretKey: string;
  stripePriceId: string;
  stripeAmount: number;
  stripeCurrency: string;
  stripeWebhookSecret: string;
  checkoutUrl: string;
  googleClientId: string;
}

interface Stats {
  totalUsers: number;
  googleUsers: number;
  emailUsers: number;
  totalLogins: number;
  active7d: number;
  new7d: number;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  provider: string;
  createdAt: string;
  lastLoginAt: string;
  loginCount: number;
}

type Section = 'model' | 'google' | 'credits' | 'payments' | 'users' | 'topup';

const SECTION_FIELDS: Record<Exclude<Section, 'users' | 'topup'>, string[]> = {
  model: ['upstreamUrl', 'upstreamApiKey', 'model'],
  google: ['googleClientId'],
  credits: ['freeCredits', 'creditsPerPurchase'],
  payments: ['stripeSecretKey', 'stripePriceId', 'stripeAmount', 'stripeCurrency', 'stripeWebhookSecret', 'checkoutUrl'],
};

const FIELD_IDS: Record<string, string> = {
  upstreamUrl: 'cfgUpstreamUrl',
  upstreamApiKey: 'cfgUpstreamApiKey',
  model: 'cfgModel',
  googleClientId: 'cfgGoogleClientId',
  freeCredits: 'cfgFreeCredits',
  creditsPerPurchase: 'cfgCreditsPerPurchase',
  stripeSecretKey: 'cfgStripeSecretKey',
  stripePriceId: 'cfgStripePriceId',
  stripeAmount: 'cfgStripeAmount',
  stripeCurrency: 'cfgStripeCurrency',
  stripeWebhookSecret: 'cfgStripeWebhookSecret',
  checkoutUrl: 'cfgCheckoutUrl',
};

let token = '';
let config: AdminConfig | null = null;
let gateMode: 'login' | 'setup' = 'login';

function $(id: string): HTMLElement | null {
  return document.getElementById(id);
}

function setText(id: string, text: string): void {
  const node = $(id);
  if (node) node.textContent = text;
}

function setMessage(text: string, isError = false): void {
  const msg = $('adminMsg');
  if (msg) {
    msg.textContent = text;
    msg.style.color = isError ? 'var(--danger)' : '';
  }
}

function setGateError(text: string): void {
  setText('gateErr', text);
}

function showGate(): void {
  $('adminGate')?.classList.remove('hidden');
  $('adminApp')?.classList.add('hidden');
  $('adminLogout')?.classList.add('hidden');
}

function showApp(): void {
  $('adminGate')?.classList.add('hidden');
  $('adminApp')?.classList.remove('hidden');
  $('adminLogout')?.classList.remove('hidden');
}

async function adminApi<T>(path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: T | null }> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (res.status === 401 && token) {
    // 会话失效：回到登录
    token = '';
    try {
      localStorage.removeItem(TOKEN_KEY);
    } catch { /* ignore */ }
    showGate();
    setGateError('登录已失效，请重新输入管理密码。');
  }
  return { ok: res.ok, status: res.status, data: data as T | null };
}

function fillConfig(cfg: AdminConfig): void {
  config = cfg;
  for (const [key, id] of Object.entries(FIELD_IDS)) {
    const node = document.getElementById(id) as HTMLInputElement | null;
    if (!node) continue;
    const value = (cfg as unknown as Record<string, unknown>)[key];
    node.value = value === undefined || value === null ? '' : String(value);
  }
  const payStatus = document.getElementById('payStatus');
  if (payStatus) {
    const item = (ok: boolean, label: string): string => `${ok ? '✅' : '❌'} ${label}`;
    const priceOk = Boolean(cfg.stripePriceId) || cfg.stripeAmount > 0;
    const inv = item(Boolean(cfg.stripeSecretKey), 'Stripe Secret Key') + ' · '
      + item(priceOk, cfg.stripePriceId ? 'Stripe Price ID（固定价格）' : `动态价格 ${cfg.stripeAmount || 0} ${(cfg.stripeCurrency || 'cny').toUpperCase()} / ${cfg.creditsPerPurchase} 积分`) + ' · '
      + item(Boolean(cfg.stripeWebhookSecret), 'Webhook Signing Secret') + ' · '
      + item(Boolean(cfg.checkoutUrl), '外部支付链接（可选）');
    const ready = Boolean(cfg.stripeSecretKey && priceOk) || Boolean(cfg.checkoutUrl);
    payStatus.textContent = `当前配置：${inv} ｜ 充值${ready ? '可用' : '不可用（需要 Secret Key + 价格，或外部支付链接）'}`;
  }
}

async function loadConfig(): Promise<boolean> {
  const { ok, data } = await adminApi<{ config: AdminConfig }>('/api/admin/config');
  if (!ok || !data?.config) return false;
  fillConfig(data.config);
  return true;
}

function sectionOf(button: HTMLElement): Section {
  return (button.dataset.sec ?? 'model') as Section;
}

function selectSection(sec: Section): void {
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.sidenav button')) {
    btn.classList.toggle('active', btn.dataset.sec === sec);
  }
  for (const secEl of document.querySelectorAll<HTMLElement>('.section')) {
    secEl.hidden = secEl.dataset.sec !== sec;
  }
  setMessage('');
  if (sec === 'users') void loadStats();
}

async function saveSection(sec: Exclude<Section, 'users' | 'topup'>, button: HTMLButtonElement): Promise<void> {
  if (!config) return;
  setMessage('');
  const body: Record<string, unknown> = {};
  for (const key of SECTION_FIELDS[sec]) {
    const node = document.getElementById(FIELD_IDS[key]) as HTMLInputElement | null;
    if (!node) continue;
    if (key === 'freeCredits' || key === 'creditsPerPurchase' || key === 'stripeAmount') {
      body[key] = Number(node.value);
    } else {
      body[key] = node.value.trim();
    }
  }
  button.disabled = true;
  const prev = button.textContent;
  button.textContent = '保存中…';
  try {
    const { ok, data } = await adminApi<{ config?: AdminConfig; error?: unknown }>('/api/admin/config', body);
    if (!ok || !data?.config) {
      setMessage('保存失败：' + (typeof data?.error === 'string' ? data.error : '未授权或服务异常'), true);
      return;
    }
    fillConfig(data.config);
    setMessage('已保存。');
  } catch {
    setMessage('网络错误，保存失败。', true);
  } finally {
    button.disabled = false;
    button.textContent = prev;
  }
}

function escapeHtml(src: string): string {
  return src.replace(/[&<>"']/gu, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

function fmtTime(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

async function loadStats(): Promise<void> {
  const statsEl = $('userStats');
  const bodyEl = $('usersBody');
  if (statsEl) statsEl.innerHTML = '<div class="muted">加载中…</div>';
  try {
    const { ok, data } = await adminApi<{ stats: Stats; users: UserRow[] }>('/api/admin/stats');
    if (!ok || !data) {
      setMessage('加载用户统计失败。', true);
      return;
    }
    const s = data.stats;
    const cards: Array<[string, number]> = [
      ['总用户', s.totalUsers],
      ['邮箱注册', s.emailUsers],
      ['Google 登录', s.googleUsers],
      ['近 7 天新增', s.new7d],
      ['近 7 天活跃', s.active7d],
      ['累计登录', s.totalLogins],
    ];
    if (statsEl) {
      statsEl.innerHTML = cards
        .map(([label, value]) => `<div class="stat"><b>${value}</b><span>${label}</span></div>`)
        .join('');
    }
    if (bodyEl) {
      bodyEl.innerHTML = data.users.length
        ? data.users
          .map((u) => `<tr><td>${escapeHtml(u.email)}</td><td>${escapeHtml(u.name || '')}</td>`
            + `<td>${escapeHtml(u.provider)}</td><td>${fmtTime(u.createdAt)}</td>`
            + `<td>${fmtTime(u.lastLoginAt)}</td><td>${u.loginCount}</td></tr>`)
          .join('')
        : '<tr><td colspan="6" class="muted">暂无用户</td></tr>';
    }
    setText('usersNote', `共 ${data.users.length} 条${data.users.length >= 200 ? '（最多显示 200 条）' : ''}`);
  } catch {
    setMessage('网络错误，加载用户统计失败。', true);
  }
}

async function doTopup(): Promise<void> {
  const clientId = (document.getElementById('topupClient') as HTMLInputElement | null)?.value.trim() ?? '';
  const amount = Number((document.getElementById('topupAmount') as HTMLInputElement | null)?.value ?? '');
  const result = $('topupResult');
  if (!clientId) {
    if (result) result.textContent = '请输入 clientId';
    return;
  }
  if (!Number.isFinite(amount)) {
    if (result) result.textContent = '积分数必须是数字';
    return;
  }
  if (result) result.textContent = '提交中…';
  try {
    const { ok, data } = await adminApi<{ credits?: number; error?: unknown }>('/api/admin/topup', { clientId, credits: amount });
    if (!ok || typeof data?.credits !== 'number') {
      if (result) result.textContent = '充值失败：' + (typeof data?.error === 'string' ? data.error : '请检查输入');
      return;
    }
    if (result) result.textContent = `已更新，当前余额 ${data.credits} 积分`;
  } catch {
    if (result) result.textContent = '网络错误';
  }
}

async function enterApp(): Promise<void> {
  const ok = await loadConfig();
  if (!ok) {
    showGate();
    return;
  }
  showApp();
  setText('webhookUrl', `${location.origin}/api/agent/webhook`);
  selectSection('model');
}

interface AdminStatus {
  kv?: boolean;
  needsSetup?: boolean;
  configured?: boolean;
}

async function boot(): Promise<void> {
  // 先看是否已完成初始化
  let status: AdminStatus | null = null;
  try {
    const res = await fetch('/api/admin/status');
    status = (await res.json()) as AdminStatus;
  } catch {
    setGateError('无法连接服务器，请稍后重试。');
    showGate();
    return;
  }
  if (!status?.kv) {
    setGateError('AGENT_KV 尚未绑定：请先在 wrangler.jsonc 配置 KV 并重新部署。');
    showGate();
    return;
  }
  gateMode = status.needsSetup ? 'setup' : 'login';
  if (gateMode === 'setup') {
    setText('gateTitle', '首次设置管理密码');
    setText('gateDesc', '还没有设置过管理密码。请设置一个至少 8 位的密码并妥善保存（忘记只能清空 KV 的 admin:tokenHash 重置）。');
    setText('gateSubmit', '设置并进入');
    $('gateConfirmRow')?.classList.remove('hidden');
    showGate();
  } else {
    try {
      token = localStorage.getItem(TOKEN_KEY) ?? '';
    } catch {
      token = '';
    }
    if (token) {
      const probe = await adminApi('/api/admin/config');
      if (probe.ok) {
        await enterApp();
        return;
      }
      token = '';
      setGateError('');
    }
    showGate();
  }
  const tokenInput = document.getElementById('gateToken') as HTMLInputElement | null;
  tokenInput?.focus();
}

// ---------------- 事件绑定 ----------------

$('gateForm')?.addEventListener('submit', (ev) => {
  ev.preventDefault();
  void handleGateSubmit();
});

async function handleGateSubmit(): Promise<void> {
  const pw = (document.getElementById('gateToken') as HTMLInputElement | null)?.value ?? '';
  const confirm = (document.getElementById('gateConfirm') as HTMLInputElement | null)?.value ?? '';
  setGateError('');
  if (pw.length < 8) {
    setGateError('密码至少 8 位。');
    return;
  }
  const submit = $('gateSubmit') as HTMLButtonElement | null;
  if (submit) submit.disabled = true;
  try {
    if (gateMode === 'setup') {
      if (pw !== confirm) {
        setGateError('两次输入的密码不一致。');
        return;
      }
      const { ok, status, data } = await adminApi<{ error?: { message?: string } }>('/api/admin/setup', { token: pw });
      if (!ok) {
        setGateError(data?.error?.message ?? `设置失败（HTTP ${status}）`);
        return;
      }
      token = pw;
    } else {
      token = pw;
    }
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch { /* ignore */ }
    const ok = await loadConfig();
    if (!ok) {
      token = '';
      setGateError('密码错误。');
      return;
    }
    showApp();
    setText('webhookUrl', `${location.origin}/api/agent/webhook`);
    selectSection('model');
    // 清空输入
    const t = document.getElementById('gateToken') as HTMLInputElement | null;
    if (t) t.value = '';
  } catch {
    setGateError('网络错误，请稍后再试。');
  } finally {
    if (submit) submit.disabled = false;
  }
}

$('adminLogout')?.addEventListener('click', () => {
  token = '';
  config = null;
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch { /* ignore */ }
  showGate();
});

for (const btn of document.querySelectorAll<HTMLButtonElement>('.sidenav button')) {
  btn.addEventListener('click', () => selectSection(sectionOf(btn)));
}

for (const btn of document.querySelectorAll<HTMLButtonElement>('[data-save]')) {
  btn.addEventListener('click', () => {
    const sec = btn.dataset.save as Exclude<Section, 'users' | 'topup'>;
    void saveSection(sec, btn);
  });
}

$('usersRefresh')?.addEventListener('click', () => { void loadStats(); });
$('topupBtn')?.addEventListener('click', () => { void doTopup(); });

void boot();
