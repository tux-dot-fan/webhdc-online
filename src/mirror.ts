// 实时投屏（方案 B）：设备侧 HAP 用 AVScreenCapture → H.264 编码，
// 经 unix abstract socket `webhdc_cast` 输出；浏览器通过 hdc forward 拿流，
// 用 WebCodecs VideoDecoder 解码到 canvas；触控用 `uitest uiInput` 注入。
import type { HdcForward, HdcForwardStream } from '@webhdc/core';
import { client, isConnected, log, onConnectionChange } from './ctx';
import { $, formatError } from './util';

const CAST_BUNDLE = 'com.webhdc.cast';
const CAST_ABILITY = 'EntryAbility';
const CAST_ENDPOINT = 'localabstract:webhdc_cast';
const HAP_URL = './webhdc-cast.hap';
const HAP_REMOTE = '/data/local/tmp/webhdc-cast.hap';

const FLAG_CODEC_DATA = 0x01;
const FLAG_KEY_FRAME = 0x02;

interface StreamHeader {
  version: number;
  codec: number;
  width: number;
  height: number;
  rotation: number;
}

interface FramePacket {
  flags: number;
  ptsUs: number;
  payload: Uint8Array;
}

type H264VideoDecoderConfig = VideoDecoderConfig & { avc: { format: 'annexb' } };

type MirrorState = 'idle' | 'starting' | 'waiting' | 'streaming' | 'error';

// ---------------- 协议解析 ----------------
class CastParser {
  private buf = new Uint8Array(0);
  private headerDone = false;
  onHeader: ((h: StreamHeader) => void) | null = null;
  onPacket: ((p: FramePacket) => void) | null = null;

  reset(): void {
    this.buf = new Uint8Array(0);
    this.headerDone = false;
  }

  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    let off = 0;
    if (!this.headerDone) {
      if (this.buf.length < 20) return;
      const b = this.buf;
      const magic = String.fromCharCode(b[0], b[1], b[2], b[3]);
      if (magic !== 'WHDC') throw new Error(`投屏流协议不匹配（magic=${magic}）`);
      const dv = new DataView(b.buffer, b.byteOffset, 20);
      this.headerDone = true;
      off = 20;
      const header: StreamHeader = {
        version: b[4], codec: b[5], width: dv.getUint32(8), height: dv.getUint32(12), rotation: dv.getUint32(16),
      };
      this.onHeader?.(header);
    }
    while (true) {
      const remaining = this.buf.length - off;
      if (remaining < 4) break;
      const lenDv = new DataView(this.buf.buffer, this.buf.byteOffset + off, 4);
      const len = lenDv.getUint32(0);
      if (len < 9 || len > 32 * 1024 * 1024) {
        const head = Array.from(this.buf.subarray(off, off + 16)).map((v) => v.toString(16).padStart(2, '0')).join(' ');
        throw new Error(`非法帧长度 ${len}（offset=${off}，buf=${this.buf.length}，bytes=${head}）`);
      }
      if (remaining < 4 + len) break;
      const body = this.buf.subarray(off + 4, off + 4 + len);
      const flags = body[0];
      const ptsDv = new DataView(body.buffer, body.byteOffset + 1, 8);
      const ptsUs = Number(ptsDv.getBigUint64(0));
      const payload = body.slice(9);
      off += 4 + len;
      this.onPacket?.({ flags, ptsUs, payload });
    }
    if (off > 0) this.buf = this.buf.slice(off);
  }
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}

/** 在 Annex-B 码流里找 SPS（NAL type 7），返回包含 NAL header 的 SPS 字节 */
function findSps(es: Uint8Array): Uint8Array | null {
  let i = 0;
  while (i + 3 < es.length) {
    let scLen = 0;
    if (es[i] === 0 && es[i + 1] === 0 && es[i + 2] === 1) scLen = 3;
    else if (i + 4 < es.length && es[i] === 0 && es[i + 1] === 0 && es[i + 2] === 0 && es[i + 3] === 1) scLen = 4;
    if (scLen === 0) { i += 1; continue; }
    const nalStart = i + scLen;
    if (nalStart >= es.length) break;
    const type = es[nalStart] & 0x1f;
    let next = nalStart + 1;
    while (next + 2 < es.length && !(es[next] === 0 && es[next + 1] === 0 && (es[next + 2] === 1 || (next + 3 < es.length && es[next + 2] === 0 && es[next + 3] === 1)))) {
      next += 1;
    }
    const nalEnd = next + 2 < es.length ? next : es.length;
    if (type === 7 && nalEnd - nalStart >= 4) return es.subarray(nalStart, nalEnd);
    i = nalEnd;
  }
  return null;
}

