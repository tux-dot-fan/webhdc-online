// WebHDC 云端积分（服务端模型代理 /api/agent 的客户端侧辅助）
// - clientId 是浏览器本地生成的匿名标识（localStorage），积分记在服务端 KV：credits:<clientId>
// - 购买：POST /api/agent/checkout → Stripe Checkout URL

const CLIENT_ID_KEY = 'webhdc.agent.clientId';
const CREDITS_EVENT = 'webhdc:credits';
const PENDING_KEY = 'webhdc.agent.pendingPurchase';

/** 全站共享的语言偏好（个人页语言下拉写入，登录/发信/支付 locale 共用） */
export function readSavedLocale(): string {
  try {
    return localStorage.getItem('webhdc.lang') || 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

let cachedCredits: number | null = null;

export interface PendingPurchase {
  /** 下单前已显示的积分（未知则为 null），用于判断 webhook 是否已入账 */
  before: number | null;
  at: number;
}

export function readPendingPurchase(): PendingPurchase | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { before?: unknown; at?: unknown };
    const before = typeof parsed.before === 'number' && Number.isFinite(parsed.before) ? parsed.before : null;
    const at = typeof parsed.at === 'number' && Number.isFinite(parsed.at) ? parsed.at : 0;
    return { before, at };
  } catch {
    return null;
  }
}

export function clearPendingPurchase(): void {
  try {
    localStorage.removeItem(PENDING_KEY);
  } catch {
    // 忽略
  }
}

function savePendingPurchase(): void {
  try {
    const pending: PendingPurchase = { before: cachedCredits, at: Date.now() };
    localStorage.setItem(PENDING_KEY, JSON.stringify(pending));
  } catch {
    // 忽略
  }
}

type CreditsListener = (credits: number) => void;

export function getClientId(): string {
  try {
    let id = localStorage.getItem(CLIENT_ID_KEY);
    if (!id) {
      id = typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(CLIENT_ID_KEY, id);
    }
    return id;
  } catch {
    return `c-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  }
}

export function notifyCredits(credits: number): void {
  if (!Number.isFinite(credits)) return;
  cachedCredits = Math.max(0, Math.floor(credits));
  window.dispatchEvent(new CustomEvent<number>(CREDITS_EVENT, { detail: cachedCredits }));
}

export function onCredits(cb: CreditsListener): void {
  window.addEventListener(CREDITS_EVENT, (ev) => {
    const detail = (ev as CustomEvent<number>).detail;
    if (typeof detail === 'number') cb(detail);
  });
}

export async function fetchCredits(): Promise<number | null> {
  try {
    const res = await fetch(`/api/agent/credits?clientId=${encodeURIComponent(getClientId())}`);
    if (!res.ok) return null;
    const data = (await res.json()) as { credits?: number };
    if (typeof data.credits === 'number') {
      notifyCredits(data.credits);
      return data.credits;
    }
    return null;
  } catch {
    return null;
  }
}

export interface CheckoutResult {
  url?: string;
  error?: string;
}

export async function startCheckout(locale?: string): Promise<CheckoutResult> {
  try {
    const res = await fetch('/api/agent/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clientId: getClientId(), locale: locale ?? readSavedLocale() }),
    });
    const data = (await res.json().catch(() => ({}))) as { url?: string; error?: { message?: string } | string };
    if (!res.ok || !data.url) {
      const msg = typeof data.error === 'string' ? data.error : data.error?.message;
      const zh: Record<string, string> = {
        'Payments are not configured yet.': '充值暂未开放（支付渠道尚未配置），请稍后再试。',
        'Could not create checkout session.': '创建支付会话失败，请稍后再试。',
        'Hosted Agent KV namespace is not bound.': '服务端存储未配置，请稍后再试。',
      };
      return { error: msg ? (zh[msg] ?? msg) : `无法创建支付会话（HTTP ${res.status}）` };
    }
    savePendingPurchase();
    return { url: data.url };
  } catch (e) {
    return { error: e instanceof Error ? e.message : '网络错误' };
  }
}

export interface Pricing {
  freeCredits: number;
  creditsPerPurchase: number;
  amount: number;
  currency: string;
  fixedPrice: boolean;
  stripeReady: boolean;
  externalReady: boolean;
}

export async function fetchPricing(): Promise<Pricing | null> {
  try {
    const res = await fetch('/api/agent/pricing');
    if (!res.ok) return null;
    const data = (await res.json()) as Partial<Pricing>;
    if (typeof data.creditsPerPurchase !== 'number' || typeof data.amount !== 'number') return null;
    return {
      freeCredits: Number(data.freeCredits) || 0,
      creditsPerPurchase: data.creditsPerPurchase,
      amount: data.amount,
      currency: String(data.currency || 'cny'),
      fixedPrice: Boolean(data.fixedPrice),
      stripeReady: Boolean(data.stripeReady),
      externalReady: Boolean(data.externalReady),
    };
  } catch {
    return null;
  }
}

const CURRENCY_SYMBOL: Record<string, string> = { cny: '¥', usd: '$', hkd: 'HK$', eur: '€', gbp: '£', jpy: '¥', sgd: 'S$', twd: 'NT$', krw: '₩' };

/** 主币种单位金额 → 展示字符串（¥9.90 / $1.99；JPY/KRW 不显示小数） */
export function formatMoney(amount: number, currency: string): string {
  const cur = currency.toLowerCase();
  const symbol = CURRENCY_SYMBOL[cur] ?? `${cur.toUpperCase()} `;
  const zeroDecimal = cur === 'jpy' || cur === 'krw';
  return `${symbol}${zeroDecimal ? Math.round(amount) : amount.toFixed(2)}`;
}
