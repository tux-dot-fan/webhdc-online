// /api/* 路由：认证（邮箱验证码 + Google）、管理后台、积分与 Stripe 支付
// 结构参照 WebADB.online 的实现（docs/auth-and-payments.md），按 WebHDC 单 Worker 结构合并为一个路由函数。
import {
  type AuthEnv,
  type StoredUser,
  clearSessionCookie,
  createSession,
  createUser,
  getCookie,
  getSession,
  getUserByEmail,
  getUserByGoogle,
  hashPassword,
  json,
  randomToken,
  readJson,
  saveUser,
  sessionCookie,
  sha256Hex,
  toPublicUser,
  touchLogin,
  verifyPassword,
  SESSION_COOKIE,
} from './lib/auth';
import { readConfig, patchConfig } from './lib/config';
import { sendVerificationCode } from './lib/mail';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const CODE_TTL_SECONDS = 10 * 60;
const RESEND_COOLDOWN_SECONDS = 60;
const MAX_CODE_ATTEMPTS = 5;
const STRIPE_TOLERANCE_SECONDS = 300;

const UPSTREAM_FAIL = 422;
const NOT_CONFIGURED = 503;

function kvMissing(): Response {
  return json({ error: 'Authentication storage is not configured.' }, 503);
}

async function adminAuthorized(request: Request, env: AuthEnv): Promise<boolean> {
  if (!env.AGENT_KV) return false;
  const header = request.headers.get('Authorization') ?? '';
  const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
  if (!token) return false;
  const expected = await env.AGENT_KV.get('admin:tokenHash');
  if (!expected) return false;
  return (await sha256Hex(token)) === expected;
}

// ---------------- /api/auth/* ----------------

async function authConfig(env: AuthEnv): Promise<Response> {
  const cfg = await readConfig(env);
  return json({ googleClientId: cfg.googleClientId, kvReady: Boolean(env.AGENT_KV) });
}

async function authMe(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return kvMissing();
  const session = await getSession(request, env);
  if (!session) return json({ user: null });
  return json({ user: toPublicUser(session.user) });
}

