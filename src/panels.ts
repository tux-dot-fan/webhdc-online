// 从官方 demo（yearsyan/webhdc apps/demo）整合的各功能面板：
// 设备信息浮层 / 文件传输 / 屏幕截图 / 应用管理（HAP 安装、列表、卸载）/ WebView 调试
import type { HdcForward, HdcProgress } from '@webhdc/core';
import { MESSAGE_LEVEL } from '@webhdc/core';
import { client, currentDevice, isConnected, log, onConnectionChange } from './ctx';
import {
  $, cleanTerminalText, formatBytes, formatError, joinRemotePath, percentOf, shellQuote,
} from './util';
import {
  DEVTOOLS_SOCKET_COMMAND, devtoolsWebSocketPath, parseDevtoolsSockets, parseDevtoolsTargets,
  parseDevtoolsVersion, resolveDevtoolsFrontendUrl,
} from './devtools/discovery';
import type { DevtoolsSocket, DevtoolsTarget, DevtoolsVersion } from './devtools/discovery';
import { decodeHttpBody, requestForwardHttp } from './devtools/http';
import { DevtoolsMessageBridge } from './devtools/messageBridge';
import type { DevtoolsBridgeStatus } from './devtools/messageBridge';

// 小型 DOM 构造器
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { className?: string } = {},
  children: Array<Node | string> = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const c of children) node.append(c);
  return node;
}

// ============================================================
// 设备信息浮层（点顶栏状态胶囊展开）
// ============================================================
const PARAM_COMMANDS: ReadonlyArray<readonly [string, string]> = [
  ['设备型号', 'param get const.product.model'],
  ['产品名称', 'param get const.product.name'],
  ['软件版本', 'param get const.product.software.version'],
  ['API 版本', 'param get const.ohos.apiversion'],
  ['CPU ABI', 'param get const.product.cpu.abilist'],
  ['构建类型', 'param get const.product.build.type'],
];

const devicePop = $('devicePop');

export function toggleDevicePop(force?: boolean): void {
  const hide = force === undefined ? !devicePop.hidden : !force;
  devicePop.hidden = hide;
  if (!hide) renderDevicePop();
}

function renderDevicePop(): void {
  devicePop.textContent = '';
  const device = currentDevice();
  devicePop.append(el('p', { className: 'pop-title', textContent: '设备信息' }));
  if (!device) {
    devicePop.append(el('p', { className: 'muted', textContent: '未连接设备' }));
    return;
  }
  const daemon = device.daemon;
  const rows: Array<[string, string]> = [
    ['设备', daemon?.name || device.productName || '—'],
    ['序列号', device.serialNumber || '—'],
    ['VID / PID', `${device.vendorIdHex} / ${device.productIdHex}`],
    ['HDC daemon', daemon?.version || '—'],
    ['USB 接口', `IF ${device.interface.interfaceNumber} · IN ${device.interface.inputEndpoint} / OUT ${device.interface.outputEndpoint}`],
    ['授权状态', daemon?.authStatus || '—'],
  ];
  const dl = el('dl', { className: 'pop-rows' });
  for (const [label, value] of rows) {
    dl.append(el('div', { className: 'pop-row' }, [
      el('dt', { textContent: label }),
      el('dd', { textContent: value }),
    ]));
  }
  devicePop.append(dl);
  if (daemon && daemon.supportFeatures.length > 0) {
    const chips = el('div', { className: 'features' });
    for (const f of daemon.supportFeatures) chips.append(el('span', { className: 'chip', textContent: f }));
    devicePop.append(chips);
  }

  // 设备参数：param get
  const paramsBox = el('div', { className: 'params-box' });
  const paramsBtn = el('button', { textContent: '读取设备参数', type: 'button' });
  paramsBox.append(el('div', { className: 'params-head' }, [
    el('h4', { textContent: '设备参数' }),
    paramsBtn,
  ]));
  const paramsOut = el('div', { className: 'params-out' });
  paramsBox.append(paramsOut);
  devicePop.append(paramsBox);

  paramsBtn.onclick = async () => {
    paramsBtn.disabled = true;
    paramsBtn.textContent = '读取中…';
    paramsOut.textContent = '';
    const table = el('table', { className: 'params-table' });
    const tbody = el('tbody');
    table.append(tbody);
    paramsOut.append(table);
    try {
      for (const [label, command] of PARAM_COMMANDS) {
        let value = '—';
        try {
          const result = await client.exec(command, { timeout: 10_000 });
          const text = cleanTerminalText(result.stdout).trim();
          if (text) value = text;
        } catch { /* 单个参数失败保留占位 */ }
        tbody.append(el('tr', {}, [el('td', { textContent: label }), el('td', { textContent: value })]));
      }
    } finally {
      paramsBtn.disabled = false;
      paramsBtn.textContent = '重新读取';
    }
  };
}

