import { MESSAGE_LEVEL } from '@webhdc/core';
import type { HdcMessage, HdcUsbDevice } from '@webhdc/core';
import { Terminal } from '@xterm/xterm';
import type { ITheme } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './style.css';
import {
  client, log, onConnectionChange, safeStr, setConnection, setLogSink,
} from './ctx';
import { formatBytes, formatError, shellQuote as shq } from './util';
import { initPanels, toggleDevicePop } from './panels';
import { initSysMon, setSysMonTabActive } from './sysmon';
import { initMirror, setMirrorTabActive } from './mirror';
import { initAi } from './ai';
import { initAccount } from './account';

// ---------- 基础 UI 工具 ----------
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const badge = $('badge') as HTMLSpanElement;
const btnPick = $('btnPick'), btnRecent = $('btnRecent'), btnDisconnect = $('btnDisconnect');

let shell: Awaited<ReturnType<typeof client.openShell>> | null = null;

setLogSink((msg, level) => {
  const b = $('logBody');
  const d = document.createElement('div');
  if (level) d.className = `lvl-${level}`;
  d.textContent = msg;
  b.appendChild(d);
  b.scrollTop = b.scrollHeight;
});

function setBadge(state: 'off' | 'wait' | 'on', text: string) {
  badge.className = `badge ${state}`;
  badge.textContent = text;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---------- WebUSB 支持检测 ----------
if (!navigator.usb) {
  setBadge('off', '不支持 WebUSB');
  log('当前浏览器不支持 WebUSB，请用 Chrome/Edge（HTTPS 或 localhost）打开。');
  btnPick.setAttribute('disabled', 'true');
  btnRecent.setAttribute('disabled', 'true');
}

// ---------- 连接状态事件 ----------
client.on('authorizationrequired', () => {
  setBadge('wait', '待授权');
  log('请在手机屏幕上确认“允许 USB 调试”。');
});
client.on('status', (s: unknown) => log('status: ' + safeStr(s)));
client.on('disconnect', () => {
  setBadge('off', '已断开');
  btnDisconnect.setAttribute('disabled', 'true');
  shell = null;
  termInfo.textContent = '';
  setConnection(false, null);
  log('设备已断开。');
});

// 状态胶囊点击 → 设备信息浮层
badge.style.cursor = 'pointer';
badge.title = '点击查看设备信息';
badge.addEventListener('click', () => toggleDevicePop());

// ---------- 连接 / 断开 ----------
async function connect(device: HdcUsbDevice) {
  try {
    setBadge('wait', '连接中…');
    const info = await client.connect(device);
    setBadge('on', '已连接');
    btnDisconnect.removeAttribute('disabled');
    log('已连接：' + safeStr(info));
    setConnection(true, info);
    await startShell();
    await refreshList();
  } catch (e) {
    setBadge('off', '连接失败');
    const msg = (e as Error).message || String(e);
    log('连接失败：' + msg);
    if (/Access denied/i.test(msg)) {
      log('提示：Linux 下是设备节点权限问题，需要 udev 规则（见 README「硬性要求」）；配好后重新选择设备。');
    }
  }
}

btnPick.onclick = async () => {
  try {
    const dev = await client.requestDevice();
    if (dev) await connect(dev);
  } catch (e) {
    log('选择设备取消/失败：' + formatError(e));
  }
};

btnRecent.onclick = async () => {
  try {
    const devs = await client.getDevices();
    if (!devs.length) { log('没有记住的设备，请先“选择设备”。'); return; }
    await connect(devs[0]);
  } catch (e) {
    log('连接上次设备失败：' + formatError(e));
  }
};

btnDisconnect.onclick = async () => {
  try { if (shell) { await shell.close(); shell = null; } } catch { /* ignore */ }
  try { await client.disconnect(); } catch { /* ignore */ }
  setBadge('off', '已断开');
  btnDisconnect.setAttribute('disabled', 'true');
  termInfo.textContent = '';
  term.clear();
  setConnection(false, null);
  log('已主动断开。');
};

// ---------- 终端配色方案 ----------
const THEMES: Record<string, ITheme> = {
  'GitHub Dark': {
    background: '#0d1117', foreground: '#e6edf3', cursor: '#58a6ff', selectionBackground: '#264f78',
    black: '#484f58', red: '#ff7b72', green: '#3fb950', yellow: '#d29922', blue: '#58a6ff',
    magenta: '#bc8cff', cyan: '#39c5cf', white: '#b1bac4',
    brightBlack: '#6e7681', brightRed: '#ffa198', brightGreen: '#56d364', brightYellow: '#e3b341',
    brightBlue: '#79c0ff', brightMagenta: '#d2a8ff', brightCyan: '#56d4dd', brightWhite: '#ffffff',
  },
  'Dracula': {
    background: '#282a36', foreground: '#f8f8f2', cursor: '#f8f8f2', selectionBackground: '#44475a',
    black: '#21222c', red: '#ff5555', green: '#50fa7b', yellow: '#f1fa8c', blue: '#bd93f9',
    magenta: '#ff79c6', cyan: '#8be9fd', white: '#f8f8f2',
    brightBlack: '#6272a4', brightRed: '#ff6e6e', brightGreen: '#69ff94', brightYellow: '#ffffa5',
    brightBlue: '#d6acff', brightMagenta: '#ff92df', brightCyan: '#a4ffff', brightWhite: '#ffffff',
  },
  'One Dark': {
    background: '#282c34', foreground: '#abb2bf', cursor: '#528bff', selectionBackground: '#3e4451',
    black: '#1e2127', red: '#e06c75', green: '#98c379', yellow: '#d19a66', blue: '#61afef',
    magenta: '#c678dd', cyan: '#56b6c2', white: '#abb2bf',
    brightBlack: '#5c6370', brightRed: '#e06c75', brightGreen: '#98c379', brightYellow: '#e5c07b',
    brightBlue: '#61afef', brightMagenta: '#c678dd', brightCyan: '#56b6c2', brightWhite: '#ffffff',
  },
  'GitHub Light': {
    background: '#ffffff', foreground: '#1f2328', cursor: '#0969da', selectionBackground: '#b6e3ff',
    black: '#24292f', red: '#cf222e', green: '#116329', yellow: '#7d4e00', blue: '#0969da',
    magenta: '#8250df', cyan: '#1b7c83', white: '#57606a',
    brightBlack: '#57606a', brightRed: '#a40e26', brightGreen: '#116329', brightYellow: '#7d4e00',
    brightBlue: '#0550ae', brightMagenta: '#6639ba', brightCyan: '#1b6b73', brightWhite: '#424a53',
  },
  'Solarized Dark': {
    background: '#002b36', foreground: '#839496', cursor: '#93a1a1', selectionBackground: '#073642',
    black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2',
    magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
    brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
  },
  'Solarized Light': {
    background: '#fdf6e3', foreground: '#657b83', cursor: '#586e75', selectionBackground: '#eee8d5',
    black: '#073642', red: '#dc322f', green: '#859900', yellow: '#b58900', blue: '#268bd2',
    magenta: '#d33682', cyan: '#2aa198', white: '#eee8d5',
    brightBlack: '#586e75', brightRed: '#cb4b16', brightGreen: '#586e75', brightYellow: '#657b83',
    brightBlue: '#839496', brightMagenta: '#6c71c4', brightCyan: '#93a1a1', brightWhite: '#fdf6e3',
  },
  'Nord': {
    background: '#2e3440', foreground: '#d8dee9', cursor: '#d8dee9', selectionBackground: '#434c5e',
    black: '#3b4252', red: '#bf616a', green: '#a3be8c', yellow: '#ebcb8b', blue: '#81a1c1',
    magenta: '#b48ead', cyan: '#88c0d0', white: '#e5e9f0',
    brightBlack: '#4c566a', brightRed: '#bf616a', brightGreen: '#a3be8c', brightYellow: '#ebcb8b',
    brightBlue: '#81a1c1', brightMagenta: '#b48ead', brightCyan: '#8fbcbb', brightWhite: '#eceff4',
  },
  'Gruvbox Dark': {
    background: '#282828', foreground: '#ebdbb2', cursor: '#ebdbb2', selectionBackground: '#504945',
    black: '#282828', red: '#cc241d', green: '#98971a', yellow: '#d79921', blue: '#458588',
    magenta: '#b16286', cyan: '#689d6a', white: '#a89984',
    brightBlack: '#928374', brightRed: '#fb4934', brightGreen: '#b8bb26', brightYellow: '#fabd2f',
    brightBlue: '#83a598', brightMagenta: '#d3869b', brightCyan: '#8ec07c', brightWhite: '#ebdbb2',
  },
  'Monokai': {
    background: '#272822', foreground: '#f8f8f2', cursor: '#f8f8f2', selectionBackground: '#49483e',
    black: '#272822', red: '#f92672', green: '#a6e22e', yellow: '#f4bf75', blue: '#66d9ef',
    magenta: '#ae81ff', cyan: '#a1efe4', white: '#f8f8f2',
    brightBlack: '#75715e', brightRed: '#f92672', brightGreen: '#a6e22e', brightYellow: '#f4bf75',
    brightBlue: '#66d9ef', brightMagenta: '#ae81ff', brightCyan: '#a1efe4', brightWhite: '#f9f8f5',
  },
  'Tokyo Night': {
    background: '#1a1b26', foreground: '#c0caf5', cursor: '#c0caf5', selectionBackground: '#33467c',
    black: '#15161e', red: '#f7768e', green: '#9ece6a', yellow: '#e0af68', blue: '#7aa2f7',
    magenta: '#bb9af7', cyan: '#7dcfff', white: '#a9b1d6',
    brightBlack: '#414868', brightRed: '#f7768e', brightGreen: '#9ece6a', brightYellow: '#e0af68',
    brightBlue: '#7aa2f7', brightMagenta: '#bb9af7', brightCyan: '#7dcfff', brightWhite: '#c0caf5',
  },
  'Catppuccin Mocha': {
    background: '#1e1e2e', foreground: '#cdd6f4', cursor: '#f5e0dc', selectionBackground: '#585b70',
    black: '#45475a', red: '#f38ba8', green: '#a6e3a1', yellow: '#f9e2af', blue: '#89b4fa',
    magenta: '#f5c2e7', cyan: '#94e2d5', white: '#bac2de',
    brightBlack: '#585b70', brightRed: '#f38ba8', brightGreen: '#a6e3a1', brightYellow: '#f9e2af',
    brightBlue: '#89b4fa', brightMagenta: '#f5c2e7', brightCyan: '#94e2d5', brightWhite: '#a6adc8',
  },
};
const DEFAULT_THEME = 'GitHub Dark';

// ---------- 终端（xterm.js + openShell / exec） ----------
const terminalEl = $('terminal');
const term = new Terminal({
  cursorBlink: true,
  fontSize: 14,
  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", monospace',
  scrollback: 8000,
  allowTransparency: false,
  theme: THEMES[DEFAULT_THEME],
});
const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.open(terminalEl);
fitAddon.fit();
window.addEventListener('resize', () => { try { fitAddon.fit(); } catch { /* ignore */ } });

const themeSel = $('themeSel') as HTMLSelectElement;
const termInfo = $('termInfo');
for (const name of Object.keys(THEMES)) {
  const opt = document.createElement('option');
  opt.value = name;
  opt.textContent = name;
  themeSel.appendChild(opt);
}
function updateTermInfo() { termInfo.textContent = `${term.cols}×${term.rows}`; termInfo.title = '终端列数 × 行数'; }
function applyTheme(name: string) {
  const theme = THEMES[name] ?? THEMES[DEFAULT_THEME];
  term.options.theme = theme;
  terminalEl.style.background = String(theme.background ?? '#0d1117');
  themeSel.value = name in THEMES ? name : DEFAULT_THEME;
}
term.onResize(() => updateTermInfo());
let savedTheme = DEFAULT_THEME;
try { savedTheme = localStorage.getItem('webhdc.theme') ?? DEFAULT_THEME; } catch { /* ignore */ }
applyTheme(savedTheme);
updateTermInfo();
themeSel.onchange = () => {
  applyTheme(themeSel.value);
  termThemeManual = true;
  try {
    localStorage.setItem('webhdc.theme', themeSel.value);
    localStorage.setItem('webhdc.themeManual', '1');
  } catch { /* ignore */ }
};

// ---------- 明暗主题（参考 Tango 的浅色配色） ----------
type AppTheme = 'dark' | 'light';
let termThemeManual = false;
try { termThemeManual = localStorage.getItem('webhdc.themeManual') === '1'; } catch { /* ignore */ }
let appTheme: AppTheme = 'dark';
try {
  const saved = localStorage.getItem('webhdc.appTheme');
  if (saved === 'light' || saved === 'dark') appTheme = saved;
  else if (window.matchMedia('(prefers-color-scheme: light)').matches) appTheme = 'light';
} catch { /* ignore */ }

function applyAppTheme(next: AppTheme) {
  appTheme = next;
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('webhdc.appTheme', next); } catch { /* ignore */ }
  // 终端配色跟随明暗默认值（仅当用户没手动选过终端配色时）
  if (!termThemeManual) {
    const cur = themeSel.value;
    if (next === 'light' && cur === 'GitHub Dark') applyTheme('GitHub Light');
    else if (next === 'dark' && cur === 'GitHub Light') applyTheme('GitHub Dark');
  }
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = next === 'light' ? '#f3f5f9' : '#080b11';
}
applyAppTheme(appTheme);
$('btnTheme').addEventListener('click', () => {
  applyAppTheme(appTheme === 'dark' ? 'light' : 'dark');
});