async function authRequestCode(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return kvMissing();
  const body = await readJson(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const locale = typeof body.locale === 'string' ? body.locale.trim().slice(0, 20) : '';
  if (!EMAIL_RE.test(email)) return json({ error: 'Please enter a valid email address.' }, 400);
  const existing = await getUserByEmail(env, email);
  if (existing) return json({ error: 'An account with this email already exists.' }, 409);

  const cooldownKey = `auth:code:cooldown:${email}`;
  if (await env.AGENT_KV.get(cooldownKey)) {
    return json({ error: 'Please wait a moment before requesting another code.' }, 429);
  }

  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const code = String((((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0) % 1000000).padStart(6, '0');
  const salt = randomToken(8);
  const record = {
    hash: await sha256Hex(`${email}:${code}:${salt}`),
    salt,
    attempts: 0,
    expiresAt: Date.now() + CODE_TTL_SECONDS * 1000,
  };
  const codeKey = `auth:code:register:${email}`;
  await env.AGENT_KV.put(codeKey, JSON.stringify(record), { expirationTtl: CODE_TTL_SECONDS });
  try {
    await sendVerificationCode(env, email, code, locale);
  } catch (e) {
    await env.AGENT_KV.delete(codeKey);
    return json({ error: e instanceof Error ? e.message : 'Could not send verification email.' }, UPSTREAM_FAIL);
  }
  await env.AGENT_KV.put(cooldownKey, '1', { expirationTtl: RESEND_COOLDOWN_SECONDS });
  return json({ ok: true, expiresIn: CODE_TTL_SECONDS, resendAfter: RESEND_COOLDOWN_SECONDS });
}

async function authRegister(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return kvMissing();
  const body = await readJson(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 80) : '';
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!EMAIL_RE.test(email)) return json({ error: 'Please enter a valid email address.' }, 400);
  if (password.length < 8) return json({ error: 'Password must be at least 8 characters.' }, 400);
  if (password.length > 200) return json({ error: 'Password is too long.' }, 400);
  const existing = await getUserByEmail(env, email);
  if (existing) return json({ error: 'An account with this email already exists.' }, 409);

  const codeKey = `auth:code:register:${email}`;
  const rawRecord = await env.AGENT_KV.get(codeKey);
  if (!rawRecord) return json({ error: 'Please request a verification code first.' }, 400);
  let record: { hash: string; salt: string; attempts: number; expiresAt: number };
  try {
    record = JSON.parse(rawRecord) as { hash: string; salt: string; attempts: number; expiresAt: number };
  } catch {
    await env.AGENT_KV.delete(codeKey);
    return json({ error: 'Verification code is invalid or expired.' }, 400);
  }
  if (Date.now() > Number(record.expiresAt || 0)) {
    await env.AGENT_KV.delete(codeKey);
    return json({ error: 'Verification code expired. Please request a new one.' }, 400);
  }
  if (Number(record.attempts || 0) >= MAX_CODE_ATTEMPTS) {
    await env.AGENT_KV.delete(codeKey);
    return json({ error: 'Too many attempts. Please request a new code.' }, 400);
  }
  const actualHash = await sha256Hex(`${email}:${code}:${record.salt}`);
  if (actualHash !== record.hash) {
    record.attempts = Number(record.attempts || 0) + 1;
    await env.AGENT_KV.put(codeKey, JSON.stringify(record), {
      expirationTtl: Math.max(60, Math.ceil((Number(record.expiresAt) - Date.now()) / 1000)),
    });
    return json({ error: 'Verification code is incorrect.' }, 400);
  }
  await env.AGENT_KV.delete(codeKey);
  await env.AGENT_KV.delete(`auth:code:cooldown:${email}`);

  const { salt, hash } = await hashPassword(password);
  const user: StoredUser = await createUser(env, {
    email,
    name,
    provider: 'email',
    passwordSalt: salt,
    passwordHash: hash,
  });
  const token = await createSession(env, user);
  return json({ user: toPublicUser(user) }, 200, { 'Set-Cookie': sessionCookie(token) });
}

async function authLogin(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return kvMissing();
  const body = await readJson(request);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) return json({ error: 'Email and password are required.' }, 400);
  const user = await getUserByEmail(env, email);
  if (!user || !user.passwordSalt || !user.passwordHash) {
    return json({ error: 'Incorrect email or password.' }, 401);
  }
  const ok = await verifyPassword(password, user.passwordSalt, user.passwordHash);
  if (!ok) return json({ error: 'Incorrect email or password.' }, 401);
  const updated = await touchLogin(env, user);
  const token = await createSession(env, updated);
  return json({ user: toPublicUser(updated) }, 200, { 'Set-Cookie': sessionCookie(token) });
}

async function authLogout(request: Request, env: AuthEnv): Promise<Response> {
  if (env.AGENT_KV) {
    const token = getCookie(request, SESSION_COOKIE) || (await getSession(request, env))?.token || '';
    if (token) await env.AGENT_KV.delete(`auth:session:${token}`);
  }
  return json({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
}

async function authGoogle(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return kvMissing();
  const body = await readJson(request);
  const credential = typeof body.credential === 'string' ? body.credential : '';
  if (!credential) return json({ error: 'Missing Google credential.' }, 400);
  const cfg = await readConfig(env);
  const clientId = cfg.googleClientId.trim();
  if (!clientId) return json({ error: 'Google sign-in is not configured yet.' }, NOT_CONFIGURED);
  let info: Record<string, unknown>;
  try {
    const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
    if (!res.ok) return json({ error: 'Google sign-in token is invalid.' }, 401);
    info = (await res.json()) as Record<string, unknown>;
  } catch (e) {
    return json({ error: `Could not verify Google sign-in: ${e instanceof Error ? e.message : String(e)}` }, UPSTREAM_FAIL);
  }
  if (String(info.aud ?? '') !== clientId) return json({ error: 'Google client ID mismatch.' }, 401);
  if (String(info.email_verified ?? '') !== 'true') return json({ error: 'Google email is not verified.' }, 401);
  if (!info.sub || !info.email) return json({ error: 'Google account is missing email.' }, 401);
  if (info.exp && Number(info.exp) * 1000 < Date.now()) return json({ error: 'Google token expired.' }, 401);

  const sub = String(info.sub);
  const email = String(info.email);
  let user = await getUserByGoogle(env, sub);
  if (!user) {
    const byEmail = await getUserByEmail(env, email);
    if (byEmail) {
      byEmail.googleSub = sub;
      if (!byEmail.picture && typeof info.picture === 'string') byEmail.picture = info.picture;
      await env.AGENT_KV.put(`user:google:${sub}`, byEmail.id);
      await saveUser(env, byEmail);
      user = byEmail;
    } else {
      user = await createUser(env, {
        email,
        name: typeof info.name === 'string' ? info.name : '',
        picture: typeof info.picture === 'string' ? info.picture : '',
        provider: 'google',
        googleSub: sub,
      });
    }
  }
  const updated = await touchLogin(env, user);
  const token = await createSession(env, updated);
  return json({ user: toPublicUser(updated) }, 200, { 'Set-Cookie': sessionCookie(token) });
}

// ---------------- /api/admin/* ----------------

async function adminStatus(env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ ok: true, kv: false, needsSetup: false, configured: false });
  try {
    const tokenHash = await env.AGENT_KV.get('admin:tokenHash');
    const cfg = await readConfig(env);
    return json({ ok: true, kv: true, needsSetup: !tokenHash, configured: Boolean(cfg.upstreamUrl && cfg.upstreamApiKey) });
  } catch (e) {
    return json({ ok: false, kv: false, error: e instanceof Error ? e.message : String(e) });
  }
}

async function adminSetup(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'KV_NOT_CONFIGURED', message: 'Bind an AGENT_KV namespace first.' } }, 503);
  const existing = await env.AGENT_KV.get('admin:tokenHash');
  if (existing) return json({ error: { code: 'ALREADY_SETUP', message: 'Admin access is already configured.' } }, 409);
  const body = await readJson(request);
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (token.length < 8) return json({ error: { code: 'WEAK_TOKEN', message: 'Use at least 8 characters.' } }, 400);
  await env.AGENT_KV.put('admin:tokenHash', await sha256Hex(token));
  return json({ ok: true });
}