function codecFromSps(sps: Uint8Array): string {
  const hex = (n: number): string => (n & 0xff).toString(16).padStart(2, '0');
  return `avc1.${hex(sps[1] ?? 0x42)}${hex(sps[2] ?? 0x00)}${hex(sps[3] ?? 0x1f)}`;
}

// ---------------- 面板实现 ----------------
function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

let ui: {
  root: HTMLElement;
  statusWrap: HTMLElement;
  statusText: HTMLElement;
  stats: HTMLElement;
  startBtn: HTMLButtonElement;
  stopBtn: HTMLButtonElement;
  backBtn: HTMLButtonElement;
  homeBtn: HTMLButtonElement;
  stage: HTMLElement;
  canvas: HTMLCanvasElement;
  overlay: HTMLElement;
} | null = null;

let state: MirrorState = 'idle';
let forward: HdcForward | null = null;
let stream: HdcForwardStream | null = null;
const parser = new CastParser();
let decoder: VideoDecoder | null = null;
let pendingPrefix: Uint8Array | null = null;
let deviceW = 0;
let deviceH = 0;
let framesDrawn = 0;
let bytesWindow = 0;
let fpsValue = 0;
let bitrateMbps = 0;
let inputChain: Promise<void> = Promise.resolve();
let startToken = 0;
let statTimer: number | undefined;

function setStatus(text: string, cls = ''): void {
  if (!ui) return;
  ui.statusText.textContent = text;
  ui.statusWrap.className = `mr-status ${cls}`.trim();
}

function setOverlay(text: string | null): void {
  if (!ui) return;
  if (text === null) {
    ui.overlay.hidden = true;
    return;
  }
  ui.overlay.hidden = false;
  ui.overlay.textContent = text;
}

function updateButtons(): void {
  if (!ui) return;
  const connected = isConnected();
  const busy = state === 'starting' || state === 'waiting' || state === 'streaming';
  ui.startBtn.disabled = !connected || busy;
  ui.stopBtn.disabled = !busy;
  const inputReady = state === 'streaming';
  ui.backBtn.disabled = !inputReady;
  ui.homeBtn.disabled = !inputReady;
  if (!connected) setStatus('未连接设备', 'off');
}

function updateStatsText(): void {
  if (!ui) return;
  if (state === 'streaming') {
    ui.stats.textContent = `${fpsValue} fps · ${deviceW}×${deviceH} · ${bitrateMbps.toFixed(2)} Mbps · ${framesDrawn} 帧`;
  } else {
    ui.stats.textContent = '';
  }
}

function fitCanvas(): void {
  if (!ui || !deviceW || !deviceH) return;
  const availW = ui.stage.clientWidth - 28;
  const availH = ui.stage.clientHeight - 28;
  if (availW <= 0 || availH <= 0) return;
  const scale = Math.min(availW / deviceW, availH / deviceH);
  ui.canvas.style.width = `${Math.max(120, Math.round(deviceW * scale))}px`;
  ui.canvas.style.height = `${Math.max(120, Math.round(deviceH * scale))}px`;
}

function resetDecoder(): void {
  pendingPrefix = null;
  if (decoder) {
    try { decoder.close(); } catch { /* ignore */ }
    decoder = null;
  }
}

function ensureDecoder(sps: Uint8Array): boolean {
  if (decoder) return true;
  if (typeof VideoDecoder === 'undefined') {
    setStatus('浏览器不支持 WebCodecs（需要 Chrome / Edge 94+）', 'err');
    setOverlay('当前浏览器不支持 WebCodecs VideoDecoder，无法解码 H.264 投屏流');
    return false;
  }
  const codec = codecFromSps(sps);
  const cfg: H264VideoDecoderConfig = {
    codec,
    codedWidth: deviceW || undefined,
    codedHeight: deviceH || undefined,
    optimizeForLatency: true,
    avc: { format: 'annexb' },
  };
  const d = new VideoDecoder({
    output: (frame) => {
      try {
        if (ui) {
          if (ui.canvas.width !== frame.displayWidth || ui.canvas.height !== frame.displayHeight) {
            ui.canvas.width = frame.displayWidth;
            ui.canvas.height = frame.displayHeight;
          }
          const ctx = ui.canvas.getContext('2d');
          if (ctx) ctx.drawImage(frame, 0, 0, ui.canvas.width, ui.canvas.height);
          framesDrawn += 1;
        }
      } finally {
        frame.close();
      }
    },
    error: (e) => {
      log('投屏解码错误：' + e.message, 'err');
      resetDecoder();
    },
  });
  try {
    d.configure(cfg);
  } catch (e) {
    log('VideoDecoder.configure 失败：' + formatError(e), 'err');
    try { d.close(); } catch { /* ignore */ }
    return false;
  }
  decoder = d;
  log(`投屏解码器就绪：codec=${codec} ${deviceW}×${deviceH}`);
  return true;
}