// 终端模式：交互 shell ⇄ 一次性 exec 命令（带历史）
let termMode: 'shell' | 'exec' = 'shell';
const modeShellBtn = $<HTMLButtonElement>('modeShell');
const modeExecBtn = $<HTMLButtonElement>('modeExec');
const execRow = $<HTMLFormElement>('execRow');
const execInput = $<HTMLInputElement>('execInput');
const execRun = $<HTMLButtonElement>('execRun');
const execHistory: string[] = [];
let execHistIdx = -1;
let execDraft = '';
let execBusy = false;

function setTermMode(mode: 'shell' | 'exec') {
  termMode = mode;
  modeShellBtn.classList.toggle('active', mode === 'shell');
  modeExecBtn.classList.toggle('active', mode === 'exec');
  execRow.hidden = mode !== 'exec';
  term.options.disableStdin = mode === 'exec';
  if (mode === 'exec') execInput.focus(); else term.focus();
}

function showHdcMessage(message: HdcMessage) {
  if (message.level === MESSAGE_LEVEL.FAIL) term.write(`\r\n\x1b[31m[Fail]\x1b[0m ${message.text}`);
  else if (message.level === MESSAGE_LEVEL.INFO) term.write(`\r\n\x1b[2m[Info] ${message.text}\x1b[0m`);
  else term.write(`\r\n${message.text}`);
}