async function adminConfigGet(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'KV_NOT_CONFIGURED', message: 'Bind an AGENT_KV namespace first.' } }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: 'unauthorized' }, 401);
  return json({ config: await readConfig(env) });
}

async function adminConfigPost(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'KV_NOT_CONFIGURED', message: 'Bind an AGENT_KV namespace first.' } }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: 'unauthorized' }, 401);
  const body = await readJson(request);
  return json({ config: await patchConfig(env, body) });
}

async function adminStats(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'KV_NOT_CONFIGURED', message: 'Bind an AGENT_KV namespace first.' } }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: 'unauthorized' }, 401);
  interface UserRow {
    id: string;
    email: string;
    name: string;
    provider: string;
    createdAt: string;
    lastLoginAt: string;
    loginCount: number;
  }
  const users: UserRow[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const listed = await env.AGENT_KV.list<{ email?: string; name?: string; provider?: string; createdAt?: string; lastLoginAt?: string; loginCount?: number }>({ prefix: 'user:id:', cursor });
    for (const key of listed.keys) {
      const meta = key.metadata ?? {};
      users.push({
        id: key.name.replace(/^user:id:/, ''),
        email: meta.email ?? '',
        name: meta.name ?? '',
        provider: meta.provider ?? 'email',
        createdAt: meta.createdAt ?? '',
        lastLoginAt: meta.lastLoginAt ?? '',
        loginCount: Number(meta.loginCount) || 0,
      });
    }
    if (listed.list_complete !== false) break;
    cursor = listed.cursor;
  }
  users.sort((a, b) => String(b.lastLoginAt || b.createdAt).localeCompare(String(a.lastLoginAt || a.createdAt)));
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const stats = {
    totalUsers: users.length,
    googleUsers: users.filter((u) => u.provider === 'google').length,
    emailUsers: users.filter((u) => u.provider === 'email').length,
    totalLogins: users.reduce((sum, u) => sum + (u.loginCount || 0), 0),
    active7d: users.filter((u) => u.lastLoginAt && now - Date.parse(u.lastLoginAt) <= 7 * day).length,
    new7d: users.filter((u) => u.createdAt && now - Date.parse(u.createdAt) <= 7 * day).length,
  };
  return json({ stats, users: users.slice(0, 200) });
}

async function adminTopup(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'KV_NOT_CONFIGURED', message: 'Bind an AGENT_KV namespace first.' } }, 503);
  if (!(await adminAuthorized(request, env))) return json({ error: 'unauthorized' }, 401);
  const body = await readJson(request);
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  const credits = Number(body.credits);
  if (!clientId || !Number.isFinite(credits)) return json({ error: 'clientId and credits required' }, 400);
  const key = `credits:${clientId}`;
  const raw = await env.AGENT_KV.get(key);
  const current = Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : 0;
  const next = Math.max(0, current + Math.trunc(credits));
  await env.AGENT_KV.put(key, String(next));
  return json({ credits: next });
}