// ============================================================
// 文件传输（任意远端路径的上传 / 下载，带进度条）
// ============================================================
function initTransfer(): void {
  const upForm = $<HTMLFormElement>('trUpForm');
  const upFileInput = $<HTMLInputElement>('trFile');
  const upName = $('trFileName');
  const upPath = $<HTMLInputElement>('trUpPath');
  const downForm = $<HTMLFormElement>('trDownForm');
  const downPath = $<HTMLInputElement>('trDownPath');
  const upBtn = $<HTMLButtonElement>('trUpBtn');
  const downBtn = $<HTMLButtonElement>('trDownBtn');
  const bar = $('trBar');
  const status = $('trStatus');

  let file: File | null = null;
  let busy: 'up' | 'down' | null = null;

  const setProgress = (p: HdcProgress | null) => {
    bar.style.width = p ? `${percentOf(p.ratio)}%` : '0%';
  };
  const syncEnabled = () => {
    const on = isConnected() && busy === null;
    upBtn.disabled = !on || !file;
    downBtn.disabled = !on;
    upFileInput.disabled = busy !== null;
    upPath.disabled = busy !== null;
    downPath.disabled = busy !== null;
  };

  upFileInput.addEventListener('change', () => {
    file = upFileInput.files?.[0] ?? null;
    upName.textContent = file ? `${file.name} · ${formatBytes(file.size)}` : '未选择文件';
    if (file && upPath.value.trimEnd().endsWith('/')) {
      upPath.value = joinRemotePath(upPath.value, file.name);
    }
    syncEnabled();
  });

  upForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!file) { status.textContent = '请先选择一个本地文件'; return; }
    busy = 'up';
    syncEnabled();
    setProgress(null);
    status.textContent = '正在建立上传通道…';
    try {
      const result = await client.sendFile(file, upPath.value.trim() || '/data/local/tmp/out.bin', {
        onProgress: (p) => { setProgress(p); status.textContent = `上传中 ${percentOf(p.ratio)}%`; },
      });
      setProgress({ transferred: result.size, total: result.size, ratio: 1 });
      status.textContent = `上传完成 · ${formatBytes(result.size)} → ${result.remotePath}`;
      log('已上传 ' + result.remotePath);
    } catch (e) {
      status.textContent = `上传失败 · ${formatError(e)}`;
      log('上传失败：' + formatError(e), 'err');
    } finally {
      busy = null;
      syncEnabled();
    }
  });

  downForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const remote = downPath.value.trim();
    if (!remote) { status.textContent = '请输入远端文件路径'; return; }
    busy = 'down';
    syncEnabled();
    setProgress(null);
    status.textContent = '正在建立下载通道…';
    try {
      const result = await client.receiveFile(remote, {
        timeout: 300_000,
        onProgress: (p) => { setProgress(p); status.textContent = `下载中 ${percentOf(p.ratio)}%`; },
      });
      if (result.blob) {
        const url = URL.createObjectURL(result.blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = result.name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
      setProgress({ transferred: result.size, total: result.size, ratio: 1 });
      status.textContent = `下载完成 · ${result.name} · ${formatBytes(result.size)}`;
      log('已下载 ' + remote);
    } catch (e) {
      status.textContent = `下载失败 · ${formatError(e)}`;
      log('下载失败：' + formatError(e), 'err');
    } finally {
      busy = null;
      syncEnabled();
    }
  });

  onConnectionChange(syncEnabled);
  syncEnabled();
}

