// /account 个人中心独立页面（account.html 内联脚本，esbuild 打包）
// 显示账号资料、剩余积分、刷新、充值 / 购买积分（Stripe Checkout）与退出登录。
import { fetchCredits, onCredits, startCheckout } from './credits';

interface PublicUser {
  id: string;
  email: string;
  name: string;
  picture: string;
  provider: 'email' | 'google';
  createdAt: string;
  lastLoginAt: string;
  loginCount: number;
}

let buying = false;

function byId<T extends HTMLElement>(id: string): T | null {
  return document.getElementById(id) as T | null;
}

function fmtDate(iso: string): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function setStatus(text: string, isError = false): void {
  const p = byId<HTMLParagraphElement>('status');
  if (!p) return;
  p.textContent = text;
  p.hidden = !text;
  p.classList.toggle('err', isError);
}

function setCredits(n: number | null): void {
  const node = byId<HTMLElement>('credits');
  if (node) node.textContent = n === null ? '—' : String(n);
}

async function refreshCredits(): Promise<void> {
  const n = await fetchCredits();
  setCredits(n);
}

function renderUser(user: PublicUser): void {
  const name = user.name || user.email.split('@')[0];
  const nameEl = byId<HTMLElement>('name');
  const mailEl = byId<HTMLElement>('email');
  const metaEl = byId<HTMLElement>('meta');
  const avatarEl = byId<HTMLElement>('avatar');
  if (nameEl) nameEl.textContent = name;
  if (mailEl) mailEl.textContent = user.email;
  const parts = [user.provider === 'google' ? 'Google 登录' : '邮箱登录', `注册于 ${fmtDate(user.createdAt)}`];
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

async function buyCredits(): Promise<void> {
  const btn = byId<HTMLButtonElement>('buy');
  if (!btn || buying) return;
  buying = true;
  btn.disabled = true;
  const prev = btn.textContent;
  btn.textContent = '正在创建支付…';
  setStatus('');
  const r = await startCheckout();
  buying = false;
  btn.disabled = false;
  btn.textContent = prev;
  if (r.url) {
    window.open(r.url, '_blank', 'noopener,noreferrer');
    setStatus('已在新标签页打开 Stripe 支付页面。支付完成后回到本页，余额会自动刷新；如未刷新请点「刷新」。');
  } else {
    setStatus(r.error ?? '支付暂不可用，请稍后再试。', true);
  }
}

async function logout(): Promise<void> {
  try {
    await fetch('/api/auth/logout', { method: 'POST' });
  } catch {
    // 忽略网络错误
  }
  location.assign('/');
}

async function boot(): Promise<void> {
  let user: PublicUser | null = null;
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.ok) {
      const data = (await res.json()) as { user?: PublicUser | null };
      user = data.user ?? null;
    }
  } catch {
    user = null;
  }
  const loading = byId<HTMLElement>('loading');
  if (loading) loading.hidden = true;
  if (!user) {
    const notLogged = byId<HTMLElement>('notLogged');
    if (notLogged) notLogged.hidden = false;
    return;
  }
  renderUser(user);
  const profile = byId<HTMLElement>('profile');
  if (profile) profile.hidden = false;
  void refreshCredits();

  byId<HTMLButtonElement>('refresh')?.addEventListener('click', () => {
    void refreshCredits();
  });
  byId<HTMLButtonElement>('buy')?.addEventListener('click', () => {
    void buyCredits();
  });
  byId<HTMLButtonElement>('logout')?.addEventListener('click', () => {
    void logout();
  });

  onCredits((n) => setCredits(n));
  window.addEventListener('focus', () => {
    void refreshCredits();
  });
  if (new URLSearchParams(location.search).get('agentCredits') === 'success') {
    setStatus('支付完成，积分已到账。');
    const url = new URL(location.href);
    url.searchParams.delete('agentCredits');
    history.replaceState(null, '', url.toString());
  }
}

void boot();