// ---------------- /api/agent* ----------------

async function agentCreditsGet(request: Request, env: AuthEnv, url: URL): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: { code: 'NOT_CONFIGURED', message: 'Hosted Agent KV namespace is not bound.' } }, 503);
  const clientId = (url.searchParams.get('clientId') ?? '').trim();
  if (!clientId) return json({ error: { code: 'NO_CLIENT', message: 'Missing clientId.' } }, 400);
  const cfg = await readConfig(env);
  const key = `credits:${clientId}`;
  const raw = await env.AGENT_KV.get(key);
  let credits = raw === null ? NaN : Number(raw);
  if (!Number.isFinite(credits)) {
    credits = cfg.freeCredits;
    await env.AGENT_KV.put(key, String(credits));
  }
  return json({ credits: Math.max(0, Math.floor(credits)) });
}

/** 公开的积分/价格信息（个人页展示「¥9.9 = 100 积分」用，不含任何密钥） */
async function agentPricing(env: AuthEnv): Promise<Response> {
  const cfg = await readConfig(env);
  const stripeReady = Boolean(cfg.stripeSecretKey && (cfg.stripePriceId || cfg.stripeAmount > 0));
  return json({
    freeCredits: cfg.freeCredits,
    creditsPerPurchase: cfg.creditsPerPurchase,
    amount: cfg.stripeAmount,
    currency: cfg.stripeCurrency,
    fixedPrice: Boolean(cfg.stripePriceId),
    stripeReady,
    externalReady: Boolean(cfg.checkoutUrl),
  });
}