async function runExecCommand(event: Event) {
  event.preventDefault();
  const command = execInput.value.trim();
  if (!command || execBusy || !client.connected) return;
  execInput.value = '';
  execHistory.push(command);
  execHistIdx = -1;
  execDraft = '';
  term.write(`\x1b[1;34m$\x1b[0m \x1b[1m${command}\x1b[0m\r\n`);
  execBusy = true;
  execRun.disabled = true;
  let lastByte = 0x0a;
  try {
    await client.exec(command, {
      timeout: 60_000,
      onOutput: (data: Uint8Array) => {
        if (data.length > 0) lastByte = data[data.length - 1];
        term.write(data);
      },
      onMessage: showHdcMessage,
    });
    if (lastByte !== 0x0a) term.write('\r\n');
  } catch (e) {
    term.write(`\r\n\x1b[31m[Error]\x1b[0m ${formatError(e)}\r\n`);
  } finally {
    execBusy = false;
    execRun.disabled = false;
    execInput.focus();
  }
}

execRow.addEventListener('submit', (ev) => void runExecCommand(ev));
execInput.addEventListener('keydown', (ev) => {
  if (ev.key === 'ArrowUp' && execHistory.length > 0) {
    ev.preventDefault();
    if (execHistIdx === -1) {
      execDraft = execInput.value;
      execHistIdx = execHistory.length - 1;
    } else {
      execHistIdx = Math.max(0, execHistIdx - 1);
    }
    execInput.value = execHistory[execHistIdx];
  } else if (ev.key === 'ArrowDown' && execHistIdx !== -1) {
    ev.preventDefault();
    execHistIdx += 1;
    if (execHistIdx >= execHistory.length) {
      execHistIdx = -1;
      execInput.value = execDraft;
    } else {
      execInput.value = execHistory[execHistIdx];
    }
  }
});
modeShellBtn.onclick = () => setTermMode('shell');
modeExecBtn.onclick = () => setTermMode('exec');
$('btnTermClear').onclick = () => { term.clear(); if (termMode === 'shell') term.focus(); };