function handlePacket(p: FramePacket): void {
  bytesWindow += p.payload.length;
  const isConfig = (p.flags & FLAG_CODEC_DATA) !== 0;
  const isKey = (p.flags & FLAG_KEY_FRAME) !== 0;
  if (isConfig) {
    pendingPrefix = pendingPrefix ? concatBytes(pendingPrefix, p.payload) : p.payload;
    const sps = findSps(p.payload);
    if (sps) ensureDecoder(sps);
    return;
  }
  if (!decoder) {
    const sps = findSps(p.payload);
    if (sps) ensureDecoder(sps);
    if (!decoder) return; // 等关键帧 + SPS 到来
  }
  let data = p.payload;
  if (isKey && pendingPrefix) {
    data = concatBytes(pendingPrefix, data);
    pendingPrefix = null;
  }
  if (decoder && decoder.decodeQueueSize > 40 && !isKey) {
    return; // 解码跟不上，丢掉非关键帧
  }
  try {
    const chunk = new EncodedVideoChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: p.ptsUs > 0 ? p.ptsUs : Math.round(performance.now() * 1000),
      data,
    });
    decoder?.decode(chunk);
  } catch (e) {
    log('投屏 decode 失败：' + formatError(e), 'err');
    resetDecoder();
  }
}

function closePipeline(): void {
  resetDecoder();
  parser.reset();
  try { void stream?.close().catch(() => {}); } catch { /* ignore */ }
  try { void forward?.close().catch(() => {}); } catch { /* ignore */ }
  stream = null;
  forward = null;
  if (ui) {
    const ctx = ui.canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, ui.canvas.width, ui.canvas.height);
    ui.canvas.style.width = '';
    ui.canvas.style.height = '';
  }
}

async function stopMirror(reason?: string): Promise<void> {
  startToken += 1;
  const wasRunning = state === 'starting' || state === 'waiting' || state === 'streaming';
  state = 'idle';
  closePipeline();
  deviceW = 0;
  deviceH = 0;
  framesDrawn = 0;
  fpsValue = 0;
  bitrateMbps = 0;
  if (wasRunning && isConnected()) {
    // 结束设备侧录屏会话（下次开始会重新拉起并再弹一次授权）
    void client.exec(`aa force-stop ${CAST_BUNDLE}`, { timeout: 5000 }).catch(() => {});
  }
  setOverlay(reason ?? '点击「开始投屏」开始镜像设备屏幕（手机会弹出录屏授权，点允许）');
  setStatus(reason ?? '未开始', reason ? 'err' : 'off');
  updateStatsText();
  updateButtons();
}

async function ensureCastAppInstalled(token: number): Promise<void> {
  let installed = false;
  try {
    const res = await client.exec(`bm dump -n ${CAST_BUNDLE}`, { timeout: 8000 });
    installed = String(res.stdout ?? '').includes('versionName');
  } catch { /* ignore */ }
  if (installed) return;
  if (token !== startToken) throw new Error('已取消');
  setStatus('安装投屏组件…', 'wait');
  setOverlay('正在安装投屏组件（webhdc-cast.hap）…');
  const resp = await fetch(HAP_URL, { cache: 'no-store' });
  if (!resp.ok) throw new Error(`下载投屏组件失败：HTTP ${resp.status}`);
  const blob = await resp.blob();
  await client.sendFile(blob, HAP_REMOTE, {
    name: 'webhdc-cast.hap',
    onProgress: (p) => {
      setStatus(`安装投屏组件 ${Math.round(p.ratio * 100)}%`, 'wait');
    },
  });
  const install = await client.exec(`bm install -p '${HAP_REMOTE}'`, { timeout: 120_000 });
  const out = String(install.stdout ?? '');
  if (!/success/iu.test(out)) {
    throw new Error('安装投屏组件失败：' + (out.trim() || '无输出'));
  }
  try { await client.exec(`rm -f '${HAP_REMOTE}'`, { timeout: 5000 }); } catch { /* ignore */ }
}

