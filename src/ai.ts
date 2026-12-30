// Shell 面板的 AI 助手弹窗
// - 支持 OpenAI 兼容（/chat/completions）与 Anthropic 兼容（/messages）两类接口，用户填 Key 即可用
// - 流式输出（SSE）；「连续会话」保留多轮上下文
// - 可选工具 device_exec：通过 HDC 在设备上执行 shell 命令；可勾选是否把执行结果回传给模型
import { client, currentDevice, log } from './ctx';
import { formatError } from './util';
import { fetchCredits, getClientId, notifyCredits, onCredits, startCheckout } from './credits';

type Protocol = 'openai' | 'anthropic';

interface AiConfig {
  preset: string;
  protocol: Protocol;
  baseUrl: string;
  model: string;
  apiKey: string;
  continuous: boolean;
  allowTools: boolean;
  feedResults: boolean;
}

interface Preset {
  id: string;
  label: string;
  protocol: Protocol;
  baseUrl: string;
  model: string;
  keyOptional?: boolean;
}

const PRESETS: Preset[] = [
  { id: 'webhdc', label: 'WebHDC 云端（积分）', protocol: 'openai', baseUrl: '', model: '' },
  { id: 'openai', label: 'OpenAI 官方', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
  { id: 'anthropic', label: 'Anthropic 官方', protocol: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-5' },
  { id: 'deepseek', label: 'DeepSeek', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { id: 'moonshot', label: 'Moonshot (Kimi)', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', model: 'moonshot-v1-8k' },
  { id: 'zhipu', label: '智谱 GLM', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', model: 'glm-4-flash' },
  { id: 'qwen', label: '通义千问 (DashScope)', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'qwen-plus' },
  { id: 'siliconflow', label: 'SiliconFlow', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', model: 'deepseek-ai/DeepSeek-V3' },
  { id: 'openrouter', label: 'OpenRouter', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4o-mini' },
  { id: 'ollama', label: 'Ollama 本地', protocol: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'qwen2.5', keyOptional: true },
  { id: 'custom-openai', label: '自定义 OpenAI 兼容', protocol: 'openai', baseUrl: '', model: '' },
  { id: 'custom-anthropic', label: '自定义 Anthropic 兼容', protocol: 'anthropic', baseUrl: '', model: '' },
];

const STORE_KEY = 'webhdc.ai.v1';

const DEFAULT_CONFIG: AiConfig = {
  preset: 'webhdc',
  protocol: 'openai',
  baseUrl: '',
  model: '',
  apiKey: '',
  continuous: true,
  allowTools: true,
  feedResults: true,
};

function loadConfig(): AiConfig {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) {
      const obj = JSON.parse(raw) as Partial<AiConfig>;
      return {
        ...DEFAULT_CONFIG,
        ...obj,
        preset: typeof obj.preset === 'string' ? obj.preset : DEFAULT_CONFIG.preset,
        protocol: obj.protocol === 'anthropic' ? 'anthropic' : 'openai',
        baseUrl: typeof obj.baseUrl === 'string' ? obj.baseUrl : DEFAULT_CONFIG.baseUrl,
        model: typeof obj.model === 'string' ? obj.model : DEFAULT_CONFIG.model,
        apiKey: typeof obj.apiKey === 'string' ? obj.apiKey : '',
        continuous: obj.continuous !== false,
        allowTools: obj.allowTools !== false,
        feedResults: obj.feedResults !== false,
      };
    }
  } catch { /* ignore */ }
  return { ...DEFAULT_CONFIG };
}

// ---------------- 会话数据结构 ----------------
interface ToolCall {
  id: string;
  name: string;
  args: string;
}

type ChatMsg =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; toolCalls: ToolCall[] }
  | { role: 'tool'; results: Array<{ id: string; name: string; args: string; output: string }> };

interface StreamResult {
  text: string;
  toolCalls: ToolCall[];
}

// ---------------- 状态 ----------------
let cfg: AiConfig = loadConfig();
let convo: ChatMsg[] = [];
let busy = false;
let abortCtl: AbortController | null = null;

// ---------------- 小型 DOM 工具 ----------------
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function byId<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`AI 弹窗缺少元素 #${id}`);
  return node as T;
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

/** 极简 Markdown：转义后处理 ``` 代码块、`行内代码`、**粗体**、# 标题；换行交给 CSS pre-wrap */
function mdToHtml(src: string): string {
  const parts = src.split('```');
  const html: string[] = [];
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const code = part.replace(/^[\w+-]*\n/u, '');
      html.push(`<pre class="ai-code">${escapeHtml(code.replace(/\n$/u, ''))}</pre>`);
      return;
    }
    let text = escapeHtml(part);
    text = text.replace(/`([^`\n]+)`/gu, '<code>$1</code>');
    text = text.replace(/\*\*([^*\n]+)\*\*/gu, '<strong>$1</strong>');
    text = text.replace(/^#{1,4}\s+(.+)$/gmu, '<strong>$1</strong>');
    html.push(text);
  });
  return html.join('');
}

// ---------------- 弹窗 DOM（一次性注入） ----------------
const MODAL_HTML = `
<div class="ai-modal" id="aiModal" hidden>
  <div class="ai-dialog" role="dialog" aria-modal="true" aria-labelledby="aiTitle">
    <div class="ai-head">
      <span class="ai-title" id="aiTitle">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3Z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15Z"/></svg>
        AI 助手
      </span>
      <span class="ai-sub" id="aiSub"></span>
      <span class="ai-head-actions">
        <button id="aiSettingsToggle" type="button" title="模型与连接设置" aria-expanded="false">⚙ 设置</button>
        <button id="aiClear" type="button" title="清空当前对话">清空对话</button>
        <button id="aiClose" type="button" title="关闭（Esc）" aria-label="关闭">✕</button>
      </span>
    </div>
    <div class="ai-body">
    <div class="ai-settings" id="aiSettings" hidden>
      <div class="ai-grid">
        <label class="field"><span>服务商预设</span><select id="aiPreset"></select></label>
        <label class="field"><span>接口协议</span>
          <select id="aiProtocol">
            <option value="openai">OpenAI 兼容（/chat/completions）</option>
            <option value="anthropic">Anthropic 兼容（/messages）</option>
          </select>
        </label>
        <label class="field ai-span2"><span>Base URL</span><input id="aiBase" spellcheck="false" autocomplete="off" placeholder="https://api.openai.com/v1" /></label>
        <label class="field"><span>模型</span><input id="aiModel" spellcheck="false" autocomplete="off" placeholder="gpt-4o-mini" list="aiModelList" /><datalist id="aiModelList"></datalist></label>
        <label class="field"><span>API Key</span><input id="aiKey" type="password" autocomplete="off" spellcheck="false" placeholder="填你的 Key（本地服务可留空）" /></label>
      </div>
      <div class="ai-credit-bar" id="aiCreditBar" hidden>
        <span class="ai-credits">WebHDC 云端额度：<b id="aiCredits">—</b> 积分</span>
        <button id="aiBuy" type="button">购买积分</button>
        <span class="ai-credit-note">新用户送 3 积分，每次提问 1 积分（一次提问里的工具后续轮不重复计费）。购买后首次加载较慢，重新打开对话会自动刷新额度。</span>
      </div>
      <div class="ai-opts">
        <label class="check"><input id="aiOptContinuous" type="checkbox" /> 连续会话（保留多轮上下文）</label>
        <label class="check"><input id="aiOptTools" type="checkbox" /> 允许执行设备命令（工具 device_exec）</label>
        <label class="check"><input id="aiOptFeed" type="checkbox" /> 回传工具执行结果（模型看到输出后继续回答）</label>
      </div>
      <p class="ai-settings-note">「WebHDC 云端（积分）」使用本站在服务器端代理的模型（OpenAI 兼容），按积分计费、无需自备 Key；其他预设由浏览器直接发往上方 Base URL（该服务需允许跨域 CORS），API Key 只保存在本机浏览器 localStorage。开启「允许执行设备命令」后，模型会通过 hdc 在你的设备上执行 shell 命令，请自行确认指令安全。</p>
      <div class="ai-settings-foot">
        <button id="aiSettingsDone" type="button">完成</button>
      </div>
    </div>
    <div class="ai-messages" id="aiMessages"></div>
    </div>
    <form class="ai-compose" id="aiForm">
      <textarea id="aiInput" rows="2" placeholder="向 AI 提问…（Enter 发送）" title="Enter 发送，Shift+Enter 换行"></textarea>
      <button id="aiSend" class="primary" type="button">发送</button>
    </form>
    <p class="ai-status" id="aiStatus"></p>
  </div>
</div>`;

interface AiDom {
  root: HTMLDivElement;
  sub: HTMLSpanElement;
  settings: HTMLDivElement;
  settingsToggle: HTMLButtonElement;
  preset: HTMLSelectElement;
  protocol: HTMLSelectElement;
  base: HTMLInputElement;
  model: HTMLInputElement;
  modelList: HTMLDataListElement;
  key: HTMLInputElement;
  creditBar: HTMLDivElement;
  credits: HTMLElement;
  buy: HTMLButtonElement;
  optContinuous: HTMLInputElement;
  optTools: HTMLInputElement;
  optFeed: HTMLInputElement;
  messages: HTMLDivElement;
  form: HTMLFormElement;
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  status: HTMLParagraphElement;
}

let dom: AiDom | null = null;
let settingsOpen = false;

function requireDom(): AiDom {
  if (!dom) throw new Error('AI 弹窗尚未初始化');
  return dom;
}

// ---------------- 状态 / 元信息展示 ----------------
function isHosted(): boolean {
  return cfg.preset === 'webhdc';
}

function setCredits(n: number | null): void {
  if (!dom) return;
  dom.credits.textContent = n === null ? '—' : String(n);
}

async function refreshCredits(): Promise<void> {
  const n = await fetchCredits();
  setCredits(n);
}

function setStatus(text: string, isErr = false): void {
  if (!dom) return;
  dom.status.textContent = text;
  dom.status.classList.toggle('err', isErr);
}

function updateMeta(): void {
  if (!dom) return;
  const preset = PRESETS.find((p) => p.id === cfg.preset);
  const parts: string[] = [];
  if (preset) parts.push(preset.label);
  else parts.push(cfg.protocol === 'anthropic' ? 'Anthropic 兼容' : 'OpenAI 兼容');
  if (cfg.model.trim()) parts.push(cfg.model.trim());
  if (cfg.allowTools) parts.push(cfg.feedResults ? '工具+回传' : '仅工具');
  if (!cfg.continuous) parts.push('单轮');
  dom.sub.textContent = parts.join(' · ');
  dom.sub.title = dom.sub.textContent;
}

function updateSendButton(): void {
  if (!dom) return;
  dom.send.textContent = busy ? '停止' : '发送';
  dom.send.classList.toggle('primary', !busy);
  dom.send.title = busy ? '停止生成' : '发送（Enter）';
}

// ---------------- 设置面板 ----------------
function syncFields(): void {
  if (!dom) return;
  dom.preset.value = cfg.preset;
  dom.protocol.value = cfg.protocol;
  dom.base.value = cfg.baseUrl;
  dom.model.value = cfg.model;
  dom.key.value = cfg.apiKey;
  dom.optContinuous.checked = cfg.continuous;
  dom.optTools.checked = cfg.allowTools;
  dom.optFeed.checked = cfg.feedResults;
  dom.optFeed.disabled = !cfg.allowTools;
  const hosted = isHosted();
  dom.protocol.disabled = hosted;
  dom.base.disabled = hosted;
  dom.model.disabled = hosted;
  dom.key.disabled = hosted;
  dom.creditBar.hidden = !hosted;
  dom.base.placeholder = hosted ? '由 WebHDC 云端提供（免配置）' : 'https://api.openai.com/v1';
  dom.model.placeholder = hosted ? '由 WebHDC 云端提供' : 'gpt-4o-mini';
  dom.key.placeholder = hosted ? '无需填写 Key' : '填你的 Key（本地服务可留空）';
}

function applyPreset(id: string): void {
  const preset = PRESETS.find((p) => p.id === id);
  if (!preset) return;
  cfg.preset = preset.id;
  cfg.protocol = preset.protocol;
  cfg.baseUrl = preset.baseUrl;
  cfg.model = preset.model;
  syncFields();
  saveConfig();
  updateMeta();
  if (isHosted()) void refreshCredits();
}

function saveConfig(): void {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(cfg)); } catch { /* ignore */ }
}

function onFieldEdit(): void {
  if (!dom || isHosted()) return;
  cfg.protocol = dom.protocol.value === 'anthropic' ? 'anthropic' : 'openai';
  cfg.baseUrl = dom.base.value.trim();
  cfg.model = dom.model.value.trim();
  cfg.apiKey = dom.key.value.trim();
  const cur = PRESETS.find((p) => p.id === cfg.preset);
  const matches = cur !== undefined && cur.protocol === cfg.protocol
    && cur.baseUrl === cfg.baseUrl && cur.model === cfg.model;
  if (!matches) {
    cfg.preset = cfg.protocol === 'anthropic' ? 'custom-anthropic' : 'custom-openai';
  }
  dom.preset.value = cfg.preset;
  saveConfig();
  updateMeta();
}

function openSettings(open = true): void {
  if (!dom) return;
  settingsOpen = open;
  dom.settings.hidden = !open;
  dom.settingsToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  dom.settingsToggle.textContent = open ? '⚙ 收起设置' : '⚙ 设置';
  if (open && isHosted()) void refreshCredits();
}

// ---------------- 会话 UI ----------------
function scrollChat(): void {
  if (!dom) return;
  dom.messages.scrollTop = dom.messages.scrollHeight;
}

function addUserBubble(text: string): void {
  if (!dom) return;
  const wrap = el('div', 'ai-msg user');
  wrap.append(el('div', 'ai-bubble', text));
  dom.messages.append(wrap);
  scrollChat();
}

function addAssistantBubble(): HTMLDivElement {
  const d = requireDom();
  const wrap = el('div', 'ai-msg assistant');
  const avatar = el('div', 'ai-avatar', 'AI');
  const bubble = el('div', 'ai-bubble');
  wrap.append(avatar, bubble);
  d.messages.append(wrap);
  scrollChat();
  return bubble;
}

function addErrorBubble(text: string): void {
  if (!dom) return;
  const wrap = el('div', 'ai-msg error');
  wrap.append(el('div', 'ai-bubble', text));
  dom.messages.append(wrap);
  scrollChat();
}

function addSystemNote(text: string): void {
  if (!dom) return;
  dom.messages.append(el('div', 'ai-sysnote', text));
  scrollChat();
}

interface ToolCard {
  wrap: HTMLDivElement;
  cmd: HTMLElement;
  out: HTMLElement;
  details: HTMLDetailsElement;
  summary: HTMLElement;
}

function previewCommand(args: string): string {
  try {
    const parsed = JSON.parse(args || '{}') as { command?: unknown };
    if (typeof parsed.command === 'string' && parsed.command) return parsed.command;
  } catch { /* ignore */ }
  return args.trim() || '(空)';
}

function addToolCard(name: string, args: string): ToolCard {
  const d = requireDom();
  const wrap = el('div', 'ai-tool');
  const head = el('div', 'ai-tool-head');
  head.append(el('span', 'ai-tool-name', `⚙ ${name}`));
  const cmd = el('code', 'ai-tool-cmd', previewCommand(args));
  head.append(cmd);
  const details = el('details', 'ai-tool-details');
  details.open = true;
  const summary = el('summary', 'ai-tool-summary', '执行中…');
  const out = el('pre', 'ai-tool-body', '');
  details.append(summary, out);
  wrap.append(head, details);
  d.messages.append(wrap);
  scrollChat();
  return { wrap, cmd, out, details, summary };
}

function fillToolCard(card: ToolCard, output: string): void {
  card.out.textContent = output;
  const lines = output.split('\n').length;
  card.summary.textContent = `输出 · ${output.length} 字符 / ${lines} 行（点击折叠）`;
  card.out.scrollTop = 0;
  scrollChat();
}

function renderWelcome(): void {
  if (!dom) return;
  dom.messages.textContent = '';
  const box = el('div', 'ai-empty');
  box.append(el('div', 'ai-empty-title', 'AI 助手'));
  const p = el('p', 'ai-empty-text', '接入任意 OpenAI / Anthropic 兼容的大模型；在「⚙ 设置」里填 Base URL、模型和 API Key 就能用。');
  const s = el('p', 'ai-empty-text', '开启设备命令工具后，可以让 AI 帮你查系统信息、看文件、分析日志。');
  box.append(p, s);
  const chips = el('div', 'ai-suggest');
  const examples = [
    '看看设备里装了哪些应用',
    '列一下 /data/local/tmp 里的文件',
    '设备现在 CPU 和内存占用怎么样？',
  ];
  for (const text of examples) {
    const b = el('button', '', text);
    b.type = 'button';
    b.addEventListener('click', () => {
      dom?.input.focus();
      if (dom) {
        dom.input.value = text;
        autoGrow();
      }
    });
    chips.append(b);
  }
  box.append(chips);
  dom.messages.append(box);
}

// ---------------- 配置保存 + 初始化 ----------------
function autoGrow(): void {
  if (!dom) return;
  dom.input.style.height = 'auto';
  dom.input.style.height = `${Math.min(140, Math.max(40, dom.input.scrollHeight))}px`;
}

export function initAi(): void {
  const launch = document.getElementById('btnAi');
  if (!launch) return;
  document.body.insertAdjacentHTML('beforeend', MODAL_HTML);

  dom = {
    root: byId<HTMLDivElement>('aiModal'),
    sub: byId<HTMLSpanElement>('aiSub'),
    settings: byId<HTMLDivElement>('aiSettings'),
    settingsToggle: byId<HTMLButtonElement>('aiSettingsToggle'),
    preset: byId<HTMLSelectElement>('aiPreset'),
    protocol: byId<HTMLSelectElement>('aiProtocol'),
    base: byId<HTMLInputElement>('aiBase'),
    model: byId<HTMLInputElement>('aiModel'),
    modelList: byId<HTMLDataListElement>('aiModelList'),
    key: byId<HTMLInputElement>('aiKey'),
    creditBar: byId<HTMLDivElement>('aiCreditBar'),
    credits: byId<HTMLElement>('aiCredits'),
    buy: byId<HTMLButtonElement>('aiBuy'),
    optContinuous: byId<HTMLInputElement>('aiOptContinuous'),
    optTools: byId<HTMLInputElement>('aiOptTools'),
    optFeed: byId<HTMLInputElement>('aiOptFeed'),
    messages: byId<HTMLDivElement>('aiMessages'),
    form: byId<HTMLFormElement>('aiForm'),
    input: byId<HTMLTextAreaElement>('aiInput'),
    send: byId<HTMLButtonElement>('aiSend'),
    status: byId<HTMLParagraphElement>('aiStatus'),
  };

  for (const preset of PRESETS) {
    const opt = el('option', '', preset.label);
    opt.value = preset.id;
    dom.preset.append(opt);
  }
  const models = new Set<string>();
  for (const preset of PRESETS) if (preset.model) models.add(preset.model);
  for (const m of ['gpt-4o', 'gpt-4o-mini', 'gpt-4.1', 'o4-mini', 'deepseek-chat', 'deepseek-reasoner', 'claude-sonnet-4-5', 'claude-3-5-haiku-latest', 'qwen-plus', 'glm-4-flash']) models.add(m);
  for (const m of models) {
    const opt = el('option');
    opt.value = m;
    dom.modelList.append(opt);
  }

  syncFields();
  updateMeta();
  updateSendButton();
  renderWelcome();

  // 设置面板交互
  dom.settingsToggle.addEventListener('click', () => openSettings(!settingsOpen));
  dom.preset.addEventListener('change', () => applyPreset(dom!.preset.value));
  dom.protocol.addEventListener('change', onFieldEdit);
  dom.base.addEventListener('input', onFieldEdit);
  dom.model.addEventListener('input', onFieldEdit);
  dom.key.addEventListener('input', onFieldEdit);
  byId<HTMLButtonElement>('aiSettingsDone').addEventListener('click', () => {
    openSettings(false);
    dom?.input.focus();
  });
  dom.optContinuous.addEventListener('change', () => { cfg.continuous = dom!.optContinuous.checked; saveConfig(); updateMeta(); });
  dom.optTools.addEventListener('change', () => {
    cfg.allowTools = dom!.optTools.checked;
    dom!.optFeed.disabled = !cfg.allowTools;
    saveConfig();
    updateMeta();
  });
  dom.optFeed.addEventListener('change', () => { cfg.feedResults = dom!.optFeed.checked; saveConfig(); updateMeta(); });

  // 打开 / 关闭
  launch.addEventListener('click', () => openModal());
  byId<HTMLButtonElement>('aiClose').addEventListener('click', () => closeModal());
  dom.root.addEventListener('mousedown', (ev) => {
    if (ev.target === dom?.root) closeModal();
  });
  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && dom && !dom.root.hidden) {
      ev.stopPropagation();
      closeModal();
    }
  });

  // 清空对话
  byId<HTMLButtonElement>('aiClear').addEventListener('click', () => {
    if (busy) abortCtl?.abort();
    convo = [];
    renderWelcome();
    setStatus('已清空对话');
  });

  // 发送 / 停止
  dom.send.addEventListener('click', () => {
    if (busy) {
      abortCtl?.abort();
      return;
    }
    void submitInput();
  });
  dom.form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (!busy) void submitInput();
  });
  dom.input.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
      ev.preventDefault();
      if (!busy) void submitInput();
    }
  });
  dom.input.addEventListener('input', () => autoGrow());

  // WebHDC 云端积分：购买、额度同步
  dom.buy.addEventListener('click', () => { void buyCredits(); });
  onCredits((n) => setCredits(n));
  if (isHosted()) void refreshCredits();
  window.addEventListener('focus', () => { if (isHosted()) void refreshCredits(); });
  const params = new URLSearchParams(location.search);
  if (params.get('agentCredits') === 'success') {
    void refreshCredits();
    addSystemNote('支付完成，积分已到账。');
    params.delete('agentCredits');
    const qs = params.toString();
    history.replaceState(null, '', `${location.pathname}${qs ? `?${qs}` : ''}${location.hash}`);
  }

  // 设备连接变化时刷新状态提示
  window.addEventListener('webhdc:connection', () => { /* 预留 */ });
}

async function buyCredits(): Promise<void> {
  if (!dom) return;
  dom.buy.disabled = true;
  dom.buy.textContent = '正在创建支付…';
  const r = await startCheckout();
  dom.buy.disabled = false;
  dom.buy.textContent = '购买积分';
  if (r.url) {
    window.open(r.url, '_blank', 'noopener,noreferrer');
    setStatus('已打开 Stripe 支付页面；支付完成后回到本页会自动刷新额度。');
  } else {
    setStatus(r.error ?? '支付暂不可用', true);
  }
}

function openModal(): void {
  if (!dom) return;
  dom.root.hidden = false;
  const needsSetup = !isHosted() && (!cfg.baseUrl.trim() || !cfg.model.trim() || (!cfg.apiKey.trim() && !isKeyOptional()));
  if (isHosted()) void refreshCredits();
  openSettings(needsSetup);
  updateMeta();
  updateSendButton();
  if (needsSetup) {
    setStatus('先在设置里填好 Base URL、模型和 API Key');
  } else if (!busy) {
    const ctxCount = convo.length;
    setStatus(ctxCount > 1 ? `上下文 ${ctxCount} 条消息` : (cfg.continuous ? '新对话（连续会话已开启）' : '单轮模式：每次发送开启新对话'));
  }
  if (needsSetup) dom.key.focus();
  else dom.input.focus();
}

function closeModal(): void {
  if (!dom) return;
  dom.root.hidden = true;
}

function isKeyOptional(): boolean {
  const preset = PRESETS.find((p) => p.id === cfg.preset);
  return preset?.keyOptional === true;
}

async function submitInput(): Promise<void> {
  if (!dom || busy) return;
  const text = dom.input.value.trim();
  if (!text) return;
  if (!isHosted()) {
    if (!cfg.baseUrl.trim()) { openSettings(true); setStatus('请先填写 Base URL', true); return; }
    if (!cfg.model.trim()) { openSettings(true); setStatus('请先填写模型名称', true); return; }
    if (!cfg.apiKey.trim() && !isKeyOptional() && !/\/\/(localhost|127\.0\.0\.1)[:/]/u.test(cfg.baseUrl)) {
      openSettings(true);
      setStatus('请先在设置里填写 API Key', true);
      return;
    }
  }
  dom.input.value = '';
  autoGrow();
  await runTurn(text);
}

function isAbort(e: unknown): boolean {
  return e instanceof DOMException && e.name === 'AbortError'
    || (e instanceof Error && e.name === 'AbortError');
}

/** 错误信息可能回显 API Key（部分服务会把 Key 片段放进 401 报文），展示前脱敏 */
function maskSecrets(text: string): string {
  let out = text;
  const key = cfg.apiKey.trim();
  if (key.length >= 6) out = out.split(key).join('***');
  return out.replace(/\b(?:sk|ak|api)[-_][A-Za-z0-9_-]{6,}/gu, '***');
}

function describeError(e: unknown): string {
  if (e instanceof TypeError && /fetch|network/iu.test(e.message)) {
    return maskSecrets(`网络请求失败：${e.message}。可能是该接口不允许浏览器跨域（CORS）、地址写错或网络不可达。`);
  }
  return maskSecrets(formatError(e));
}

async function runTurn(userText: string): Promise<void> {
  if (!dom) return;
  if (!cfg.continuous) convo = [];
  convo.push({ role: 'user', text: userText });
  if (dom.messages.querySelector('.ai-empty')) dom.messages.textContent = '';
  addUserBubble(userText);

  busy = true;
  abortCtl = new AbortController();
  updateSendButton();
  const signal = abortCtl.signal;
  const maxRounds = 6;
  let failed = false;

  try {
    for (let round = 0; round < maxRounds; round += 1) {
      if (signal.aborted) break;
      const bubble = addAssistantBubble();
      setStatus(round === 0 ? '正在请求模型…' : '正在继续对话…');
      const onText = (text: string): void => {
        bubble.innerHTML = mdToHtml(text);
        scrollChat();
      };
      const result = isHosted()
        ? await callHosted(signal, onText, round === 0)
        : cfg.protocol === 'anthropic'
          ? await callAnthropic(signal, onText)
          : await callOpenAI(signal, onText);
      bubble.innerHTML = mdToHtml(result.text);
      const willRunTools = result.toolCalls.length > 0 && cfg.allowTools;
      // 模型这一轮只发了工具调用、没有文字：去掉空气泡，避免留一个「…」占位
      if (willRunTools && !result.text.trim()) bubble.closest('.ai-msg')?.remove();

      if (!willRunTools) {
        convo.push({ role: 'assistant', text: result.text, toolCalls: [] });
        break;
      }

      setStatus(`模型请求执行 ${result.toolCalls.length} 个命令…`);
      const calls: ToolCall[] = result.toolCalls.map((tc, i) => ({
        id: tc.id || `call_${round}_${i}`,
        name: tc.name,
        args: tc.args,
      }));
      const results: Array<{ id: string; name: string; args: string; output: string }> = [];
      for (const tc of calls) {
        const card = addToolCard(tc.name, tc.args);
        setStatus(`执行命令：${previewCommand(tc.args).slice(0, 80)}`);
        const output = await executeTool(tc, signal);
        fillToolCard(card, output);
        results.push({ id: tc.id, name: tc.name, args: tc.args, output });
        log(`AI 工具 ${tc.name}：${previewCommand(tc.args)} → ${output.length} 字符`);
      }

      if (!cfg.feedResults) {
        if (result.text.trim()) convo.push({ role: 'assistant', text: result.text, toolCalls: [] });
        addSystemNote('已执行以上命令；「回传工具执行结果」未开启，模型看不到输出，本轮结束。');
        break;
      }

      convo.push({ role: 'assistant', text: result.text, toolCalls: calls });
      convo.push({ role: 'tool', results });
      if (round === maxRounds - 1) {
        addSystemNote(`已达到最多 ${maxRounds} 轮工具调用，停止。`);
      }
    }
    if (signal.aborted) addSystemNote('已停止生成。');
  } catch (e) {
    // 清掉本轮还没产出文字的空气泡，避免「…」占位和错误提示同时显示
    document.querySelectorAll('#aiMessages .ai-msg.assistant').forEach((node) => {
      const b = node.querySelector('.ai-bubble');
      if (b && !b.textContent) node.remove();
    });
    if (isAbort(e) || signal.aborted) {
      addSystemNote('已停止生成。');
    } else {
      addErrorBubble(describeError(e));
      log('AI 请求失败：' + describeError(e), 'err');
      failed = true;
      // 出错时不要把孤立的 user 消息留在上下文里反复消费
      if (convo.length > 0 && convo[convo.length - 1].role === 'user') convo.pop();
    }
  } finally {
    busy = false;
    abortCtl = null;
    updateSendButton();
    if (!dom.root.hidden) {
      if (failed) setStatus('请求失败，请检查设置 / API Key / 网络', true);
      else setStatus(convo.length > 0 ? `上下文 ${convo.length} 条消息` : '就绪');
    }
  }
}

// ---------------- 工具：device_exec ----------------
function openaiTools(): unknown[] {
  return [{
    type: 'function',
    function: {
      name: 'device_exec',
      description: '在已连接的 HarmonyOS / OpenHarmony 设备上通过 hdc shell 执行一条命令并返回 stdout 输出。适合查询系统信息、文件、进程、日志等。命令在设备 shell（非 root）下执行，无交互。',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: '要执行的 shell 命令（单条，非交互，不要用 less/top 之类需要 TTY 的命令）' },
          timeout_ms: { type: 'number', description: '超时毫秒，默认 30000，最大 120000' },
        },
        required: ['command'],
      },
    },
  }];
}

function anthropicTools(): unknown[] {
  return [{
    name: 'device_exec',
    description: '在已连接的 HarmonyOS / OpenHarmony 设备上通过 hdc shell 执行一条命令并返回 stdout 输出。适合查询系统信息、文件、进程、日志等。命令在设备 shell（非 root）下执行，无交互。',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: '要执行的 shell 命令（单条，非交互，不要用 less/top 之类需要 TTY 的命令）' },
        timeout_ms: { type: 'number', description: '超时毫秒，默认 30000，最大 120000' },
      },
      required: ['command'],
    },
  }];
}

async function executeTool(tc: ToolCall, signal: AbortSignal): Promise<string> {
  if (tc.name !== 'device_exec') return `未知工具：${tc.name}`;
  let command = '';
  let timeoutMs = 30_000;
  try {
    const parsed = JSON.parse(tc.args || '{}') as unknown;
    if (parsed && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (typeof obj.command === 'string') command = obj.command;
      if (typeof obj.timeout_ms === 'number' && Number.isFinite(obj.timeout_ms)) {
        timeoutMs = Math.max(1000, Math.min(120_000, Math.round(obj.timeout_ms)));
      }
    }
  } catch {
    return `工具参数不是合法 JSON：${tc.args.slice(0, 300)}`;
  }
  if (!command.trim()) return '缺少 command 参数';
  if (!client.connected) return '设备未连接：请先在页面顶部「选择设备」连接手机';
  try {
    const res = await client.exec(command, { timeout: timeoutMs, signal });
    let out = res.stdout ?? '';
    const extra = (res.messages ?? []).map((m) => m.text).filter(Boolean);
    if (extra.length > 0) {
      out += `${out && !out.endsWith('\n') ? '\n' : ''}${extra.join('\n')}`;
    }
    out = out.replace(/\s+$/u, '');
    if (!out) out = '(无输出)';
    if (out.length > 12_000) out = `${out.slice(0, 12_000)}\n…（输出已截断，共 ${out.length} 字符）`;
    return out;
  } catch (e) {
    return `命令执行失败：${formatError(e)}`;
  }
}

// ---------------- 消息格式转换 ----------------
function systemPrompt(): string {
  const lines: string[] = [
    '你是嵌入在 WebHDC 网页工具里的 AI 助手。用户通过浏览器（WebUSB）连接了一台 HarmonyOS / OpenHarmony 设备。',
    '回答使用中文，简洁准确。',
  ];
  const device = currentDevice();
  if (client.connected && device) {
    const daemon = device.daemon;
    lines.push(`当前设备：${daemon?.name || device.productName || '未知型号'}，serial ${device.serialNumber}${daemon?.version ? `，hdc ${daemon.version}` : ''}。`);
  } else {
    lines.push('当前设备尚未连接。');
  }
  if (cfg.allowTools) {
    lines.push('你可以调用 device_exec 工具在设备上执行 shell 命令来获取真实信息（文件列表、系统属性、进程、日志等）；不确认的路径或事实先查再答，不要编造命令输出。');
    if (!cfg.feedResults) lines.push('注意：用户关闭了「回传工具执行结果」，命令输出不会返回给你。');
  } else {
    lines.push('当前未开启设备命令工具，无法执行命令；需要真实设备数据时请提示用户开启工具。');
  }
  return lines.join('\n');
}

function buildOpenAIMessages(): unknown[] {
  const out: unknown[] = [{ role: 'system', content: systemPrompt() }];
  for (const m of convo) {
    if (m.role === 'user') {
      out.push({ role: 'user', content: m.text });
    } else if (m.role === 'assistant') {
      if (m.toolCalls.length > 0) {
        out.push({
          role: 'assistant',
          content: m.text || null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id, type: 'function', function: { name: tc.name, arguments: tc.args || '{}' },
          })),
        });
      } else {
        out.push({ role: 'assistant', content: m.text });
      }
    } else {
      for (const r of m.results) {
        out.push({ role: 'tool', tool_call_id: r.id, content: r.output });
      }
    }
  }
  return out;
}

function safeParseArgs(args: string): unknown {
  try {
    const v = JSON.parse(args || '{}') as unknown;
    if (v && typeof v === 'object' && !Array.isArray(v)) return v;
  } catch { /* ignore */ }
  return {};
}

function buildAnthropicMessages(): unknown[] {
  const out: Array<Record<string, unknown>> = [];
  const push = (role: 'user' | 'assistant', content: unknown): void => {
    const last = out[out.length - 1];
    // 连续同角色且都是纯文本 user 消息时合并，避免部分服务要求严格交替
    if (role === 'user' && last && last.role === 'user' && typeof last.content === 'string' && typeof content === 'string') {
      last.content = `${last.content}\n\n${content}`;
      return;
    }
    out.push({ role, content });
  };
  for (const m of convo) {
    if (m.role === 'user') {
      push('user', m.text);
    } else if (m.role === 'assistant') {
      const blocks: unknown[] = [];
      if (m.text) blocks.push({ type: 'text', text: m.text });
      for (const tc of m.toolCalls) {
        blocks.push({ type: 'tool_use', id: tc.id, name: tc.name, input: safeParseArgs(tc.args) });
      }
      if (blocks.length === 0) blocks.push({ type: 'text', text: '（空）' });
      push('assistant', blocks);
    } else {
      push('user', m.results.map((r) => ({
        type: 'tool_result', tool_use_id: r.id, content: r.output,
      })));
    }
  }
  return out;
}

// ---------------- HTTP / SSE ----------------
function apiUrl(base: string, suffix: string): string {
  const trimmed = base.trim().replace(/\/+$/u, '');
  if (trimmed.endsWith(`/${suffix}`)) return trimmed;
  return `${trimmed}/${suffix}`;
}

async function httpError(res: Response): Promise<string> {
  let detail = '';
  try {
    const text = await res.text();
    try {
      const json = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
      if (typeof json.error === 'string') detail = json.error;
      else if (json.error && typeof json.error.message === 'string') detail = json.error.message;
      else if (typeof json.message === 'string') detail = json.message;
      else detail = text;
    } catch {
      detail = text;
    }
  } catch { /* ignore */ }
  detail = detail.replace(/\s+/gu, ' ').trim().slice(0, 300);
  const hints: Record<number, string> = {
    400: '请求参数有误',
    401: 'API Key 无效或未授权',
    403: '无权访问（检查 Key 或模型权限）',
    404: '接口或模型不存在（检查 Base URL 与模型名）',
    413: '请求过大',
    429: '请求过于频繁或额度不足',
  };
  const hint = hints[res.status] ?? (res.status >= 500 ? '服务端错误' : res.statusText);
  return `HTTP ${res.status} ${hint}${detail ? ` — ${detail}` : ''}`;
}

async function readSse(res: Response, onData: (data: string) => void): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) {
    const text = await res.text();
    for (const line of text.split(/\r?\n/u)) {
      if (line.startsWith('data:')) onData(line.slice(5).trim());
    }
    return;
  }
  const decoder = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let idx = buf.indexOf('\n');
    while (idx >= 0) {
      const line = buf.slice(0, idx).replace(/\r$/u, '');
      buf = buf.slice(idx + 1);
      if (line.startsWith('data:')) onData(line.slice(5).trim());
      idx = buf.indexOf('\n');
    }
  }
  if (buf.startsWith('data:')) onData(buf.slice(5).trim());
}

// ---------------- OpenAI 兼容 ----------------
interface OpenAiToolCallPart {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface OpenAiChunk {
  choices?: Array<{
    delta?: { content?: string | null; tool_calls?: OpenAiToolCallPart[] };
    message?: {
      content?: string | null;
      tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
    };
  }>;
  error?: { message?: string } | string;
}

function chunkError(err: unknown): string | null {
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === 'string') return msg;
  }
  return null;
}

/** WebHDC 云端（积分）模式：POST /api/agent（服务器端代理 OpenAI 兼容接口，非流式 JSON） */
async function callHosted(signal: AbortSignal, onText: (text: string) => void, charge: boolean): Promise<StreamResult> {
  const body: Record<string, unknown> = { charge, messages: buildOpenAIMessages() };
  if (cfg.allowTools) {
    body.tools = openaiTools();
    body.tool_choice = 'auto';
  }
  const res = await fetch('/api/agent', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-agent-client-id': getClientId(),
    },
    body: JSON.stringify(body),
    signal,
  });
  const creditsHeader = res.headers.get('x-agent-credits');
  if (creditsHeader !== null && Number.isFinite(Number(creditsHeader))) {
    setCredits(Number(creditsHeader));
    notifyCredits(Number(creditsHeader));
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    let code = '';
    try {
      const err = await res.json() as { error?: { code?: string; message?: string } | string };
      if (typeof err.error === 'string') msg = err.error;
      else if (err.error) {
        code = err.error.code ?? '';
        msg = err.error.message ?? msg;
      }
    } catch { /* ignore */ }
    if (res.status === 402 || code === 'NO_CREDITS') {
      throw new Error('积分不足：点击「购买积分」获取额度，或在设置里切回自己的 API Key。');
    }
    if (code === 'NOT_CONFIGURED' || /not configured/iu.test(msg)) {
      throw new Error('WebHDC 云端模型尚未配置，请联系管理员在 /admin 配置上游模型，或在设置里改用你自己的 API Key。');
    }
    throw new Error(msg);
  }
  const data = await res.json() as OpenAiChunk;
  if (data.error) throw new Error(chunkError(data.error) ?? '接口返回错误');
  const message = data.choices?.[0]?.message;
  const text = message?.content ?? '';
  onText(text);
  const toolCalls = (message?.tool_calls ?? [])
    .map((tc, i) => ({ id: tc.id ?? `call_${i}`, name: tc.function?.name ?? '', args: tc.function?.arguments ?? '' }))
    .filter((tc) => tc.name);
  if (charge) void refreshCredits();
  return { text, toolCalls };
}

async function callOpenAI(signal: AbortSignal, onText: (text: string) => void): Promise<StreamResult> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (cfg.apiKey.trim()) headers.authorization = `Bearer ${cfg.apiKey.trim()}`;
  const body: Record<string, unknown> = {
    model: cfg.model.trim(),
    stream: true,
    messages: buildOpenAIMessages(),
  };
  if (cfg.allowTools) {
    body.tools = openaiTools();
    body.tool_choice = 'auto';
  }
  const res = await fetch(apiUrl(cfg.baseUrl, 'chat/completions'), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(await httpError(res));
  const ct = res.headers.get('content-type') ?? '';
  let text = '';
  const callMap = new Map<number, ToolCall>();

  if (ct.includes('application/json')) {
    const json = await res.json() as OpenAiChunk;
    const choice = json.choices?.[0];
    if (json.error) throw new Error(chunkError(json.error) ?? '接口返回错误');
    text = choice?.message?.content ?? '';
    onText(text);
    (choice?.message?.tool_calls ?? []).forEach((tc, i) => {
      callMap.set(i, { id: tc.id ?? `call_${i}`, name: tc.function?.name ?? '', args: tc.function?.arguments ?? '' });
    });
  } else {
    await readSse(res, (data) => {
      if (data === '[DONE]' || !data) return;
      let json: OpenAiChunk;
      try { json = JSON.parse(data) as OpenAiChunk; } catch { return; }
      if (json.error) throw new Error(chunkError(json.error) ?? '接口返回错误');
      const delta = json.choices?.[0]?.delta;
      if (!delta) return;
      if (typeof delta.content === 'string' && delta.content) {
        text += delta.content;
        onText(text);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const part of delta.tool_calls) {
          const idx = typeof part.index === 'number' ? part.index : 0;
          let cur = callMap.get(idx);
          if (!cur) { cur = { id: '', name: '', args: '' }; callMap.set(idx, cur); }
          if (typeof part.id === 'string' && part.id) cur.id = part.id;
          if (part.function) {
            if (typeof part.function.name === 'string' && part.function.name) cur.name += part.function.name;
            if (typeof part.function.arguments === 'string') cur.args += part.function.arguments;
          }
        }
      }
    });
  }

  const toolCalls = [...callMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, tc]) => ({ id: tc.id || `call_${i}`, name: tc.name, args: tc.args }))
    .filter((tc) => tc.name);
  return { text, toolCalls };
}

// ---------------- Anthropic 兼容 ----------------
interface AnthropicEvent {
  type?: string;
  index?: number;
  content_block?: { type?: string; id?: string; name?: string; text?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
  message?: { content?: Array<{ type?: string; id?: string; name?: string; text?: string; input?: unknown }> };
  error?: { message?: string };
}

async function callAnthropic(signal: AbortSignal, onText: (text: string) => void): Promise<StreamResult> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-dangerous-direct-browser-access': 'true',
  };
  if (cfg.apiKey.trim()) headers['x-api-key'] = cfg.apiKey.trim();
  const body: Record<string, unknown> = {
    model: cfg.model.trim(),
    max_tokens: 4096,
    stream: true,
    system: systemPrompt(),
    messages: buildAnthropicMessages(),
  };
  if (cfg.allowTools) body.tools = anthropicTools();
  const res = await fetch(apiUrl(cfg.baseUrl, 'messages'), {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(await httpError(res));
  const ct = res.headers.get('content-type') ?? '';
  let text = '';
  const callMap = new Map<number, ToolCall>();

  if (ct.includes('application/json')) {
    const json = await res.json() as AnthropicEvent;
    if (json.type === 'error' && json.error) throw new Error(json.error.message ?? 'Anthropic 错误');
    for (const block of json.message?.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      if (block.type === 'tool_use') {
        callMap.set(callMap.size, {
          id: block.id ?? `toolu_${callMap.size}`,
          name: block.name ?? '',
          args: JSON.stringify(block.input ?? {}),
        });
      }
    }
    onText(text);
  } else {
    await readSse(res, (data) => {
      if (!data) return;
      let ev: AnthropicEvent;
      try { ev = JSON.parse(data) as AnthropicEvent; } catch { return; }
      switch (ev.type) {
        case 'content_block_start': {
          const block = ev.content_block;
          const idx = ev.index ?? 0;
          if (block?.type === 'tool_use') {
            callMap.set(idx, { id: block.id ?? `toolu_${idx}`, name: block.name ?? '', args: '' });
          } else if (block?.type === 'text' && typeof block.text === 'string' && block.text) {
            text += block.text;
            onText(text);
          }
          break;
        }
        case 'content_block_delta': {
          const delta = ev.delta;
          const idx = ev.index ?? 0;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
            text += delta.text;
            onText(text);
          } else if (delta?.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            const cur = callMap.get(idx);
            if (cur) cur.args += delta.partial_json;
          }
          break;
        }
        case 'error':
          throw new Error(ev.error?.message ?? 'Anthropic 流错误');
        default:
          break;
      }
    });
  }

  const toolCalls = [...callMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([i, tc]) => ({ id: tc.id || `toolu_${i}`, name: tc.name, args: tc.args }))
    .filter((tc) => tc.name);
  return { text, toolCalls };
}
