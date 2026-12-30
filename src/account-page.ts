// /account 个人中心独立页面（account.html 内联脚本，esbuild 打包）
// 功能：账号资料、剩余积分、刷新、充值 / 购买积分（Stripe Checkout，动态价格）、退出登录。
// 多语言：8 种语言（zh-CN / en / ja / ko / ru / es / pt-BR / de），自动跟随浏览器语言，可手动切换并记忆。
import { clearPendingPurchase, fetchCredits, fetchPricing, formatMoney, onCredits, readPendingPurchase, startCheckout, type Pricing } from './credits';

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

type Locale = 'zh-CN' | 'en' | 'ja' | 'ko' | 'ru' | 'es' | 'pt-BR' | 'de';

const LOCALES: Array<{ id: Locale; label: string }> = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'en', label: 'English' },
  { id: 'ja', label: '日本語' },
  { id: 'ko', label: '한국어' },
  { id: 'ru', label: 'Русский' },
  { id: 'es', label: 'Español' },
  { id: 'pt-BR', label: 'Português (BR)' },
  { id: 'de', label: 'Deutsch' },
];

type Dict = Record<string, string>;

const STRINGS: Record<Locale, Dict> = {
  'zh-CN': {
    title: '个人中心 · WebHDC',
    brandSub: '个人中心',
    back: '← 返回 WebHDC',
    loading: '加载中…',
    notLoggedTitle: '尚未登录',
    notLoggedDesc: '登录后可以查看剩余 AI 积分、充值购买积分，并管理你的账号。',
    goLogin: '去登录 / 注册',
    creditsLabel: '云端 AI 剩余积分',
    refresh: '刷新',
    unit: '积分',
    creditsNote: '每次向「WebHDC 云端」提问消耗 1 积分；一次提问中模型调用工具后的后续轮不重复扣费。',
    buy: '充值 / 购买积分',
    buyWithPrice: '充值 / 购买积分（{price} = {credits} {unit}）',
    buyCreating: '正在创建支付…',
    buyOpened: '已在新标签页打开 Stripe 支付页面。支付完成后回到本页，余额会自动刷新；如未刷新请点「刷新」。',
    buyUnavailable: '支付暂不可用，请稍后再试。',
    confirming: '正在确认支付到账…',
    payDelayed: '支付已完成，积分到账可能有延迟，页面会自动刷新余额。',
    paySuccess: '支付完成，积分已到账。',
    footNote: '积分与当前浏览器绑定（浏览器本地 clientId）：清除站点数据、换浏览器或换设备后，积分不会自动跟随账号迁移。',
    logout: '退出登录',
    providerEmail: '邮箱登录',
    providerGoogle: 'Google 登录',
    registeredAt: '注册于 {date}',
    loggedTimes: '已登录 {n} 次',
  },
  en: {
    title: 'Account · WebHDC',
    brandSub: 'Account',
    back: '← Back to WebHDC',
    loading: 'Loading…',
    notLoggedTitle: 'Not signed in',
    notLoggedDesc: 'Sign in to see your remaining AI credits, top up, and manage your account.',
    goLogin: 'Sign in / Sign up',
    creditsLabel: 'Hosted AI credits remaining',
    refresh: 'Refresh',
    unit: 'credits',
    creditsNote: 'Each message to “WebHDC Cloud” uses 1 credit; follow-up tool rounds within the same request are not charged again.',
    buy: 'Top up / Buy credits',
    buyWithPrice: 'Top up ({price} = {credits} {unit})',
    buyCreating: 'Creating checkout…',
    buyOpened: 'Stripe checkout opened in a new tab. After paying, come back to this page and the balance will refresh automatically (or press Refresh).',
    buyUnavailable: 'Payments are temporarily unavailable. Please try again later.',
    confirming: 'Confirming payment…',
    payDelayed: 'Payment received. Credits may take a moment to appear — this page keeps refreshing automatically.',
    paySuccess: 'Payment complete. Credits added.',
    footNote: 'Credits are tied to this browser (local clientId): clearing site data or switching browsers/devices will not carry them over with your account.',
    logout: 'Sign out',
    providerEmail: 'Email sign-in',
    providerGoogle: 'Google sign-in',
    registeredAt: 'Joined {date}',
    loggedTimes: '{n} sign-ins',
  },
  ja: {
    title: 'アカウント · WebHDC',
    brandSub: 'アカウント',
    back: '← WebHDC に戻る',
    loading: '読み込み中…',
    notLoggedTitle: '未ログイン',
    notLoggedDesc: 'ログインすると残りの AI クレジットの確認、チャージ、アカウント管理ができます。',
    goLogin: 'ログイン / 新規登録',
    creditsLabel: 'クラウド AI 残りクレジット',
    refresh: '更新',
    unit: 'クレジット',
    creditsNote: '「WebHDC クラウド」への質問 1 回で 1 クレジットを消費します。同じ質問内のツール実行後の追加ラウンドは課金されません。',
    buy: 'チャージ / クレジットを購入',
    buyWithPrice: 'チャージ（{price} = {credits} {unit}）',
    buyCreating: '決済ページを作成中…',
    buyOpened: '新しいタブで Stripe の決済ページを開きました。支払い後このページに戻ると残高が自動更新されます（更新されない場合は「更新」を押してください）。',
    buyUnavailable: '決済は一時的に利用できません。しばらくしてからお試しください。',
    confirming: '決済の反映を確認中…',
    payDelayed: '決済が完了しました。クレジットの反映に少し時間がかかる場合があります（このページは自動で更新されます）。',
    paySuccess: '決済完了。クレジットが追加されました。',
    footNote: 'クレジットは現在のブラウザ（ローカル clientId）に紐づきます。サイトデータを削除したり、ブラウザ・端末を変更するとアカウントに引き継がれません。',
    logout: 'ログアウト',
    providerEmail: 'メールでログイン',
    providerGoogle: 'Google でログイン',
    registeredAt: '{date} に登録',
    loggedTimes: '{n} 回ログイン',
  },
  ko: {
    title: '계정 · WebHDC',
    brandSub: '계정',
    back: '← WebHDC로 돌아가기',
    loading: '불러오는 중…',
    notLoggedTitle: '로그인하지 않음',
    notLoggedDesc: '로그인하면 남은 AI 크레딧 확인, 충전, 계정 관리가 가능합니다.',
    goLogin: '로그인 / 회원가입',
    creditsLabel: '클라우드 AI 남은 크레딧',
    refresh: '새로고침',
    unit: '크레딧',
    creditsNote: '「WebHDC 클라우드」에 질문할 때마다 1 크레딧이 차감됩니다. 같은 질문에서 도구 실행 후 이어지는 턴은 다시 차감되지 않습니다.',
    buy: '충전 / 크레딧 구매',
    buyWithPrice: '충전 ({price} = {credits} {unit})',
    buyCreating: '결제 페이지 생성 중…',
    buyOpened: '새 탭에서 Stripe 결제 페이지를 열었습니다. 결제 후 이 페이지로 돌아오면 잔액이 자동으로 갱신됩니다(안 되면 「새로고침」을 누르세요).',
    buyUnavailable: '결제를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요.',
    confirming: '결제 반영 확인 중…',
    payDelayed: '결제가 완료되었습니다. 크레딧 반영이 조금 늦어질 수 있으며, 이 페이지는 자동으로 새로고침됩니다.',
    paySuccess: '결제 완료. 크레딧이 충전되었습니다.',
    footNote: '크레딧은 현재 브라우저(로컬 clientId)에 연결됩니다. 사이트 데이터를 삭제하거나 브라우저/기기를 바꾸면 계정으로 이전되지 않습니다.',
    logout: '로그아웃',
    providerEmail: '이메일 로그인',
    providerGoogle: 'Google 로그인',
    registeredAt: '{date} 가입',
    loggedTimes: '{n}회 로그인',
  },
  ru: {
    title: 'Аккаунт · WebHDC',
    brandSub: 'Аккаунт',
    back: '← Назад на WebHDC',
    loading: 'Загрузка…',
    notLoggedTitle: 'Вы не вошли',
    notLoggedDesc: 'Войдите, чтобы видеть остаток кредитов ИИ, пополнять баланс и управлять аккаунтом.',
    goLogin: 'Войти / Регистрация',
    creditsLabel: 'Остаток кредитов облачного ИИ',
    refresh: 'Обновить',
    unit: 'кредитов',
    creditsNote: 'Каждый вопрос к «WebHDC Cloud» списывает 1 кредит; последующие раунды после вызова инструментов в том же запросе не тарифицируются.',
    buy: 'Пополнить / Купить кредиты',
    buyWithPrice: 'Пополнить ({price} = {credits} {unit})',
    buyCreating: 'Создаём оплату…',
    buyOpened: 'Оплата Stripe открыта в новой вкладке. После оплаты вернитесь на эту страницу — баланс обновится автоматически (или нажмите «Обновить»).',
    buyUnavailable: 'Оплата временно недоступна. Попробуйте позже.',
    confirming: 'Проверяем поступление оплаты…',
    payDelayed: 'Оплата получена. Кредиты могут зачислиться с задержкой — страница обновляет баланс автоматически.',
    paySuccess: 'Оплата выполнена. Кредиты начислены.',
    footNote: 'Кредиты привязаны к этому браузеру (локальный clientId): при очистке данных сайта или смене браузера/устройства они не переносятся с аккаунтом.',
    logout: 'Выйти',
    providerEmail: 'Вход по email',
    providerGoogle: 'Вход через Google',
    registeredAt: 'Регистрация {date}',
    loggedTimes: 'Входов: {n}',
  },
  es: {
    title: 'Cuenta · WebHDC',
    brandSub: 'Cuenta',
    back: '← Volver a WebHDC',
    loading: 'Cargando…',
    notLoggedTitle: 'Sesión no iniciada',
    notLoggedDesc: 'Inicia sesión para ver tus créditos de IA restantes, recargar y gestionar tu cuenta.',
    goLogin: 'Iniciar sesión / Registrarse',
    creditsLabel: 'Créditos de IA en la nube restantes',
    refresh: 'Actualizar',
    unit: 'créditos',
    creditsNote: 'Cada pregunta a «WebHDC Cloud» consume 1 crédito; las rondas siguientes tras usar herramientas en la misma consulta no se cobran de nuevo.',
    buy: 'Recargar / Comprar créditos',
    buyWithPrice: 'Recargar ({price} = {credits} {unit})',
    buyCreating: 'Creando pago…',
    buyOpened: 'Se abrió la página de pago de Stripe en una nueva pestaña. Al volver a esta página tras pagar, el saldo se actualizará automáticamente (o pulsa «Actualizar»).',
    buyUnavailable: 'Los pagos no están disponibles temporalmente. Inténtalo más tarde.',
    confirming: 'Confirmando el pago…',
    payDelayed: 'Pago recibido. Los créditos pueden tardar un momento en aparecer; esta página se actualiza automáticamente.',
    paySuccess: 'Pago completado. Créditos añadidos.',
    footNote: 'Los créditos están vinculados a este navegador (clientId local): borrar los datos del sitio o cambiar de navegador/dispositivo no los transfiere con tu cuenta.',
    logout: 'Cerrar sesión',
    providerEmail: 'Acceso por email',
    providerGoogle: 'Acceso con Google',
    registeredAt: 'Registro el {date}',
    loggedTimes: '{n} inicios de sesión',
  },
  'pt-BR': {
    title: 'Conta · WebHDC',
    brandSub: 'Conta',
    back: '← Voltar ao WebHDC',
    loading: 'Carregando…',
    notLoggedTitle: 'Você não entrou',
    notLoggedDesc: 'Entre para ver seus créditos de IA restantes, recarregar e gerenciar sua conta.',
    goLogin: 'Entrar / Cadastrar',
    creditsLabel: 'Créditos de IA na nuvem restantes',
    refresh: 'Atualizar',
    unit: 'créditos',
    creditsNote: 'Cada pergunta ao «WebHDC Cloud» consome 1 crédito; rodadas seguintes após usar ferramentas na mesma consulta não são cobradas novamente.',
    buy: 'Recarregar / Comprar créditos',
    buyWithPrice: 'Recarregar ({price} = {credits} {unit})',
    buyCreating: 'Criando pagamento…',
    buyOpened: 'A página de pagamento do Stripe foi aberta em uma nova aba. Ao voltar para esta página após pagar, o saldo será atualizado automaticamente (ou clique em «Atualizar»).',
    buyUnavailable: 'Pagamentos temporariamente indisponíveis. Tente novamente mais tarde.',
    confirming: 'Confirmando o pagamento…',
    payDelayed: 'Pagamento recebido. Os créditos podem levar um momento para aparecer; esta página atualiza automaticamente.',
    paySuccess: 'Pagamento concluído. Créditos adicionados.',
    footNote: 'Os créditos ficam vinculados a este navegador (clientId local): limpar os dados do site ou trocar de navegador/dispositivo não os transfere para a conta.',
    logout: 'Sair',
    providerEmail: 'Login por email',
    providerGoogle: 'Login com Google',
    registeredAt: 'Cadastro em {date}',
    loggedTimes: '{n} logins',
  },
  de: {
    title: 'Konto · WebHDC',
    brandSub: 'Konto',
    back: '← Zurück zu WebHDC',
    loading: 'Wird geladen…',
    notLoggedTitle: 'Nicht angemeldet',
    notLoggedDesc: 'Melde dich an, um dein verbleibendes KI-Guthaben zu sehen, aufzuladen und dein Konto zu verwalten.',
    goLogin: 'Anmelden / Registrieren',
    creditsLabel: 'Verbleibende Cloud-KI-Guthaben',
    refresh: 'Aktualisieren',
    unit: 'Guthaben',
    creditsNote: 'Jede Frage an „WebHDC Cloud“ kostet 1 Guthaben; weitere Runden nach Tool-Aufrufen innerhalb derselben Anfrage werden nicht erneut berechnet.',
    buy: 'Aufladen / Guthaben kaufen',
    buyWithPrice: 'Aufladen ({price} = {credits} {unit})',
    buyCreating: 'Zahlung wird erstellt…',
    buyOpened: 'Die Stripe-Zahlungsseite wurde in einem neuen Tab geöffnet. Kehre nach der Zahlung auf diese Seite zurück – das Guthaben aktualisiert sich automatisch (oder klicke auf „Aktualisieren“).',
    buyUnavailable: 'Zahlungen sind vorübergehend nicht verfügbar. Bitte später erneut versuchen.',
    confirming: 'Zahlung wird bestätigt…',
    payDelayed: 'Zahlung erhalten. Das Guthaben kann sich leicht verzögern – diese Seite aktualisiert automatisch.',
    paySuccess: 'Zahlung abgeschlossen. Guthaben gutgeschrieben.',
    footNote: 'Das Guthaben ist an diesen Browser gebunden (lokale clientId): Beim Löschen der Websitedaten oder einem Browser-/Gerätewechsel wird es nicht mit dem Konto übertragen.',
    logout: 'Abmelden',
    providerEmail: 'Anmeldung per E-Mail',
    providerGoogle: 'Anmeldung mit Google',
    registeredAt: 'Registriert am {date}',
    loggedTimes: '{n} Anmeldungen',
  },
};