// ============================================================
// 屏幕截图
// ============================================================
function initScreenshot(): void {
  const btn = $<HTMLButtonElement>('shotBtn');
  const dlBtn = $<HTMLButtonElement>('shotDl');
  const bar = $('shotBar');
  const status = $('shotStatus');
  const img = $<HTMLImageElement>('shotImg');
  const placeholder = $('shotPlaceholder');
  let shotUrl: string | null = null;

  const syncEnabled = () => { btn.disabled = !isConnected(); };
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = '截图中…';
    bar.style.width = '0%';
    status.textContent = '正在执行截屏命令…';
    try {
      const result = await client.captureScreenshot({
        onProgress: (p: HdcProgress) => {
          bar.style.width = `${percentOf(p.ratio)}%`;
          status.textContent = '正在拉取截图…';
        },
      });
      if (result.blob) {
        if (shotUrl) URL.revokeObjectURL(shotUrl);
        shotUrl = URL.createObjectURL(result.blob);
        img.src = shotUrl;
        img.hidden = false;
        placeholder.hidden = true;
        dlBtn.disabled = false;
        dlBtn.dataset.name = result.name;
      }
      status.textContent = `截图完成 · ${result.name} · ${formatBytes(result.size)}`;
      log('已截图 ' + result.name);
    } catch (e) {
      status.textContent = `截图失败 · ${formatError(e)}`;
      log('截图失败：' + formatError(e), 'err');
    } finally {
      btn.textContent = '截取屏幕';
      syncEnabled();
    }
  });
  dlBtn.addEventListener('click', () => {
    if (!shotUrl) return;
    const a = document.createElement('a');
    a.href = shotUrl;
    a.download = dlBtn.dataset.name || 'screenshot.jpeg';
    a.click();
  });
  onConnectionChange(syncEnabled);
  syncEnabled();
}

// ============================================================
// 应用管理：HAP 安装 + 已安装应用列表 / 详情 / 卸载
// ============================================================
interface AppDetail {
  version: string;
  versionCode: string;
  minCompatible: string;
  raw: string;
}

function parseBundleNames(output: string): string[] {
  const names = new Set<string>();
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim();
    if (!line || line === 'ID:' || line.endsWith(':')) continue;
    if (/^[A-Za-z][\w-]*(\.[\w-]+)+$/u.test(line)) names.add(line);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}
function pick(text: string, pattern: RegExp): string {
  return text.match(pattern)?.[1] ?? '—';
}