term.writeln('\x1b[1;34mWebHDC 终端\x1b[0m');
term.writeln('提示：交互模式是设备真实 shell；命令模式可执行一次性命令（↑↓ 历史）。');
term.writeln('');

// 用户按键 → 写入 openShell 会话
term.onData((data) => {
  if (shell) { shell.writeText(data).catch((e: Error) => log('写入失败：' + e.message, 'err')); }
  else if (client.connected) term.write('\x1b[31m[shell 未就绪]\x1b[0m');
  else term.write('\x1b[31m[未连接]\x1b[0m');
});

const DEBUG = /[#?&]debug\b/.test(location.hash) || new URLSearchParams(location.search).has('debug');
if (DEBUG) {
  (window as unknown as Record<string, unknown>).__hdc = { client, term, setConnection, showTab };
}

async function startShell() {
  if (shell) return;
  try {
    shell = await client.openShell({
      onData: (bytes: Uint8Array) => {
        if (DEBUG) {
          const w = window as unknown as Record<string, unknown>;
          w.__shellBytes = ((w.__shellBytes as number) || 0) + bytes.byteLength;
          w.__shellText = ((w.__shellText as string) || '') + new TextDecoder().decode(bytes);
        }
        term.write(bytes);
      },
    });
    log('openShell 会话已开启。');
    if (termMode === 'shell') term.focus();
    // 设备 shell 默认没有 TERM，ls/grep 等都不出颜色；上来先设好再清屏
    try {
      await shell.writeText('export TERM=xterm-256color COLORTERM=truecolor\n');
      await sleep(350);
      await shell.writeText('clear 2>/dev/null || printf "\\033[2J\\033[H"\n');
    } catch { /* ignore */ }
  } catch (e) {
    log('openShell 失败：' + formatError(e), 'err');
  }
}

// ---------- 文件管理器 ----------
interface Entry {
  name: string;
  isDir: boolean;
  isLink: boolean;
  linkTarget?: string;
  size: number;
  mtime: string;
  perm: string;
}
const fileBody = $('fileBody');
const fileMsg = $('fileMsg');
const selInfo = $('selInfo');
const crumbsEl = $('crumbs');
const emptyHint = $('emptyHint');
const filterInput = $('filter') as HTMLInputElement;

let cwd = '/data/local/tmp';
let entries: Entry[] = [];
let loading = false;
let selectedName: string | null = null;
let sortKey: 'name' | 'size' | 'time' = 'name';
let sortAsc = true;

function normalizePath(p: string): string {
  const abs = p.startsWith('/');
  const parts: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return (abs ? '/' : '') + parts.join('/');
}
function joinPath(dir: string, name: string): string {
  return dir.endsWith('/') ? dir + name : `${dir}/${name}`;
}
function parentPath(p: string): string {
  const n = normalizePath(p);
  if (n === '/' || n === '') return '/';
  const i = n.lastIndexOf('/');
  return i <= 0 ? '/' : n.slice(0, i);
}

// 解析一行 `ls -l`。兼容 HarmonyOS（2025-01-21 20:37）和 Android（Jan 21 20:37）两种时间格式
const LS_RE = /^(\S{10}[.+@]?)\s+\d+\s+\S+\s+\S+\s+(\d+(?:,\s*\d+)?)\s+((?:\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})|(?:\S+\s+\d+\s+[\d:]+))\s+(.+)$/;
function parseLsLine(line: string): Entry | null {
  const m = line.match(LS_RE);
  if (!m) return null;
  const perm = m[1];
  let name = m[4];
  const isLink = perm.startsWith('l');
  let linkTarget: string | undefined;
  if (isLink) {
    const idx = name.indexOf(' -> ');
    if (idx >= 0) { linkTarget = name.slice(idx + 4); name = name.slice(0, idx); }
  }
  if (name === '.' || name === '..') return null;
  const size = parseInt(m[2].split(',')[0].replace(/[^\d]/g, ''), 10) || 0;
  return { name, isDir: perm.startsWith('d'), isLink, linkTarget, size, mtime: m[3], perm };
}