const LANG_KEY = 'webhdc.lang';

function detectLocale(): Locale {
  let saved = '';
  try {
    saved = localStorage.getItem(LANG_KEY) ?? '';
  } catch {
    saved = '';
  }
  if (saved) {
    const hit = LOCALES.find((l) => l.id.toLowerCase() === saved.toLowerCase());
    if (hit) return hit.id;
  }
  // 主页目前只有简体中文：没有显式切换过语言时固定用 zh-CN，不跟随浏览器语言
  return 'zh-CN';
}

let locale: Locale = detectLocale();
let user: PublicUser | null = null;
let pricing: Pricing | null = null;
let buying = false;
let statusState: { key: string; err?: boolean; args?: Record<string, string | number> } | null = null;

function t(key: string, args?: Record<string, string | number>): string {
  let text = STRINGS[locale][key] ?? STRINGS['zh-CN'][key] ?? key;
  if (args) {
    for (const [k, v] of Object.entries(args)) text = text.replace(new RegExp(`\\{${k}\\}`, 'gu'), String(v));
  }
  return text;
}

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

function setStatus(state: { key: string; err?: boolean; args?: Record<string, string | number> } | null): void {
  statusState = state;
  const p = byId<HTMLParagraphElement>('status');
  if (!p) return;
  if (!state) {
    p.hidden = true;
    p.textContent = '';
    return;
  }
  p.textContent = t(state.key, state.args);
  p.hidden = false;
  p.classList.toggle('err', Boolean(state.err));
}