function initApps(): void {
  // ---- 安装 HAP ----
  const hapInput = $<HTMLInputElement>('hapFile');
  const hapName = $('hapName');
  const hapDir = $<HTMLInputElement>('hapDir');
  const hapCleanup = $<HTMLInputElement>('hapCleanup');
  const hapBtn = $<HTMLButtonElement>('hapBtn');
  const hapBar = $('hapBar');
  const hapLog = $('hapLog');
  const hapForm = $<HTMLFormElement>('hapForm');

  let hapFile: File | null = null;
  let hapBusy = false;

  const hapLogLine = (kind: 'info' | 'ok' | 'err', text: string) => {
    hapLog.append(el('div', { className: `hap-${kind}`, textContent: text }));
    hapLog.scrollTop = hapLog.scrollHeight;
  };
  const syncHap = () => {
    const on = isConnected() && !hapBusy;
    hapInput.disabled = !on;
    hapDir.disabled = !on;
    hapCleanup.disabled = !on;
    hapBtn.disabled = !on || !hapFile;
  };
  hapInput.addEventListener('change', () => {
    const picked = hapInput.files?.[0] ?? null;
    if (picked && !picked.name.toLowerCase().endsWith('.hap')) {
      hapLogLine('err', `${picked.name} 不是 .hap 包`);
      hapFile = null;
      hapInput.value = '';
    } else {
      hapFile = picked;
    }
    hapName.textContent = hapFile ? `${hapFile.name} · ${formatBytes(hapFile.size)}` : '选择 .hap 安装包';
    syncHap();
  });
  hapForm.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!hapFile) { hapLogLine('err', '请先选择 .hap 安装包'); return; }
    const remotePath = joinRemotePath(hapDir.value || '/data/local/tmp/', hapFile.name);
    hapLog.textContent = '';
    hapBar.style.width = '0%';
    hapBusy = true;
    syncHap();
    try {
      hapLogLine('info', `① 上传 ${hapFile.name}（${formatBytes(hapFile.size)}）→ ${remotePath}`);
      hapBtn.textContent = '上传中…';
      await client.sendFile(hapFile, remotePath, {
        timeout: 300_000,
        onProgress: (p: HdcProgress) => {
          hapBar.style.width = `${percentOf(p.ratio)}%`;
          hapBtn.textContent = `上传中 ${percentOf(p.ratio)}%`;
        },
      });
      hapLogLine('ok', '上传完成');

      hapBtn.textContent = '安装中…';
      hapLogLine('info', `② 执行 bm install -p "${remotePath}"`);
      const result = await client.exec(`bm install -p ${shellQuote(remotePath)}`, { timeout: 120_000 });
      const output = cleanTerminalText(result.stdout).trim();
      if (output) hapLogLine('info', output);
      if (/success/iu.test(output)) hapLogLine('ok', '安装成功 ✔');
      else hapLogLine('err', '未在安装输出中确认成功，请检查上方日志');

      if (hapCleanup.checked) {
        hapBtn.textContent = '清理中…';
        await client.exec(`rm -f ${shellQuote(remotePath)}`).catch(() => {});
        hapLogLine('info', '③ 已删除远端安装包');
      }
      log('HAP 安装结束：' + remotePath);
    } catch (e) {
      hapLogLine('err', `安装失败 · ${formatError(e)}`);
      log('安装失败：' + formatError(e), 'err');
    } finally {
      hapBusy = false;
      hapBtn.textContent = '安装';
      syncHap();
    }
  });

  // ---- 已安装应用 ----
  const filterInput = $<HTMLInputElement>('appFilter');
  const refreshBtn = $<HTMLButtonElement>('appRefresh');
  const keepData = $<HTMLInputElement>('appKeep');
  const appCount = $('appCount');
  const appErr = $('appErr');
  const appNotice = $('appNotice');
  const appList = $('appList');

  let apps: string[] | null = null;
  let loading = false;
  const details: Record<string, AppDetail | 'loading' | undefined> = {};
  let expanded: string | null = null;
  let pending: string | null = null;

  const renderApps = () => {
    appList.textContent = '';
    const keyword = filterInput.value.trim().toLowerCase();
    const list = apps
      ? (keyword ? apps.filter((n) => n.toLowerCase().includes(keyword)) : apps)
      : null;
    if (loading && !apps) {
      appList.append(el('p', { className: 'muted', textContent: '正在读取应用列表…' }));
      return;
    }
    if (!list) { appList.append(el('p', { className: 'muted', textContent: '—' })); return; }
    if (list.length === 0) {
      appList.append(el('p', { className: 'muted', textContent: keyword ? '没有匹配的应用' : '设备上没有可列举的应用' }));
      return;
    }
    for (const name of list) {
      const isOpen = expanded === name;
      const row = el('div', { className: 'app-row' });
      const head = el('div', { className: 'app-head' });
      const nameBtn = el('button', { className: 'app-name-btn', type: 'button', title: '查看应用详情' }, [
        el('span', { className: 'caret', textContent: isOpen ? '▾' : '▸' }),
        el('span', { className: 'app-name', textContent: name }),
      ]);
      nameBtn.onclick = () => void toggleDetail(name);
      const actions = el('div', { className: 'app-actions' });
      const detailBtn = el('button', { className: 'mini-btn', type: 'button', textContent: isOpen ? '收起' : '详情' });
      detailBtn.onclick = () => void toggleDetail(name);
      const unBtn = el('button', { className: 'mini-btn mini-danger', type: 'button', textContent: pending === name ? '卸载中…' : '卸载' });
      unBtn.disabled = pending !== null;
      unBtn.onclick = () => void uninstall(name);
      actions.append(detailBtn, unBtn);
      head.append(nameBtn, actions);
      row.append(head);
      if (isOpen) {
        const box = el('div', { className: 'app-detail' });
        const detail = details[name];
        if (!detail || detail === 'loading') {
          box.append(el('p', { className: 'muted', textContent: '读取详情…' }));
        } else {
          box.append(el('div', { className: 'detail-grid' }, [
            el('span', {}, ['版本 ', el('strong', { textContent: detail.version })]),
            el('span', {}, ['versionCode ', el('strong', { textContent: detail.versionCode })]),
            el('span', {}, ['minCompatible ', el('strong', { textContent: detail.minCompatible })]),
          ]));
          const det = el('details', { className: 'raw' });
          det.append(el('summary', { textContent: '查看 bm dump 原始输出' }), el('pre', { textContent: detail.raw }));
          box.append(det);
        }
        row.append(box);
      }
      appList.append(row);
    }
  };

  async function refreshApps(): Promise<void> {
    loading = true;
    appErr.hidden = true;
    renderApps();
    try {
      const result = await client.exec('bm dump -a', { timeout: 30_000 });
      const names = parseBundleNames(cleanTerminalText(result.stdout));
      if (names.length === 0) {
        const fail = result.messages.find((m) => m.level === MESSAGE_LEVEL.FAIL);
        if (fail) throw new Error(fail.text.trim() || '读取应用列表失败');
      }
      apps = names;
      appCount.textContent = `${names.length} 个`;
    } catch (e) {
      apps = null;
      appErr.textContent = formatError(e);
      appErr.hidden = false;
    } finally {
      loading = false;
      renderApps();
      syncApps();
    }
  }

  async function toggleDetail(name: string): Promise<void> {
    if (expanded === name) { expanded = null; renderApps(); return; }
    expanded = name;
    if (!details[name]) {
      details[name] = 'loading';
      renderApps();
      try {
        const result = await client.exec(`bm dump -n ${shellQuote(name)}`, { timeout: 30_000 });
        const text = cleanTerminalText(result.stdout);
        details[name] = {
          version: pick(text, /"versionName"\s*:\s*"([^"]+)"/u),
          versionCode: pick(text, /"versionCode"\s*:\s*"?(\d+)"?/u),
          minCompatible: pick(text, /"minCompatibleVersionCode"\s*:\s*"?(\d+)"?/u),
          raw: text.trim(),
        };
      } catch (e) {
        delete details[name];
        appErr.textContent = formatError(e);
        appErr.hidden = false;
      }
      renderApps();
    } else {
      renderApps();
    }
  }

  async function uninstall(name: string): Promise<void> {
    if (!confirm(`确定卸载 ${name}？${keepData.checked ? '（保留数据与缓存）' : ''}`)) return;
    pending = name;
    appErr.hidden = true;
    appNotice.hidden = true;
    renderApps();
    try {
      const keep = keepData.checked ? '-k ' : '';
      const result = await client.exec(`bm uninstall ${keep}-n ${shellQuote(name)}`, { timeout: 60_000 });
      const out = cleanTerminalText(result.stdout).trim();
      if (/error|fail/iu.test(out)) throw new Error(out || '卸载失败');
      appNotice.textContent = `已卸载 ${name}`;
      appNotice.hidden = false;
      if (expanded === name) expanded = null;
      log('已卸载 ' + name);
      await refreshApps();
    } catch (e) {
      appErr.textContent = `${name} 卸载失败 · ${formatError(e)}`;
      appErr.hidden = false;
    } finally {
      pending = null;
      renderApps();
    }
  }

  const syncApps = () => {
    const on = isConnected();
    filterInput.disabled = !on || !apps;
    refreshBtn.disabled = !on || loading;
  };
  filterInput.addEventListener('input', () => renderApps());
  refreshBtn.addEventListener('click', () => void refreshApps());
  onConnectionChange((connected) => {
    syncHap();
    if (connected) { void refreshApps(); } else {
      apps = null;
      appCount.textContent = '—';
      expanded = null;
      appErr.hidden = true;
      appNotice.hidden = true;
      renderApps();
    }
    syncApps();
  });
  syncHap();
  renderApps();
  syncApps();
}