function setStatus(text: string) { fileMsg.textContent = text; }
function updateSelInfo() {
  const e = entries.find((x) => x.name === selectedName);
  selInfo.textContent = e ? `已选：${e.name}${e.isDir ? '（文件夹）' : ' · ' + formatBytes(e.size)}` : '';
}

async function refreshList() {
  if (loading) return;
  loading = true;
  renderCrumbs();
  try {
    const res = await client.exec(`ls -l ${shq(cwd)}`, { timeout: 15_000 });
    const lines = (res.stdout || '').split(/\r?\n/);
    const next: Entry[] = [];
    for (const line of lines) {
      if (!line.trim() || line.startsWith('total ')) continue;
      const e = parseLsLine(line);
      if (e) next.push(e);
    }
    entries = next;
    if (selectedName && !entries.some((e) => e.name === selectedName)) selectedName = null;
    renderList();
    setStatus(`${cwd} · ${entries.length} 项`);
  } catch (e) {
    entries = [];
    renderList();
    setStatus('列目录失败：' + formatError(e));
    log('列目录失败：' + formatError(e), 'err');
  } finally {
    loading = false;
  }
}

function renderCrumbs() {
  crumbsEl.innerHTML = '';
  const parts = normalizePath(cwd).split('/').filter(Boolean);
  const rootBtn = document.createElement('button');
  rootBtn.className = 'crumb' + (parts.length === 0 ? ' cur' : '');
  rootBtn.textContent = '/';
  rootBtn.title = '/';
  rootBtn.onclick = () => navigate('/');
  crumbsEl.appendChild(rootBtn);
  let acc = '';
  parts.forEach((seg, i) => {
    acc += '/' + seg;
    if (i > 0) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '/';
      crumbsEl.appendChild(sep);
    }
    const b = document.createElement('button');
    b.className = 'crumb' + (i === parts.length - 1 ? ' cur' : '');
    b.textContent = seg;
    const target = acc;
    b.onclick = () => navigate(target);
    crumbsEl.appendChild(b);
  });
}

function visibleEntries(): Entry[] {
  const q = filterInput.value.trim().toLowerCase();
  const list = q ? entries.filter((e) => e.name.toLowerCase().includes(q)) : entries.slice();
  list.sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    let cmp = 0;
    if (sortKey === 'name') cmp = a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    else if (sortKey === 'size') cmp = a.size - b.size;
    else cmp = a.mtime.localeCompare(b.mtime);
    if (cmp === 0) cmp = a.name.localeCompare(b.name);
    return sortAsc ? cmp : -cmp;
  });
  return list;
}

function renderList() {
  const list = visibleEntries();
  fileBody.innerHTML = '';
  for (const e of list) {
    const tr = document.createElement('tr');
    tr.className = 'row' + (e.isDir ? ' dir' : '') + (e.name === selectedName ? ' selected' : '');
    tr.dataset.name = e.name;
    tr.dataset.dir = e.isDir ? '1' : '0';

    const tdName = document.createElement('td');
    tdName.className = 'col-name';
    tdName.title = e.name + (e.linkTarget ? ` → ${e.linkTarget}` : '');
    const icon = document.createElement('span');
    icon.className = 'icon';
    icon.textContent = e.isDir ? '📁' : e.isLink ? '🔗' : '📄';
    const nm = document.createElement('span');
    nm.className = 'fname';
    nm.textContent = e.name;
    tdName.append(icon, nm);
    if (e.linkTarget) {
      const t = document.createElement('span');
      t.className = 'link';
      t.textContent = '→ ' + e.linkTarget;
      tdName.appendChild(t);
    }

    const tdSize = document.createElement('td');
    tdSize.className = 'col-size';
    tdSize.textContent = e.isDir ? '-' : formatBytes(e.size);

    const tdTime = document.createElement('td');
    tdTime.className = 'col-time';
    tdTime.textContent = e.mtime;

    const tdPerm = document.createElement('td');
    tdPerm.className = 'col-perm';
    tdPerm.textContent = e.perm;

    const tdAct = document.createElement('td');
    tdAct.className = 'col-act';
    const mk = (label: string, act: string) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.dataset.act = act;
      return b;
    };
    tdAct.appendChild(e.isDir ? mk('打开', 'open') : mk('下载', 'dl'));
    tdAct.appendChild(mk('重命名', 'rn'));
    tdAct.appendChild(mk('删除', 'rm'));

    tr.append(tdName, tdSize, tdTime, tdPerm, tdAct);
    fileBody.appendChild(tr);
  }
  emptyHint.hidden = list.length > 0;
  renderSortIndicators();
  updateSelInfo();
}

