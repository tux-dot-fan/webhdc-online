// 管理后台配置（KV admin:config，可由 /admin 局部更新；env 作为默认值）
import type { AuthEnv } from './auth';

export interface AdminConfig {
  upstreamUrl: string;
  upstreamApiKey: string;
  model: string;
  freeCredits: number;
  creditsPerPurchase: number;
  stripeSecretKey: string;
  stripePriceId: string;
  stripeWebhookSecret: string;
  checkoutUrl: string;
  googleClientId: string;
}

export const ADMIN_STRING_KEYS = [
  'upstreamUrl',
  'upstreamApiKey',
  'model',
  'stripeSecretKey',
  'stripePriceId',
  'stripeWebhookSecret',
  'checkoutUrl',
  'googleClientId',
] as const;

export const ADMIN_NUMBER_KEYS = ['freeCredits', 'creditsPerPurchase'] as const;

function intOr(value: unknown, fallback: number): number {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) ? Math.max(0, n) : fallback;
}

export function defaultConfig(env: AuthEnv): AdminConfig {
  return {
    upstreamUrl: String(env.AGENT_UPSTREAM_URL ?? ''),
    upstreamApiKey: String(env.AGENT_UPSTREAM_API_KEY ?? ''),
    model: String(env.AGENT_MODEL ?? 'gpt-4o-mini'),
    freeCredits: intOr(env.AGENT_FREE_CREDITS, 3),
    creditsPerPurchase: intOr(env.AGENT_CREDITS_PER_PURCHASE, 100),
    stripeSecretKey: String(env.STRIPE_SECRET_KEY ?? ''),
    stripePriceId: String(env.STRIPE_PRICE_ID ?? ''),
    stripeWebhookSecret: String(env.STRIPE_WEBHOOK_SECRET ?? ''),
    checkoutUrl: '',
    googleClientId: String(env.GOOGLE_CLIENT_ID ?? ''),
  };
}

export async function readConfig(env: AuthEnv): Promise<AdminConfig> {
  const cfg = defaultConfig(env);
  if (env.AGENT_KV) {
    try {
      const raw = await env.AGENT_KV.get('admin:config');
      if (raw) {
        const stored = JSON.parse(raw) as Partial<AdminConfig>;
        for (const key of ADMIN_STRING_KEYS) {
          if (typeof stored[key] === 'string') cfg[key] = stored[key];
        }
        for (const key of ADMIN_NUMBER_KEYS) {
          if (typeof stored[key] === 'number' && Number.isFinite(stored[key])) cfg[key] = stored[key];
        }
      }
    } catch {
      // 损坏的配置回退到 env 默认值
    }
  }
  return cfg;
}

/** 局部更新：只覆盖 body 中出现的 key，其余保持不变 */
export async function patchConfig(env: AuthEnv, body: Record<string, unknown>): Promise<AdminConfig> {
  const cfg = await readConfig(env);
  for (const key of ADMIN_STRING_KEYS) {
    if (key in body) cfg[key] = String(body[key] ?? '').trim();
  }
  for (const key of ADMIN_NUMBER_KEYS) {
    if (key in body) {
      const n = Number(body[key]);
      if (Number.isFinite(n)) cfg[key] = Math.max(0, Math.floor(n));
    }
  }
  await env.AGENT_KV!.put('admin:config', JSON.stringify(cfg));
  return cfg;
}