async function waitForward(token: number, timeoutMs = 12_000): Promise<HdcForward> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown = null;
  while (Date.now() < deadline) {
    if (token !== startToken) throw new Error('已取消');
    try {
      return await client.forward(CAST_ENDPOINT, { timeout: 3000 });
    } catch (e) {
      lastErr = e;
      await new Promise<void>((r) => window.setTimeout(r, 700));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('连接投屏 socket 超时');
}

async function startMirror(): Promise<void> {
  if (!isConnected() || !ui || state === 'starting' || state === 'waiting' || state === 'streaming') return;
  const token = ++startToken;
  state = 'starting';
  updateButtons();
  setStatus('启动投屏…', 'wait');
  setOverlay('正在拉起设备端投屏组件…');
  try {
    await ensureCastAppInstalled(token);
    if (token !== startToken) return;
    setStatus('启动投屏组件…', 'wait');
    const launched = await client.exec(`aa start -b ${CAST_BUNDLE} -a ${CAST_ABILITY}`, { timeout: 10_000 });
    const launchOut = String(launched.stdout ?? '');
    if (!/success/iu.test(launchOut)) {
      throw new Error('启动投屏组件失败：' + (launchOut.trim() || '无输出'));
    }
    setStatus('等待投屏通道…', 'wait');
    const fwd = await waitForward(token);
    if (token !== startToken) { void fwd.close().catch(() => {}); return; }
    forward = fwd;
    state = 'waiting';
    setStatus('等待手机授权…', 'wait');
    setOverlay('请在手机上点「允许」录屏授权');
    const s = await forward.accept();
    if (token !== startToken) { void s.close().catch(() => {}); return; }
    stream = s;
    parser.reset();
    parser.onHeader = (hdr: StreamHeader) => {
      deviceW = hdr.width;
      deviceH = hdr.height;
      if (ui) {
        ui.canvas.width = deviceW;
        ui.canvas.height = deviceH;
      }
      fitCanvas();
      log(`投屏流已建立：${deviceW}×${deviceH} @${hdr.version}`);
    };
    parser.onPacket = (pkt: FramePacket) => { handlePacket(pkt); };
    stream.onData((chunk: Uint8Array) => {
      if (stream !== s) return; // 忽略已被替换的旧流的残余数据
      try {
        parser.push(chunk);
        if (state === 'waiting' || state === 'starting') {
          state = 'streaming';
          setStatus('投屏中', 'on');
          setOverlay(null);
          updateButtons();
        }
      } catch (e) {
        log('投屏流错误：' + formatError(e), 'err');
        void stopMirror('投屏流出错：' + formatError(e));
      }
    });
    stream.onClose((err: Error | null) => {
      if (stream !== s) return;
      if (state === 'waiting' || state === 'streaming' || state === 'starting') {
        log('投屏流关闭' + (err ? '：' + err.message : ''), err ? 'err' : undefined);
        void stopMirror(err ? '投屏流断开：' + err.message : '投屏已停止（设备端关闭）');
      }
    });
    stream.onError((err: Error) => {
      if (stream !== s) return;
      log('投屏流异常：' + err.message, 'err');
      void stopMirror('投屏流异常：' + err.message);
    });
  } catch (e) {
    if (token !== startToken) return;
    const msg = formatError(e);
    log('投屏启动失败：' + msg, 'err');
    await stopMirror('启动失败：' + msg);
  }
}

// ---------------- 触控注入（uitest） ----------------
function sendInput(command: string): void {
  if (!isConnected() || state !== 'streaming') return;
  inputChain = inputChain
    .then(async () => {
      try {
        await client.exec(command, { timeout: 6000 });
      } catch (e) {
        log('输入注入失败：' + formatError(e), 'err');
      }
    });
}

function toDevicePoint(ev: PointerEvent): { x: number; y: number } | null {
  if (!ui || !deviceW || !deviceH) return null;
  const rect = ui.canvas.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const x = Math.round(((ev.clientX - rect.left) / rect.width) * deviceW);
  const y = Math.round(((ev.clientY - rect.top) / rect.height) * deviceH);
  return {
    x: Math.max(0, Math.min(deviceW - 1, x)),
    y: Math.max(0, Math.min(deviceH - 1, y)),
  };
}

function bindCanvasInput(canvas: HTMLCanvasElement): void {
  let down: { x: number; y: number; t: number } | null = null;
  canvas.addEventListener('pointerdown', (ev) => {
    if (state !== 'streaming') return;
    canvas.setPointerCapture(ev.pointerId);
    const pt = toDevicePoint(ev);
    if (pt) down = { x: pt.x, y: pt.y, t: performance.now() };
  });
  canvas.addEventListener('pointerup', (ev) => {
    if (!down) return;
    const pt = toDevicePoint(ev);
    const startPt = down;
    down = null;
    if (!pt) return;
    const dx = pt.x - startPt.x;
    const dy = pt.y - startPt.y;
    const dist = Math.hypot(dx, dy);
    if (dist < 12) {
      sendInput(`uitest uiInput click ${pt.x} ${pt.y}`);
    } else {
      const duration = Math.min(1500, Math.max(200, Math.round(performance.now() - startPt.t)));
      sendInput(`uitest uiInput swipe ${startPt.x} ${startPt.y} ${pt.x} ${pt.y} ${duration}`);
    }
  });
  canvas.addEventListener('pointercancel', () => { down = null; });
}

export function initMirror(): void {
  const root = $('mirrorRoot');
  root.textContent = '';

  const bar = h('div', 'mr-bar');
  const statusWrap = h('span', 'mr-status off');
  const dot = h('i', 'mr-dot');
  const statusText = h('span', '', '未连接设备');
  statusWrap.append(dot, statusText);
  const stats = h('span', 'mr-stats');
  const tools = h('div', 'tools');
  const startBtn = h('button', 'primary', '开始投屏');
  startBtn.type = 'button';
  startBtn.id = 'mrStart';
  const stopBtn = h('button', '', '停止');
  stopBtn.type = 'button';
  stopBtn.id = 'mrStop';
  const backBtn = h('button', '', '‹ 返回');
  backBtn.type = 'button';
  backBtn.id = 'mrBack';
  backBtn.title = '发送 Back 键';
  const homeBtn = h('button', '', 'Home');
  homeBtn.type = 'button';
  homeBtn.id = 'mrHome';
  homeBtn.title = '发送 Home 键';
  const dlLink = h('a', 'mr-dl');
  dlLink.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/></svg>下载 APP';
  dlLink.href = './webhdc-cast.hap';
  dlLink.download = 'webhdc-cast.hap';
  dlLink.id = 'mrDownload';
  dlLink.title = '下载投屏组件 webhdc-cast.hap（com.webhdc.cast）；点「开始投屏」时若未安装会自动推送到手机安装';
  tools.append(startBtn, stopBtn, backBtn, homeBtn, dlLink);
  bar.append(statusWrap, stats, tools);

  const stage = h('div', 'mr-stage');
  const canvas = h('canvas', 'mr-canvas');
  canvas.width = 720;
  canvas.height = 1280;
  const overlay = h('div', 'mr-overlay', '点击「开始投屏」开始镜像设备屏幕（手机会弹出录屏授权，点允许）');
  stage.append(canvas, overlay);

  const hint = h(
    'p', 'mr-hint',
    '原理：设备端 HAP（com.webhdc.cast）用 AVScreenCapture + H.264 编码（30fps / 6Mbps），经 HDC 通道推流，浏览器用 WebCodecs 解码；'
    + '点击 / 拖动画面通过 uitest 注入。分辨率取设备短边 720（保持纵横比）。'
    + '点「开始投屏」时若手机未安装会自动下载并安装该 HAP，也可用「下载 APP」手动安装。',
  );

  root.append(bar, stage, hint);

  ui = {
    root, statusWrap, statusText, stats, startBtn, stopBtn, backBtn, homeBtn, stage, canvas, overlay,
  };

  startBtn.onclick = () => { void startMirror(); };
  stopBtn.onclick = () => { void stopMirror(); };
  backBtn.onclick = () => { sendInput('uitest uiInput keyEvent Back'); };
  homeBtn.onclick = () => { sendInput('uitest uiInput keyEvent Home'); };
  bindCanvasInput(canvas);

  window.addEventListener('resize', () => fitCanvas());
  onConnectionChange((connected) => {
    if (!connected) {
      void stopMirror('设备已断开');
      state = 'idle';
      setStatus('未连接设备', 'off');
      setOverlay('连接设备后点击「开始投屏」');
    } else {
      setStatus('未开始', 'off');
    }
    updateButtons();
  });

  statTimer = window.setInterval(() => {
    if (state === 'streaming') {
      fpsValue = framesDrawn - lastFrames;
      bitrateMbps = (bytesWindow * 8) / 1_000_000;
      lastFrames = framesDrawn;
      bytesWindow = 0;
      updateStatsText();
    }
  }, 1000);
  void statTimer;

  setOverlay('连接设备后点击「开始投屏」');
  updateButtons();
}

let lastFrames = 0;

/** 由 showTab 调用：离开页面时释放解码器资源（保留通道？不——直接停止，避免后台解码） */
export function setMirrorTabActive(active: boolean): void {
  if (!active && (state === 'waiting' || state === 'streaming')) {
    void stopMirror();
  }
  if (active) fitCanvas();
}