function renderSortIndicators() {
  document.querySelectorAll('th.sortable').forEach((th) => {
    const el = th as HTMLElement;
    el.classList.toggle('sorted', el.dataset.sort === sortKey);
    let arrow = el.querySelector('.arrow');
    if (el.dataset.sort === sortKey) {
      if (!arrow) { arrow = document.createElement('span'); arrow.className = 'arrow'; el.appendChild(arrow); }
      arrow.textContent = sortAsc ? '▲' : '▼';
    } else if (arrow) {
      arrow.remove();
    }
  });
}

function navigate(path: string) {
  cwd = normalizePath(path) || '/';
  selectedName = null;
  filterInput.value = '';
  void refreshList();
}

fileBody.addEventListener('click', (ev) => {
  const target = ev.target as HTMLElement;
  const tr = target.closest('tr');
  if (!tr) return;
  const name = tr.dataset.name as string;
  const isDir = tr.dataset.dir === '1';
  const btn = target.closest('button') as HTMLButtonElement | null;
  if (btn) {
    const act = btn.dataset.act;
    const full = joinPath(cwd, name);
    if (act === 'open') navigate(full);
    else if (act === 'dl') void downloadFile(full, name);
    else if (act === 'rm') void removeEntry(full, name, isDir);
    else if (act === 'rn') void renameEntry(full, name);
    return;
  }
  // 点整行：文件夹直接进入（像网盘），文件则选中
  if (isDir) navigate(joinPath(cwd, name));
  else { selectedName = name; renderList(); }
});

fileBody.addEventListener('dblclick', (ev) => {
  const tr = (ev.target as HTMLElement).closest('tr');
  if (!tr || tr.dataset.dir === '1') return;
  const name = tr.dataset.name as string;
  void downloadFile(joinPath(cwd, name), name);
});

document.querySelectorAll('th.sortable').forEach((th) => {
  (th as HTMLElement).addEventListener('click', () => {
    const key = (th as HTMLElement).dataset.sort as 'name' | 'size' | 'time';
    if (sortKey === key) sortAsc = !sortAsc;
    else { sortKey = key; sortAsc = true; }
    renderList();
  });
});

filterInput.addEventListener('input', () => renderList());

async function removeEntry(full: string, name: string, isDir: boolean) {
  if (!confirm(`确认删除${isDir ? '文件夹' : '文件'} ${name} ？${isDir ? '\n（会递归删除目录下所有内容）' : ''}`)) return;
  try {
    await client.exec(`rm -rf ${shq(full)}`, { timeout: 20_000 });
    log('已删除 ' + full);
    setStatus('已删除 ' + name);
    await refreshList();
  } catch (e) {
    setStatus('删除失败：' + formatError(e));
    log('删除失败：' + formatError(e), 'err');
  }
}

async function renameEntry(full: string, name: string) {
  const next = prompt('新名称', name);
  if (!next || next === name || next.includes('/')) return;
  try {
    await client.exec(`mv ${shq(full)} ${shq(joinPath(cwd, next))}`, { timeout: 20_000 });
    log(`已重命名 ${name} → ${next}`);
    setStatus(`已重命名 ${name} → ${next}`);
    await refreshList();
  } catch (e) {
    setStatus('重命名失败：' + formatError(e));
    log('重命名失败：' + formatError(e), 'err');
  }
}

$('btnMkdir').onclick = async () => {
  const name = prompt('新文件夹名称');
  if (!name) return;
  try {
    await client.exec(`mkdir -p ${shq(joinPath(cwd, name))}`, { timeout: 15_000 });
    log('已新建文件夹 ' + joinPath(cwd, name));
    await refreshList();
  } catch (e) {
    setStatus('新建文件夹失败：' + formatError(e));
  }
};

$('btnRefresh').onclick = () => { void refreshList(); };
$('btnUp').onclick = () => navigate(parentPath(cwd));

// 上传：sendFile 直接吃浏览器 File/Blob
async function uploadFiles(files: FileList | File[]) {
  for (const f of Array.from(files)) {
    const target = joinPath(cwd, f.name);
    try {
      setStatus(`上传中：${f.name} → ${target}`);
      await client.sendFile(f, target, {
        timeout: 120_000,
        onProgress: ({ ratio }: { ratio: number }) =>
          setStatus(`上传 ${f.name} ${(ratio * 100).toFixed(0)}%`),
      });
      log('已上传 ' + f.name + ' → ' + target);
    } catch (e) {
      setStatus('上传失败：' + formatError(e));
      log('上传失败：' + formatError(e), 'err');
    }
  }
  await refreshList();
}