function setCredits(n: number | null): void {
  const node = byId<HTMLElement>('credits');
  if (node) node.textContent = n === null ? '—' : String(n);
}

async function refreshCredits(): Promise<void> {
  const n = await fetchCredits();
  setCredits(n);
}

function buyLabel(): string {
  if (buying) return t('buyCreating');
  if (pricing && pricing.amount > 0 && pricing.stripeReady) {
    return t('buyWithPrice', {
      price: formatMoney(pricing.amount, pricing.currency),
      credits: pricing.creditsPerPurchase,
      unit: t('unit'),
    });
  }
  return t('buy');
}

function applyStatic(): void {
  document.documentElement.lang = locale;
  document.title = t('title');
  const set = (id: string, key: string): void => {
    const elNode = byId<HTMLElement>(id);
    if (elNode) elNode.textContent = t(key);
  };
  set('brandSub', 'brandSub');
  set('backLink', 'back');
  set('loading', 'loading');
  set('notLoggedTitle', 'notLoggedTitle');
  set('notLoggedDesc', 'notLoggedDesc');
  set('goLogin', 'goLogin');
  set('creditsLabel', 'creditsLabel');
  set('refresh', 'refresh');
  set('creditsUnit', 'unit');
  set('creditsNote', 'creditsNote');
  set('buy', 'buy');
  set('footNote', 'footNote');
  set('logout', 'logout');
  const buyBtn = byId<HTMLButtonElement>('buy');
  if (buyBtn) buyBtn.textContent = buyLabel();
  if (user) renderUserMeta();
  if (statusState) setStatus(statusState);
}