// ============================================================
// WebView 调试：发现 socket → forward 虚拟流 → 内嵌 Chrome DevTools
// ============================================================
interface MappedDevtools {
  socket: DevtoolsSocket;
  forward: HdcForward;
  targets: DevtoolsTarget[];
  version: DevtoolsVersion | null;
}

async function readJson(forward: HdcForward, path: string): Promise<string> {
  const response = await requestForwardHttp(forward, path);
  if (response.status < 200 || response.status >= 300) {
    throw new Error(`${path} 返回 HTTP ${response.status} ${response.statusText}`.trim());
  }
  return decodeHttpBody(response);
}

async function readTargets(forward: HdcForward): Promise<DevtoolsTarget[]> {
  try {
    return parseDevtoolsTargets(await readJson(forward, '/json/list'));
  } catch (error) {
    const fallback = parseDevtoolsTargets(await readJson(forward, '/json'));
    if (fallback.length === 0) throw error;
    return fallback;
  }
}

function targetTitle(target: DevtoolsTarget): string {
  const title = target.title.trim();
  return title && title !== 'Untitled' ? title : target.url || target.id;
}

function initDevtools(): void {
  const scanBtn = $<HTMLButtonElement>('dtScan');
  const errEl = $('dtErr');
  const socketList = $('dtSockets');
  const viewer = $('dtViewer');
  const targetTabs = $('dtTargets');
  const bridgeEl = $('dtBridge');
  const fullBtn = $<HTMLButtonElement>('dtFull');
  const frameHost = $('dtFrameHost');

  let sockets: DevtoolsSocket[] | null = null;
  let scanning = false;
  let mapping: string | null = null;
  let mapped: MappedDevtools | null = null;
  let activeTargetId: string | null = null;
  let bridgeStatus: DevtoolsBridgeStatus | null = null;
  let fullscreen = false;
  let operation = 0;
  let bridge: DevtoolsMessageBridge | null = null;
  let frameDispose: (() => void) | null = null;

  const setError = (msg: string | null) => {
    errEl.hidden = !msg;
    errEl.textContent = msg ?? '';
  };
  const isFileProtocol = location.protocol === 'file:';

  const renderViewer = () => {
    viewer.hidden = !mapped;
    viewer.classList.toggle('fullscreen', fullscreen);
    if (!mapped) return;
    // target tabs
    targetTabs.textContent = '';
    for (const t of mapped.targets) {
      const b = el('button', {
        className: `target-tab${t.id === activeTargetId ? ' active' : ''}`,
        type: 'button',
        title: t.url || t.title,
      }, [
        el('span', { textContent: targetTitle(t) }),
        el('small', { textContent: t.type }),
      ]);
      b.onclick = () => { activeTargetId = t.id; bridgeStatus = null; mountFrame(); };
      targetTabs.append(b);
    }
    bridgeEl.dataset.state = bridgeStatus?.state ?? 'loading';
    bridgeEl.textContent = bridgeStatus?.message ?? '准备 DevTools frontend…';
    fullBtn.textContent = fullscreen ? '⤡ 退出全屏' : '⤢ 全屏';
  };

  const disposeFrame = () => {
    bridge?.dispose();
    bridge = null;
    frameDispose?.();
    frameDispose = null;
    frameHost.textContent = '';
  };

  const mountFrame = () => {
    renderViewer();
    if (!mapped) return;
    const target = mapped.targets.find((t) => t.id === activeTargetId) ?? mapped.targets[0];
    if (!target) return;
    activeTargetId = target.id;
    let frontendUrl: string;
    try {
      frontendUrl = resolveDevtoolsFrontendUrl(target, mapped.version);
    } catch (e) {
      setError(formatError(e));
      return;
    }
    disposeFrame();
    const frame = new URL('devtools-frame.html', window.location.href);
    frame.searchParams.set('ws', `webhdc.invalid${devtoolsWebSocketPath(target.webSocketDebuggerUrl)}`);
    for (const [name, value] of new URL(frontendUrl).searchParams) {
      if (name !== 'ws' && name !== 'wss' && name !== 'remoteBase') frame.searchParams.append(name, value);
    }
    const iframe = document.createElement('iframe');
    iframe.className = 'devtools-frame';
    iframe.title = `DevTools · ${target.title}`;
    iframe.setAttribute('sandbox', 'allow-same-origin allow-scripts allow-forms allow-popups allow-downloads allow-modals');
    iframe.setAttribute('allow', 'clipboard-read; clipboard-write');
    iframe.referrerPolicy = 'no-referrer';
    const forward = mapped.forward;
    const onLoad = () => {
      bridge?.dispose();
      const cw = iframe.contentWindow;
      if (!cw) { bridgeStatus = { state: 'error', message: '无法访问 DevTools iframe' }; renderViewer(); return; }
      const channel = new MessageChannel();
      bridge = new DevtoolsMessageBridge({
        forward,
        port: channel.port1,
        targetWebSocketUrl: target.webSocketDebuggerUrl,
        websocketOrigin: new URL(frontendUrl).origin,
        onStatus: (s) => { bridgeStatus = s; renderViewer(); },
      });
      cw.postMessage({ type: 'webhdc-devtools-init', frontendUrl }, window.location.origin, [channel.port2]);
    };
    iframe.addEventListener('load', onLoad);
    iframe.src = frame.toString();
    frameHost.append(iframe);
  };

  const closeMapped = async () => {
    const cur = mapped;
    mapped = null;
    activeTargetId = null;
    bridgeStatus = null;
    fullscreen = false;
    disposeFrame();
    renderViewer();
    if (cur) await cur.forward.close().catch(() => {});
  };

  const renderSockets = () => {
    socketList.textContent = '';
    if (scanning && !sockets) {
      socketList.append(el('p', { className: 'muted', textContent: '正在读取 /proc/net/unix…' }));
      return;
    }
    if (!sockets) { socketList.append(el('p', { className: 'muted', textContent: '—' })); return; }
    if (sockets.length === 0) {
      socketList.append(el('div', { className: 'dt-empty' }, [
        el('strong', { textContent: '没有发现 WebView 调试 socket' }),
        el('span', { textContent: '请确认应用中的 WebView 已开启调试（setWebContentsDebuggingEnabled(true)）并保持页面运行。' }),
      ]));
      return;
    }
    for (const s of sockets) {
      const isMapped = mapped?.socket.name === s.name;
      const isMapping = mapping === s.name;
      const row = el('div', { className: `dt-socket${isMapped ? ' selected' : ''}` });
      row.append(el('div', { className: 'dt-socket-meta' }, [
        el('span', { className: 'dt-dot' }),
        el('div', {}, [
          el('strong', { textContent: s.pid ? `WebView · PID ${s.pid}` : 'WebView DevTools' }),
          el('code', { textContent: s.name, title: s.raw }),
        ]),
      ]));
      const b = el('button', {
        type: 'button',
        className: isMapped ? '' : 'primary',
        textContent: isMapping ? '映射中…' : isMapped ? '停止映射' : '打开 DevTools',
      });
      b.disabled = mapping !== null && !isMapping;
      b.onclick = () => { if (isMapped) stopMapping(); else void mapSocket(s); };
      row.append(b);
      socketList.append(row);
    }
  };

  const scan = async () => {
    if (!isConnected()) return;
    if (isFileProtocol) {
      setError('WebView 调试需通过 http(s) 打开（GitHub Pages 或 npm run dev）；file:// 无法嵌入 DevTools iframe');
      return;
    }
    scanning = true;
    setError(null);
    scanBtn.disabled = true;
    scanBtn.textContent = '扫描中…';
    renderSockets();
    try {
      const result = await client.exec(DEVTOOLS_SOCKET_COMMAND, { timeout: 15_000 });
      sockets = parseDevtoolsSockets(cleanTerminalText(result.stdout));
    } catch (e) {
      sockets = null;
      setError(`扫描 WebView 调试端口失败 · ${formatError(e)}`);
    } finally {
      scanning = false;
      scanBtn.disabled = !isConnected();
      scanBtn.textContent = '重新扫描';
      renderSockets();
    }
  };

  const stopMapping = () => {
    operation += 1;
    mapping = null;
    void closeMapped();
    renderSockets();
  };

  const mapSocket = async (socket: DevtoolsSocket) => {
    const op = ++operation;
    mapping = socket.name;
    setError(null);
    bridgeStatus = null;
    renderSockets();
    await closeMapped();
    let forward: HdcForward | null = null;
    try {
      forward = await client.forward(`localabstract:${socket.name}`, {
        timeout: 15_000,
        highWaterMark: 32 * 1024 * 1024,
      });
      const targets = await readTargets(forward);
      if (targets.length === 0) throw new Error('该 WebView 当前没有可调试页面');
      const version = await readJson(forward, '/json/version').then(parseDevtoolsVersion).catch(() => null);
      if (operation !== op) { await forward.close().catch(() => {}); return; }
      mapped = { socket, forward, targets, version };
      activeTargetId = targets[0]?.id ?? null;
      mapping = null;
      log(`已映射 ${socket.name}：${targets.length} 个可调试页面`);
      mountFrame();
    } catch (e) {
      await forward?.close().catch(() => {});
      if (operation === op) {
        setError(`映射 ${socket.name} 失败 · ${formatError(e)}`);
        mapping = null;
      }
    } finally {
      if (operation === op) { mapping = null; renderSockets(); }
    }
  };

  scanBtn.addEventListener('click', () => void scan());
  fullBtn.addEventListener('click', () => { fullscreen = !fullscreen; renderViewer(); });
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && fullscreen) { fullscreen = false; renderViewer(); }
  });

  onConnectionChange((connected) => {
    scanBtn.disabled = !connected || scanning;
    if (connected) {
      void scan();
    } else {
      operation += 1;
      sockets = null;
      setError(null);
      mapping = null;
      void closeMapped();
      renderSockets();
    }
  });

  renderViewer();
  renderSockets();
  scanBtn.disabled = !isConnected();
}

export function initPanels(): void {
  initTransfer();
  initScreenshot();
  initApps();
  initDevtools();
  devicePop.hidden = true;
}