$('fileInput').addEventListener('change', (e) => {
  const input = e.target as HTMLInputElement;
  if (input.files) void uploadFiles(input.files);
  input.value = '';
});

// 拖拽上传
const dnd = $('dnd');
['dragenter', 'dragover'].forEach((ev) =>
  dnd.addEventListener(ev, (e) => { e.preventDefault(); dnd.classList.add('hover'); })
);
['dragleave', 'drop'].forEach((ev) =>
  dnd.addEventListener(ev, (e) => { e.preventDefault(); dnd.classList.remove('hover'); })
);
dnd.addEventListener('drop', (e) => {
  if (e.dataTransfer?.files?.length) void uploadFiles(e.dataTransfer.files);
});

// 下载：用 core 的 receiveFile 直接拿 Blob（不再走 base64 兜底）
async function downloadFile(remotePath: string, name: string) {
  try {
    setStatus(`下载中：${name} …`);
    const res = await client.receiveFile(remotePath, {
      timeout: 300_000,
      onProgress: ({ ratio }: { ratio: number }) => setStatus(`下载 ${name} ${(ratio * 100).toFixed(0)}%`),
    });
    const data = res.blob ?? new Blob([Uint8Array.from(res.data ?? new Uint8Array())]);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(data);
    a.download = name;
    a.click();
    URL.revokeObjectURL(a.href);
    setStatus(`已下载 ${name}（${formatBytes(res.size)}）`);
    log('已下载 ' + remotePath);
  } catch (e) {
    setStatus('下载失败：' + formatError(e));
    log('下载失败：' + formatError(e), 'err');
  }
}

// ---------- Tabs + hash 路由（#/terminal #/files #/transfer #/sysmon #/mirror #/screenshot #/apps #/devtools） ----------
const TAB_IDS = ['terminal', 'files', 'transfer', 'sysmon', 'mirror', 'screenshot', 'apps', 'devtools'] as const;
type TabId = (typeof TAB_IDS)[number];

function resolveHash(): TabId {
  const raw = location.hash.replace(/^#\/?/, '').split(/[?&]/)[0];
  return (TAB_IDS as readonly string[]).includes(raw) ? (raw as TabId) : 'terminal';
}

function showTab(id: TabId, updateHash: boolean) {
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', (t as HTMLElement).dataset.tab === id);
  });
  document.querySelectorAll('.tabpane').forEach((p) => {
    p.classList.toggle('active', p.id === `pane-${id}`);
  });
  if (updateHash && location.hash !== `#/${id}`) {
    try { history.replaceState(null, '', `#/${id}`); } catch { /* ignore */ }
  }
  setSysMonTabActive(id === 'sysmon');
  setMirrorTabActive(id === 'mirror');
  try { fitAddon.fit(); } catch { /* ignore */ }
  if (id === 'terminal') {
    if (termMode === 'exec') execInput.focus(); else term.focus();
  }
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    showTab((tab as HTMLElement).dataset.tab as TabId, true);
  });
});
window.addEventListener('hashchange', () => showTab(resolveHash(), false));
showTab(resolveHash(), false);

// Alt+1..6 快捷切换功能
window.addEventListener('keydown', (ev) => {
  if (!ev.altKey || ev.ctrlKey || ev.metaKey) return;
  const idx = Number(ev.key) - 1;
  if (Number.isInteger(idx) && idx >= 0 && idx < TAB_IDS.length) {
    ev.preventDefault();
    showTab(TAB_IDS[idx], true);
  }
});

// 左侧功能栏收起 / 展开
const sidenav = $('sidenav');
let navCollapsed = false;
try { navCollapsed = localStorage.getItem('webhdc.navCollapsed') === '1'; } catch { /* ignore */ }
function applyNavCollapsed(collapsed: boolean) {
  sidenav.classList.toggle('collapsed', collapsed);
  try { localStorage.setItem('webhdc.navCollapsed', collapsed ? '1' : '0'); } catch { /* ignore */ }
  window.dispatchEvent(new Event('resize'));
}
applyNavCollapsed(navCollapsed);
$('btnNavCollapse').addEventListener('click', () => { navCollapsed = !navCollapsed; applyNavCollapsed(navCollapsed); });

// 底部日志抽屉收起 / 展开
const logPanel = $('logPanel');
const btnLogToggle = $<HTMLButtonElement>('btnLogToggle');
let logCollapsed = false;
try { logCollapsed = localStorage.getItem('webhdc.logCollapsed') === '1'; } catch { /* ignore */ }
function applyLogCollapsed(collapsed: boolean) {
  logPanel.classList.toggle('collapsed', collapsed);
  btnLogToggle.dataset.collapsed = collapsed ? '1' : '0';
  $('logToggleLabel').textContent = collapsed ? '展开' : '收起';
  btnLogToggle.title = collapsed ? '展开日志' : '收起日志';
  try { localStorage.setItem('webhdc.logCollapsed', collapsed ? '1' : '0'); } catch { /* ignore */ }
  window.dispatchEvent(new Event('resize'));
}
applyLogCollapsed(logCollapsed);
btnLogToggle.addEventListener('click', () => { logCollapsed = !logCollapsed; applyLogCollapsed(logCollapsed); });