async function agentChat(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) {
    return json({ error: { code: 'NOT_CONFIGURED', message: 'Hosted Agent KV namespace is not bound.' } }, 503);
  }
  const clientId = (request.headers.get('X-Agent-Client-Id') ?? '').trim();
  if (!clientId) return json({ error: { code: 'NO_CLIENT', message: 'Missing client id.' } }, 400);

  const body = await readJson(request);
  if (!Array.isArray(body.messages)) return json({ error: { code: 'BAD_REQUEST', message: 'messages is required.' } }, 400);

  const cfg = await readConfig(env);
  if (!cfg.upstreamUrl || !cfg.upstreamApiKey) {
    return json(
      { error: { code: 'NOT_CONFIGURED', message: 'Hosted model is not configured yet. Open /admin to bind an API key.' } },
      NOT_CONFIGURED,
    );
  }

  const charge = body.charge !== false;
  const creditsKey = `credits:${clientId}`;
  let credits: number;
  const rawCredits = await env.AGENT_KV.get(creditsKey);
  if (rawCredits === null) {
    credits = cfg.freeCredits;
    await env.AGENT_KV.put(creditsKey, String(credits));
  } else {
    credits = Number.isFinite(Number(rawCredits)) ? Math.max(0, Math.floor(Number(rawCredits))) : 0;
  }
  if (charge) {
    if (credits <= 0) {
      return json(
        { error: { code: 'NO_CREDITS', message: 'No credits left. Buy credits or switch to your own API key.' } },
        402,
        { 'X-Agent-Credits': '0' },
      );
    }
    credits -= 1;
    await env.AGENT_KV.put(creditsKey, String(credits));
  }

  const upstreamBody: Record<string, unknown> = {
    model: cfg.model || (typeof body.model === 'string' ? body.model : '') || 'gpt-4o-mini',
    messages: body.messages,
    temperature: 0.2,
  };
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    upstreamBody.tools = body.tools;
    upstreamBody.tool_choice = body.tool_choice ?? 'auto';
  }
  let upstream: Response;
  try {
    upstream = await fetch(cfg.upstreamUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${cfg.upstreamApiKey}`,
      },
      body: JSON.stringify(upstreamBody),
    });
  } catch (e) {
    return json(
      { error: { code: 'UPSTREAM_ERROR', message: `Upstream request failed: ${e instanceof Error ? e.message : String(e)}` } },
      UPSTREAM_FAIL,
      { 'X-Agent-Credits': String(credits) },
    );
  }
  const text = await upstream.text();
  return new Response(text, {
    status: upstream.status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Agent-Credits': String(credits) },
  });
}

async function agentCheckout(request: Request, env: AuthEnv): Promise<Response> {
  const body = await readJson(request);
  const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
  if (!clientId) return json({ error: { code: 'NO_CLIENT', message: 'Missing clientId.' } }, 400);
  const cfg = await readConfig(env);

  // 已登录用户直接把邮箱带给 Stripe Checkout（customer_email 预填，不用再手填）
  const session = await getSession(request, env);
  const buyerEmail = (session?.user.email ?? '').trim();
  const emailParam = EMAIL_RE.test(buyerEmail) ? buyerEmail : '';

  const dynamicPricing = cfg.stripeAmount > 0;
  if (cfg.stripeSecretKey && (cfg.stripePriceId || dynamicPricing)) {
    const origin = new URL(request.url).origin;
    const localeMap: Record<string, string> = {
      en: 'en',
      'zh-CN': 'zh',
      ja: 'ja',
      ko: 'ko',
      ru: 'ru',
      es: 'es',
      'pt-BR': 'pt-BR',
      de: 'de',
    };
    const requested = typeof body.locale === 'string' ? body.locale : '';
    const stripeLocale = localeMap[requested] ?? 'auto';
    const currency = /^[a-z]{3}$/u.test(cfg.stripeCurrency.trim().toLowerCase()) ? cfg.stripeCurrency.trim().toLowerCase() : 'cny';
    const credits = Math.max(1, Math.floor(cfg.creditsPerPurchase) || 100);
    const buildParams = (adaptivePricing: boolean): URLSearchParams => {
      const params = new URLSearchParams();
      params.set('mode', 'payment');
      params.set('success_url', `${origin}/account?agentCredits=success`);
      params.set('cancel_url', `${origin}/account`);
      if (cfg.stripePriceId) {
        // 兼容固定 Price（若后台填了 Price ID 则优先使用）
        params.set('line_items[0][price]', cfg.stripePriceId);
      } else {
        // 动态价格：每单即时生成 price_data，无需在 Stripe 预建 Price
        params.set('line_items[0][price_data][currency]', currency);
        params.set('line_items[0][price_data][unit_amount]', String(Math.max(1, Math.round(cfg.stripeAmount * 100))));
        params.set('line_items[0][price_data][product_data][name]', `WebHDC AI Credits × ${credits}`);
        params.set('line_items[0][price_data][product_data][description]', `${credits} credits for WebHDC hosted AI assistant`);
      }
      params.set('line_items[0][quantity]', '1');
      params.set('client_reference_id', clientId);
      params.set('metadata[clientId]', clientId);
      params.set('metadata[credits]', String(credits));
      if (emailParam) {
        params.set('customer_email', emailParam);
        params.set('metadata[email]', emailParam);
      }
      params.set('locale', stripeLocale);
      // 让 Stripe 按客户所在地展示本地货币与本地支付方式
      if (adaptivePricing) params.set('adaptive_pricing[enabled]', 'true');
      return params;
    };
    const createSession = async (adaptivePricing: boolean): Promise<{ res: Response; data: Record<string, unknown> }> => {
      const res = await fetch('https://api.stripe.com/v1/checkout/sessions', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cfg.stripeSecretKey}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: buildParams(adaptivePricing).toString(),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      return { res, data };
    };
    let { res: stripeRes, data } = await createSession(true);
    const errObj = (data.error ?? {}) as { code?: string; message?: string };
    if (!stripeRes.ok && /adaptive/iu.test(`${errObj.code ?? ''} ${errObj.message ?? ''}`)) {
      // 账号未开启 Adaptive Pricing 时回退重试一次
      ({ res: stripeRes, data } = await createSession(false));
    }
    const url = typeof data.url === 'string' ? data.url : '';
    if (!stripeRes.ok || !url) {
      const err = data.error as { message?: string } | undefined;
      return json({ error: { code: 'CHECKOUT_FAILED', message: err?.message ?? 'Could not create checkout session.' } }, UPSTREAM_FAIL);
    }
    return json({ url, provider: 'stripe' });
  }

  if (cfg.stripeSecretKey && !cfg.stripePriceId && cfg.stripeAmount <= 0) {
    return json(
      {
        error: {
          code: 'NOT_CONFIGURED',
          message: '充值暂未开放：请在 /admin → 支付 填写每份价格（或 Stripe Price ID）。',
        },
      },
      NOT_CONFIGURED,
    );
  }

  if (cfg.checkoutUrl) {
    const url = new URL(cfg.checkoutUrl);
    url.searchParams.set('client_reference_id', clientId);
    return json({ url: url.toString(), provider: 'external' });
  }
  return json({ error: { code: 'NOT_CONFIGURED', message: 'Payments are not configured yet.' } }, NOT_CONFIGURED);
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function agentWebhook(request: Request, env: AuthEnv): Promise<Response> {
  if (!env.AGENT_KV) return json({ error: 'credits store not configured' }, 503);
  const raw = await request.text();
  const cfg = await readConfig(env);
  const secret = cfg.stripeWebhookSecret || String(env.STRIPE_WEBHOOK_SECRET ?? '');
  if (!secret) return json({ error: 'webhook secret not configured' }, 503);
  const header = request.headers.get('stripe-signature') ?? '';
  const parts: Record<string, string> = {};
  for (const part of header.split(',')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    parts[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  const timestamp = parts.t;
  const signature = parts.v1;
  if (!timestamp || !signature) return json({ error: 'missing signature' }, 400);
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > STRIPE_TOLERANCE_SECONDS) {
    return json({ error: 'timestamp outside tolerance' }, 400);
  }
  const expected = await hmacHex(secret, `${timestamp}.${raw}`);
  if (!safeEqual(expected, signature)) return json({ error: 'invalid signature' }, 400);
  let event: { id?: string; type?: string; data?: { object?: Record<string, unknown> } };
  try {
    event = JSON.parse(raw) as typeof event;
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  if (event.type === 'checkout.session.completed') {
    // 按 event.id 去重，避免 Stripe 重试/重复事件重复加积分
    const eventKey = event.id ? `stripe:event:${event.id}` : '';
    if (eventKey && (await env.AGENT_KV.get(eventKey))) return json({ received: true, duplicate: true });
    const session = event.data?.object ?? {};
    const metadata = (session.metadata ?? {}) as Record<string, unknown>;
    const clientId = String(metadata.clientId ?? session.client_reference_id ?? '');
    if (clientId) {
      const metaCredits = Number(metadata.credits);
      const add = Number.isFinite(metaCredits) && metaCredits > 0 ? Math.floor(metaCredits) : cfg.creditsPerPurchase;
      const key = `credits:${clientId}`;
      const currentRaw = await env.AGENT_KV.get(key);
      const current = Number.isFinite(Number(currentRaw)) ? Math.max(0, Number(currentRaw)) : 0;
      await env.AGENT_KV.put(key, String(current + add));
    }
    if (eventKey) await env.AGENT_KV.put(eventKey, '1', { expirationTtl: 30 * 24 * 60 * 60 });
  }
  return json({ received: true });
}

// ---------------- 路由入口 ----------------

export async function handleApi(request: Request, rawEnv: unknown, url: URL): Promise<Response> {
  const env = rawEnv as AuthEnv;
  const path = url.pathname;
  const method = request.method.toUpperCase();

  try {
    if (path === '/api/auth/config' && method === 'GET') return await authConfig(env);
    if (path === '/api/auth/me' && method === 'GET') return await authMe(request, env);
    if (path === '/api/auth/request-code' && method === 'POST') return await authRequestCode(request, env);
    if (path === '/api/auth/register' && method === 'POST') return await authRegister(request, env);
    if (path === '/api/auth/login' && method === 'POST') return await authLogin(request, env);
    if (path === '/api/auth/logout' && method === 'POST') return await authLogout(request, env);
    if (path === '/api/auth/google' && method === 'POST') return await authGoogle(request, env);

    if (path === '/api/admin/status' && method === 'GET') return await adminStatus(env);
    if (path === '/api/admin/setup' && method === 'POST') return await adminSetup(request, env);
    if (path === '/api/admin/config' && method === 'GET') return await adminConfigGet(request, env);
    if (path === '/api/admin/config' && method === 'POST') return await adminConfigPost(request, env);
    if (path === '/api/admin/stats' && method === 'GET') return await adminStats(request, env);
    if (path === '/api/admin/topup' && method === 'POST') return await adminTopup(request, env);

    if (path === '/api/agent/credits' && method === 'GET') return await agentCreditsGet(request, env, url);
    if (path === '/api/agent/pricing' && method === 'GET') return await agentPricing(env);
    if ((path === '/api/agent' || path === '/api/agent/') && method === 'POST') return await agentChat(request, env);
    if (path === '/api/agent/checkout' && method === 'POST') return await agentCheckout(request, env);
    if (path === '/api/agent/webhook' && method === 'POST') return await agentWebhook(request, env);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : 'Internal error' }, 400);
  }
  return json({ error: 'Not found' }, 404);
}