function renderUserMeta(): void {
  if (!user) return;
  const nameEl = byId<HTMLElement>('name');
  const mailEl = byId<HTMLElement>('email');
  const metaEl = byId<HTMLElement>('meta');
  if (nameEl) nameEl.textContent = user.name || user.email.split('@')[0];
  if (mailEl) mailEl.textContent = user.email;
  const parts = [
    t(user.provider === 'google' ? 'providerGoogle' : 'providerEmail'),
    t('registeredAt', { date: fmtDate(user.createdAt) }),
  ];
  if (user.loginCount > 1) parts.push(t('loggedTimes', { n: user.loginCount }));
  if (metaEl) metaEl.textContent = parts.join(' · ');
}

function renderUser(userData: PublicUser): void {
  const name = userData.name || userData.email.split('@')[0];
  const nameEl = byId<HTMLElement>('name');
  const mailEl = byId<HTMLElement>('email');
  const avatarEl = byId<HTMLElement>('avatar');
  if (nameEl) nameEl.textContent = name;
  if (mailEl) mailEl.textContent = userData.email;
  renderUserMeta();
  if (avatarEl) {
    avatarEl.textContent = '';
    if (userData.picture && /^https:\/\//u.test(userData.picture)) {
      const img = document.createElement('img');
      img.src = userData.picture;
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
  btn.textContent = buyLabel();
  setStatus(null);
  const r = await startCheckout(locale);
  buying = false;
  btn.disabled = false;
  btn.textContent = buyLabel();
  if (r.url) {
    window.open(r.url, '_blank', 'noopener,noreferrer');
    setStatus({ key: 'buyOpened' });
  } else {
    setStatus({ key: 'buyUnavailable', err: true });
    if (r.error) {
      const p = byId<HTMLParagraphElement>('status');
      if (p) p.textContent = r.error;
    }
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

function buildLangSelect(): void {
  const sel = byId<HTMLSelectElement>('langSel');
  if (!sel) return;
  sel.textContent = '';
  for (const item of LOCALES) {
    const opt = document.createElement('option');
    opt.value = item.id;
    opt.textContent = item.label;
    opt.lang = item.id;
    sel.append(opt);
  }
  sel.value = locale;
  sel.addEventListener('change', () => {
    const next = sel.value as Locale;
    if (!LOCALES.some((l) => l.id === next)) return;
    locale = next;
    try {
      localStorage.setItem(LANG_KEY, locale);
    } catch {
      // 忽略
    }
    applyStatic();
  });
}

async function boot(): Promise<void> {
  buildLangSelect();
  applyStatic();

  let loaded: PublicUser | null = null;
  try {
    const res = await fetch('/api/auth/me', { credentials: 'same-origin' });
    if (res.ok) {
      const data = (await res.json()) as { user?: PublicUser | null };
      loaded = data.user ?? null;
    }
  } catch {
    loaded = null;
  }
  user = loaded;
  const loadingEl = byId<HTMLElement>('loading');
  if (loadingEl) loadingEl.hidden = true;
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

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) void refreshCredits();
  });

  const params = new URLSearchParams(location.search);
  if (params.get('agentCredits') === 'success') {
    params.delete('agentCredits');
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
    void waitForCreditsCredit();
  } else {
    // 从支付页取消回来：丢弃挂起的下单记录
    if (readPendingPurchase()) clearPendingPurchase();
  }

  pricing = await fetchPricing();
  const buyBtn = byId<HTMLButtonElement>('buy');
  if (buyBtn) buyBtn.textContent = buyLabel();
}

let creditWatchTimer: number | null = null;

/** 支付回跳后自动确认到账：每 1.5s 拉一次余额，直到超过下单前余额或超时（最多 60s） */
async function waitForCreditsCredit(): Promise<void> {
  const pending = readPendingPurchase();
  const before = pending ? pending.before : null;
  setStatus({ key: 'confirming' });
  const startedAt = Date.now();
  let last: number | null = null;
  let stable = 0;
  const stop = (): void => {
    if (creditWatchTimer !== null) {
      window.clearInterval(creditWatchTimer);
      creditWatchTimer = null;
    }
  };
  const finish = (key: string): void => {
    clearPendingPurchase();
    stop();
    setStatus({ key });
  };
  const check = async (): Promise<void> => {
    const n = await fetchCredits();
    if (n !== null) {
      if (before !== null) {
        if (n > before) {
          finish('paySuccess');
          return;
        }
      } else if (last !== null && n === last) {
        stable += 1;
        if (stable >= 2 && Date.now() - startedAt > 3000) {
          finish('paySuccess');
          return;
        }
      } else {
        stable = 0;
      }
      last = n;
    }
    if (Date.now() - startedAt > 60000) {
      stop();
      setStatus({ key: 'payDelayed' });
    }
  };
  creditWatchTimer = window.setInterval(() => {
    void check();
  }, 1500);
  void check();
}

void boot();