// ---------- 分栏拖拽（左右：侧栏宽度 / 上下：日志高度） ----------
const NAV_MIN = 168;
const NAV_MAX = 380;
const LOG_MIN = 88;
const LOG_MAX = 520;
const navResizer = $('resizeNav');
const logResizer = $('resizeLog');
let navWidth = 212;
let logHeight = 156;
try {
  navWidth = Number(localStorage.getItem('webhdc.navWidth')) || 212;
  logHeight = Number(localStorage.getItem('webhdc.logHeight')) || 156;
} catch { /* ignore */ }

function setNavWidth(w: number, persist = true) {
  const max = Math.min(NAV_MAX, Math.round(window.innerWidth * 0.42));
  navWidth = Math.round(Math.max(NAV_MIN, Math.min(max, w)));
  sidenav.style.setProperty('--nav-w', `${navWidth}px`);
  if (persist) { try { localStorage.setItem('webhdc.navWidth', String(navWidth)); } catch { /* ignore */ } }
}
function setLogHeight(h: number, persist = true) {
  const max = Math.min(LOG_MAX, Math.round(window.innerHeight * 0.62));
  logHeight = Math.round(Math.max(LOG_MIN, Math.min(max, h)));
  logPanel.style.setProperty('--log-h', `${logHeight}px`);
  if (persist) { try { localStorage.setItem('webhdc.logHeight', String(logHeight)); } catch { /* ignore */ } }
}
setNavWidth(navWidth, false);
setLogHeight(logHeight, false);

function attachResizer(
  handle: HTMLElement,
  axis: 'x' | 'y',
  blocked: () => boolean,
  read: () => number,
  apply: (size: number) => void,
) {
  const cls = axis === 'x' ? 'resizing-col' : 'resizing-row';
  handle.addEventListener('pointerdown', (ev) => {
    if (blocked()) return;
    ev.preventDefault();
    try { handle.setPointerCapture(ev.pointerId); } catch { /* 合成事件无真实 pointer，忽略 */ }
    handle.classList.add('active');
    document.body.classList.add(cls);
    const startPos = axis === 'x' ? ev.clientX : ev.clientY;
    const startSize = read();
    const onMove = (e: PointerEvent) => {
      const pos = axis === 'x' ? e.clientX : e.clientY;
      const delta = pos - startPos;
      apply(axis === 'x' ? startSize + delta : startSize - delta);
      try { fitAddon.fit(); } catch { /* ignore */ }
    };
    const onUp = () => {
      handle.classList.remove('active');
      document.body.classList.remove(cls);
      handle.removeEventListener('pointermove', onMove);
      handle.removeEventListener('pointerup', onUp);
      handle.removeEventListener('pointercancel', onUp);
      try { fitAddon.fit(); } catch { /* ignore */ }
    };
    handle.addEventListener('pointermove', onMove);
    handle.addEventListener('pointerup', onUp);
    handle.addEventListener('pointercancel', onUp);
  });
  // 键盘可达：方向键每次调 16px
  handle.addEventListener('keydown', (ev) => {
    if (blocked()) return;
    const step = 16;
    if (axis === 'x' && (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight')) {
      ev.preventDefault();
      setNavWidth(read() + (ev.key === 'ArrowRight' ? step : -step));
    } else if (axis === 'y' && (ev.key === 'ArrowUp' || ev.key === 'ArrowDown')) {
      ev.preventDefault();
      setLogHeight(read() + (ev.key === 'ArrowUp' ? step : -step));
    }
    try { fitAddon.fit(); } catch { /* ignore */ }
  });
}

attachResizer(navResizer, 'x', () => sidenav.classList.contains('collapsed'),
  () => sidenav.getBoundingClientRect().width, (size) => setNavWidth(size));
attachResizer(logResizer, 'y', () => logPanel.classList.contains('collapsed'),
  () => logPanel.getBoundingClientRect().height, (size) => setLogHeight(size));

window.addEventListener('resize', () => {
  setNavWidth(navWidth, false);
  setLogHeight(logHeight, false);
});

$('btnClearLog').onclick = () => { $('logBody').innerHTML = ''; };

// 点浮层外面收起设备信息
document.addEventListener('click', (ev) => {
  const pop = $('devicePop');
  if (pop.hidden) return;
  const target = ev.target as Node;
  if (!pop.contains(target) && target !== badge && !badge.contains(target)) pop.hidden = true;
});

// 面板（传输 / 截图 / 应用 / WebView 调试）
initPanels();
initSysMon();
initMirror();
initAi();
void initAccount();

// 连接状态变化时同步顶栏状态胶囊（面板触发的状态变化也保持一致）
onConnectionChange((connected) => {
  if (connected) setBadge('on', '已连接');
  else if (badge.textContent !== '连接失败') setBadge('off', '已断开');
});

log('WebHDC 就绪。');
