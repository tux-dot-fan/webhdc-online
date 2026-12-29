// 系统监视器（类 Linux System Monitor）：通过 hdc shell 读取 /proc 与 /sys 节点，
// 展示 CPU / 内存 / 存储 I/O / 网络 / 温度 / 电源 / 调频（GPU·NPU）与实时曲线。
// 所有数据源都是 best-effort：设备没有或 shell 无权限读的节点会优雅降级为「不可用」。
import { client, isConnected, log, onConnectionChange } from './ctx';
import { $, formatBytes, formatError } from './util';

const HISTORY = 60;
const SVG_NS = 'http://www.w3.org/2000/svg';

// 一次性输出所有采集段（单次 exec，减少往返）；字段用 | 分隔，避免空值错位
const SM_CMD = [
  'echo @@version', 'cat /proc/version 2>/dev/null',
  'echo @@stat', 'cat /proc/stat 2>/dev/null',
  'echo @@mem', 'cat /proc/meminfo 2>/dev/null',
  'echo @@net', 'cat /proc/net/dev 2>/dev/null',
  'echo @@disk', 'cat /proc/diskstats 2>/dev/null',
  'echo @@load', 'cat /proc/loadavg 2>/dev/null',
  'echo @@freq',
  'for f in /sys/devices/system/cpu/cpu*/cpufreq/scaling_cur_freq; do echo "$f|$(cat $f 2>/dev/null)"; done',
  'echo @@freqmax',
  'for f in /sys/devices/system/cpu/cpu*/cpufreq/cpuinfo_max_freq; do echo "$f|$(cat $f 2>/dev/null)"; done',
  'echo @@therm',
  'for z in /sys/class/thermal/thermal_zone*; do echo "$z|$(cat $z/type 2>/dev/null)|$(cat $z/temp 2>/dev/null)"; done',
  'echo @@batt',
  'for d in /sys/class/power_supply/*; do echo "$d|$(cat $d/type 2>/dev/null)|$(cat $d/capacity 2>/dev/null)|$(cat $d/status 2>/dev/null)|$(cat $d/current_now 2>/dev/null)|$(cat $d/voltage_now 2>/dev/null)|$(cat $d/temp 2>/dev/null)|$(cat $d/power_now 2>/dev/null)"; done',
  'echo @@devfreq',
  'for d in /sys/class/devfreq/*; do echo "$d|$(cat $d/cur_freq 2>/dev/null)|$(cat $d/max_freq 2>/dev/null)|$(cat $d/load 2>/dev/null)"; done',
  'echo @@extra',
  'for f in /sys/kernel/debug/gpu_utilization /sys/kernel/debug/gpu/mem_usage /sys/class/kgsl/kgsl-3d0/gpu_busy_percentage /proc/gpu_info; do [ -r "$f" ] && echo "$f|$(head -c 200 $f 2>/dev/null | tr \'\\n\' \' \')"; done',
  'echo @@end',
].join('\n');

const SM_PROBE_CMD = [
  'echo "== 数据源可读性 =="',
  'for f in /proc/version /proc/stat /proc/meminfo /proc/net/dev /proc/diskstats /proc/loadavg /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq /sys/class/thermal /sys/class/power_supply /sys/class/devfreq /sys/kernel/debug; do if [ -r "$f" ]; then echo "可读   $f"; else echo "不可读 $f"; fi; done',
  'echo',
  'echo "== 设备 =="', 'uname -a 2>&1',
  'echo "== CPU =="', 'head -30 /proc/cpuinfo 2>&1',
  'echo "== thermal zones =="', 'ls /sys/class/thermal 2>&1',
  'echo "== power_supply =="', 'ls /sys/class/power_supply 2>&1', 'ls /sys/class/power_supply/* 2>&1',
  'echo "== devfreq =="', 'ls /sys/class/devfreq 2>&1',
  'echo "== freq =="', 'cat /sys/devices/system/cpu/cpu*/cpufreq/scaling_available_frequencies 2>&1',
].join('\n');

// ---------------- 数据模型 ----------------
interface CpuTimes { total: number; idle: number }

interface MemInfo {
  total: number;
  available: number;
  free: number;
  buffers: number;
  cached: number;
  swapTotal: number;
  swapFree: number;
}

interface NetCounters { rx: number; tx: number }
interface DiskCounters { r: number; w: number } // sectors (512B)

interface ThermalInfo { name: string; temp: number } // °C

interface BattInfo {
  type: string;
  capacity: number | null;
  status: string;
  current: number | null; // µA
  voltage: number | null; // µV
  temp: number | null; // °C
  power: number | null; // µW
}

interface DevfreqInfo { name: string; cur: number | null; max: number | null; load: number | null }

interface Sample {
  cpu: CpuTimes | null;
  cores: CpuTimes[];
  mem: MemInfo | null;
  net: Record<string, NetCounters>;
  disk: Record<string, DiskCounters>;
  freqCur: number[];
  freqMax: number[];
  therm: ThermalInfo[];
  batts: BattInfo[];
  devfreq: DevfreqInfo[];
  extra: Array<{ path: string; text: string }>;
  load: string;
}

interface Metrics {
  cpuPct: number | null;
  corePct: Array<number | null>;
  load: string;
  mem: MemInfo | null;
  memPct: number | null;
  diskR: number;
  diskW: number;
  disk: Record<string, DiskCounters>;
  netRx: number;
  netTx: number;
  net: Record<string, NetCounters>;
  freq: Array<{ cur: number | null; max: number | null }>;
  therm: ThermalInfo[];
  batts: BattInfo[];
  devfreq: DevfreqInfo[];
  extra: Array<{ path: string; text: string }>;
}

// ---------------- 解析 ----------------
function parseSections(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  let cur: string | null = null;
  for (const line of raw.split('\n')) {
    const marker = /^@@(\w+)\s*$/u.exec(line);
    if (marker) {
      cur = marker[1];
      map.set(cur, '');
      continue;
    }
    if (cur !== null) map.set(cur, (map.get(cur) ?? '') + line + '\n');
  }
  return map;
}

function parseCpuLines(text: string): { agg: CpuTimes | null; cores: CpuTimes[] } {
  let agg: CpuTimes | null = null;
  const cores: CpuTimes[] = [];
  for (const line of text.split('\n')) {
    const m = /^cpu(\d*)\s+(.+)$/u.exec(line.trim());
    if (!m) continue;
    const nums = m[2].split(/\s+/u).map((v) => Number.parseInt(v, 10));
    if (nums.length < 4 || nums.some((v) => Number.isNaN(v))) continue;
    const idle = nums[3] + (nums[4] ?? 0);
    const total = nums.slice(0, 8).reduce((a, b) => a + b, 0);
    const times: CpuTimes = { total, idle };
    if (m[1] === '') agg = times;
    else cores[Number.parseInt(m[1], 10)] = times;
  }
  return { agg, cores };
}

function parseMem(text: string): MemInfo | null {
  const map = new Map<string, number>();
  for (const line of text.split('\n')) {
    const m = /^(\w+):\s+(\d+)\s+kB/u.exec(line.trim());
    if (m) map.set(m[1], Number.parseInt(m[2], 10) * 1024);
  }
  if (!map.has('MemTotal')) return null;
  const total = map.get('MemTotal') ?? 0;
  const free = map.get('MemFree') ?? 0;
  const buffers = map.get('Buffers') ?? 0;
  const cached = map.get('Cached') ?? 0;
  const available = map.get('MemAvailable') ?? (free + buffers + cached);
  return {
    total,
    available,
    free,
    buffers,
    cached,
    swapTotal: map.get('SwapTotal') ?? 0,
    swapFree: map.get('SwapFree') ?? 0,
  };
}

function parseNet(text: string): Record<string, NetCounters> {
  const out: Record<string, NetCounters> = {};
  for (const line of text.split('\n')) {
    const idx = line.indexOf(':');
    if (idx < 0) continue;
    const name = line.slice(0, idx).trim();
    if (!name || name === 'lo' || name === 'Inter-|' || name === 'face') continue;
    const nums = line.slice(idx + 1).trim().split(/\s+/u).map((v) => Number.parseInt(v, 10));
    if (nums.length < 9 || nums.some((v) => Number.isNaN(v))) continue;
    out[name] = { rx: nums[0], tx: nums[8] };
  }
  return out;
}

function isWholeDisk(name: string): boolean {
  if (/^(loop|ram|zram|frp|composite)/u.test(name)) return false;
  if (/^sd[a-z]+$/u.test(name)) return true;
  if (/^mmcblk\d+$/u.test(name)) return true;
  if (/^nvme\d+n\d+$/u.test(name)) return true;
  if (/^dm-\d+$/u.test(name)) return true;
  return !/(?:\d+|p\d+)$/u.test(name);
}

function parseDisk(text: string): Record<string, DiskCounters> {
  const all: Record<string, DiskCounters> = {};
  for (const line of text.split('\n')) {
    const t = line.trim().split(/\s+/u);
    if (t.length < 10) continue;
    const name = t[2];
    if (/^(loop|ram|zram|frp|composite)/u.test(name)) continue;
    const r = Number.parseInt(t[5], 10);
    const w = Number.parseInt(t[9], 10);
    if (Number.isNaN(r) || Number.isNaN(w)) continue;
    all[name] = { r, w };
  }
  const picked: Record<string, DiskCounters> = {};
  for (const [name, v] of Object.entries(all)) if (isWholeDisk(name)) picked[name] = v;
  return Object.keys(picked).length > 0 ? picked : all;
}

function parseFreq(text: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const line of text.split('\n')) {
    const [path, value] = line.split('|');
    const m = /cpu(\d+)/u.exec(path ?? '');
    const v = Number.parseInt((value ?? '').trim(), 10);
    if (m && Number.isFinite(v) && v > 0) out.set(Number.parseInt(m[1], 10), v);
  }
  return out;
}

function normalizeTemp(v: number): number {
  if (v > 1000) return v / 1000;
  if (v > 200) return v / 10;
  return v;
}

function parseTherm(text: string): ThermalInfo[] {
  const out: ThermalInfo[] = [];
  for (const line of text.split('\n')) {
    const parts = line.split('|');
    if (parts.length < 3) continue;
    const name = (parts[1] || basename(parts[0])).trim();
    const raw = Number.parseFloat((parts[2] ?? '').trim());
    if (!Number.isFinite(raw) || raw === 0) continue;
    out.push({ name, temp: normalizeTemp(raw) });
  }
  return out;
}

function parseBatt(text: string): BattInfo[] {
  const out: BattInfo[] = [];
  for (const line of text.split('\n')) {
    const p = line.split('|');
    if (p.length < 8) continue;
    const num = (s: string): number | null => {
      const v = Number.parseFloat((s ?? '').trim());
      return Number.isFinite(v) ? v : null;
    };
    out.push({
      type: (p[1] ?? '').trim(),
      capacity: num(p[2]),
      status: (p[3] ?? '').trim(),
      current: num(p[4]),
      voltage: num(p[5]),
      temp: num(p[6]),
      power: num(p[7]),
    });
  }
  return out;
}

function parseDevfreq(text: string): DevfreqInfo[] {
  const out: DevfreqInfo[] = [];
  for (const line of text.split('\n')) {
    const p = line.split('|');
    if (p.length < 4) continue;
    const num = (s: string): number | null => {
      const v = Number.parseFloat((s ?? '').trim());
      return Number.isFinite(v) ? v : null;
    };
    out.push({ name: basename(p[0]), cur: num(p[1]), max: num(p[2]), load: num(p[3]) });
  }
  return out;
}

function basename(path: string): string {
  const t = path.trim().replace(/\/+$/u, '');
  const i = t.lastIndexOf('/');
  return i >= 0 ? t.slice(i + 1) : t;
}

function buildSample(sections: Map<string, string>): Sample {
  const cpu = parseCpuLines(sections.get('stat') ?? '');
  const fcur = parseFreq(sections.get('freq') ?? '');
  const fmax = parseFreq(sections.get('freqmax') ?? '');
  let coreCount = cpu.cores.length;
  for (const idx of fcur.keys()) coreCount = Math.max(coreCount, idx + 1);
  for (const idx of fmax.keys()) coreCount = Math.max(coreCount, idx + 1);
  const freqCur: number[] = [];
  const freqMax: number[] = [];
  for (let i = 0; i < coreCount; i++) {
    freqCur.push(fcur.get(i) ?? 0);
    freqMax.push(fmax.get(i) ?? 0);
  }
  const extra: Array<{ path: string; text: string }> = [];
  for (const line of (sections.get('extra') ?? '').split('\n')) {
    const p = line.split('|');
    if (p.length >= 2 && p[0].trim()) extra.push({ path: p[0].trim(), text: p.slice(1).join('|').trim() });
  }
  return {
    cpu: cpu.agg,
    cores: cpu.cores.filter(Boolean),
    mem: parseMem(sections.get('mem') ?? ''),
    net: parseNet(sections.get('net') ?? ''),
    disk: parseDisk(sections.get('disk') ?? ''),
    freqCur,
    freqMax,
    therm: parseTherm(sections.get('therm') ?? ''),
    batts: parseBatt(sections.get('batt') ?? ''),
    devfreq: parseDevfreq(sections.get('devfreq') ?? ''),
    extra,
    load: (sections.get('load') ?? '').trim().split(/\s+/u).slice(0, 3).join(' · '),
  };
}

// ---------------- 迷你曲线 ----------------
class Spark {
  private data: number[][] = [];
  private lines: SVGPolylineElement[] = [];
  private fixedMax: number | null;

  constructor(host: HTMLElement, series: number, fixedMax: number | null = null) {
    this.fixedMax = fixedMax;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('class', 'sm-spark');
    svg.setAttribute('viewBox', '0 0 120 30');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const tip = document.createElementNS(SVG_NS, 'title');
    tip.textContent = `最近 ${HISTORY} 次采样（${this.fixedMax === 100 ? '0–100' : '自动量程'}）`;
    svg.append(tip);
    for (let i = 0; i < series; i++) {
      const pl = document.createElementNS(SVG_NS, 'polyline');
      pl.setAttribute('class', `sm-line sm-line-${i}`);
      pl.setAttribute('vector-effect', 'non-scaling-stroke');
      svg.append(pl);
      this.lines.push(pl);
      this.data.push([]);
    }
    host.append(svg);
  }

  push(values: number[]): void {
    for (let i = 0; i < this.data.length; i++) {
      const d = this.data[i];
      d.push(Math.max(0, values[i] ?? 0));
      if (d.length > HISTORY) d.shift();
    }
    const autoMax = Math.max(1e-9, ...this.data.flat());
    const max = this.fixedMax ?? autoMax * 1.15;
    for (let i = 0; i < this.lines.length; i++) {
      const d = this.data[i];
      const offset = HISTORY - d.length;
      const pts: string[] = [];
      for (let k = 0; k < d.length; k++) {
        const x = ((offset + k) / (HISTORY - 1)) * 120;
        const y = 29 - Math.min(1, d[k] / max) * 27;
        pts.push(`${x.toFixed(1)},${y.toFixed(1)}`);
      }
      this.lines[i].setAttribute('points', pts.join(' '));
    }
  }

  clear(): void {
    this.data.forEach((d) => d.splice(0, d.length));
    this.lines.forEach((l) => l.setAttribute('points', ''));
  }
}

// ---------------- DOM 小工具 ----------------
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K, cls = '', text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function row(label: string, value: string): HTMLDivElement {
  const div = el('div', 'sm-row');
  div.append(el('span', 'sm-k', label), el('span', 'sm-v', value));
  return div;
}

function legend(items: Array<[string, string]>): HTMLElement {
  const wrap = el('span', 'sm-legend');
  for (const [label, cls] of items) wrap.append(el('i', cls), el('span', '', label));
  return wrap;
}

function fmtFreq(khz: number | null): string {
  if (khz === null || !Number.isFinite(khz) || khz <= 0) return '—';
  if (khz >= 1_000_000) return `${(khz / 1_000_000).toFixed(2)} GHz`;
  return `${Math.round(khz / 1000)} MHz`;
}

function fmtFreqShort(khz: number | null): string {
  if (khz === null || !Number.isFinite(khz) || khz <= 0) return '—';
  if (khz >= 1_000_000) return `${(khz / 1_000_000).toFixed(1)}GHz`;
  return `${Math.round(khz / 1000)}MHz`;
}

function fmtRate(bytesPerSec: number): string {
  return `${formatBytes(bytesPerSec)}/s`;
}

/** devfreq 的 cur_freq / max_freq 单位是 Hz（cpufreq 才是 kHz） */
function fmtHz(hz: number | null): string {
  if (hz === null || !Number.isFinite(hz) || hz <= 0) return '—';
  if (hz >= 1_000_000_000) return `${(hz / 1_000_000_000).toFixed(2)} GHz`;
  if (hz >= 1_000_000) return `${Math.round(hz / 1_000_000)} MHz`;
  return `${Math.round(hz / 1000)} kHz`;
}

function tempClass(c: number): string {
  if (c >= 60) return 'hot';
  if (c >= 45) return 'warm';
  return '';
}

// ---------------- 状态 ----------------
interface Ui {
  bar: HTMLElement;
  statusWrap: HTMLElement;
  statusText: HTMLElement;
  intervalSel: HTMLSelectElement;
  pauseBtn: HTMLButtonElement;
  probeBtn: HTMLButtonElement;
  probeOut: HTMLPreElement;
  cpuBig: HTMLElement;
  cpuSub: HTMLElement;
  cpuSpark: Spark;
  cpuCores: HTMLElement;
  cpuFoot: HTMLElement;
  memBig: HTMLElement;
  memSpark: Spark;
  memBar: HTMLElement;
  memBody: HTMLElement;
  diskBig: HTMLElement;
  diskSpark: Spark;
  diskBody: HTMLElement;
  netBig: HTMLElement;
  netSpark: Spark;
  netBody: HTMLElement;
  tempBody: HTMLElement;
  powerBig: HTMLElement;
  powerSpark: Spark;
  powerBody: HTMLElement;
  accelBody: HTMLElement;
}

let ui: Ui | null = null;
let prev: Sample | null = null;
let prevAt = 0;
let timer: number | undefined;
let busy = false;
let paused = false;
let tabActive = false;
let intervalMs = 1000;
let lastError: string | null = null;
let coreCountCached = -1;

function shouldRun(): boolean {
  return tabActive && isConnected() && !paused && !document.hidden;
}

function setStatus(text: string, cls = ''): void {
  if (!ui) return;
  ui.statusText.textContent = text;
  ui.statusWrap.className = `sm-status ${cls}`.trim();
}

function updateControls(): void {
  if (!ui) return;
  ui.pauseBtn.textContent = paused ? '继续' : '暂停';
  ui.pauseBtn.disabled = !isConnected();
  ui.probeBtn.disabled = !isConnected();
  if (!isConnected()) setStatus('未连接设备', 'off');
  else if (paused) setStatus('已暂停', 'off');
  else if (lastError) setStatus(`读取失败：${lastError}`, 'err');
  else setStatus(`实时采样 · 每 ${intervalMs / 1000}s`, 'on');
}

function updateRunState(): void {
  updateControls();
  if (shouldRun()) {
    if (timer === undefined && !busy) void loop();
  } else if (timer !== undefined) {
    window.clearTimeout(timer);
    timer = undefined;
  }
}

async function loop(): Promise<void> {
  if (!shouldRun() || busy) return;
  busy = true;
  try {
    await tick();
  } finally {
    busy = false;
  }
  if (shouldRun()) {
    timer = window.setTimeout(() => {
      timer = undefined;
      void loop();
    }, Math.max(250, intervalMs));
  } else {
    timer = undefined;
  }
}

async function tick(): Promise<void> {
  if (!ui || !isConnected()) return;
  let raw: string;
  try {
    const res = await client.exec(SM_CMD, { timeout: 8000 });
    raw = String(res.stdout ?? '');
  } catch (e) {
    lastError = formatError(e);
    updateControls();
    return;
  }
  lastError = null;
  let sample: Sample;
  try {
    sample = buildSample(parseSections(raw));
  } catch (e) {
    lastError = formatError(e);
    updateControls();
    return;
  }
  const now = Date.now();
  const dt = prev ? Math.max(0.02, (now - prevAt) / 1000) : 0;
  const m = computeMetrics(sample, prev, dt);
  render(m);
  prev = sample;
  prevAt = now;
  updateControls();
}

function computeMetrics(s: Sample, p: Sample | null, dt: number): Metrics {
  const pct = (a: CpuTimes | undefined, b: CpuTimes | undefined): number | null => {
    if (!a || !b) return null;
    const dTotal = a.total - b.total;
    const dIdle = a.idle - b.idle;
    if (dTotal <= 0) return null;
    return Math.min(100, Math.max(0, (1 - dIdle / dTotal) * 100));
  };
  const cpuPct = pct(s.cpu ?? undefined, p?.cpu ?? undefined);
  const corePct = s.cores.map((c, i) => pct(c, p?.cores[i]));
  const memPct = s.mem ? (s.mem.total > 0 ? (1 - s.mem.available / s.mem.total) * 100 : null) : null;

  let diskR = 0;
  let diskW = 0;
  if (p && dt > 0) {
    for (const [name, v] of Object.entries(s.disk)) {
      const before = p.disk[name];
      if (!before) continue;
      diskR += Math.max(0, v.r - before.r) * 512 / dt;
      diskW += Math.max(0, v.w - before.w) * 512 / dt;
    }
  }

  let netRx = 0;
  let netTx = 0;
  if (p && dt > 0) {
    for (const [name, v] of Object.entries(s.net)) {
      const before = p.net[name];
      if (!before) continue;
      netRx += Math.max(0, v.rx - before.rx) / dt;
      netTx += Math.max(0, v.tx - before.tx) / dt;
    }
  }

  const freq = s.freqCur.map((cur, i) => ({
    cur: cur > 0 ? cur : null,
    max: (s.freqMax[i] ?? 0) > 0 ? s.freqMax[i] : null,
  }));

  return {
    cpuPct, corePct, load: s.load, mem: s.mem, memPct,
    diskR, diskW, disk: s.disk,
    netRx, netTx, net: s.net,
    freq, therm: s.therm, batts: s.batts, devfreq: s.devfreq, extra: s.extra,
  };
}

// ---------------- 渲染 ----------------
function pctText(v: number | null): string {
  return v === null ? '—' : v.toFixed(0);
}

function render(m: Metrics): void {
  if (!ui) return;
  // 处理器
  ui.cpuBig.textContent = pctText(m.cpuPct);
  ui.cpuSpark.push([m.cpuPct ?? 0]);
  const cores = Math.max(m.corePct.length, m.freq.length);
  if (cores > 0 && cores !== coreCountCached) {
    coreCountCached = cores;
    ui.cpuSub.textContent = `${cores} 核`;
  }
  if (cores > 0) {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < cores; i++) {
      const p = m.corePct[i] ?? null;
      const f = m.freq[i] ?? { cur: null, max: null };
      const line = el('div', 'sm-core');
      line.append(el('span', 'sm-core-id', `C${i}`));
      const track = el('span', 'sm-track');
      const fill = el('i');
      fill.style.width = `${p === null ? 0 : Math.min(100, p)}%`;
      track.append(fill);
      line.append(track);
      line.append(el('span', 'sm-core-pct', p === null ? '—' : `${p.toFixed(0)}%`));
      line.append(el('span', 'sm-core-freq', fmtFreqShort(f.cur)));
      line.title = `CPU ${i} · ${p === null ? '—' : p.toFixed(1) + '%'} · ${fmtFreq(f.cur)}${f.max ? ` / 上限 ${fmtFreq(f.max)}` : ''}`;
      frag.append(line);
    }
    ui.cpuCores.replaceChildren(frag);
  }
  const freqs = m.freq.map((f) => f.cur).filter((v): v is number => v !== null);
  const avg = freqs.length ? freqs.reduce((a, b) => a + b, 0) / freqs.length : null;
  const minF = freqs.length ? Math.min(...freqs) : null;
  const maxF = freqs.length ? Math.max(...freqs) : null;
  const freqPart = avg === null ? '频率不可读' : `频率 ${fmtFreq(avg)}（${fmtFreq(minF)}–${fmtFreq(maxF)}）`;
  ui.cpuFoot.textContent = `${m.load ? `负载 ${m.load}` : ''}${m.load ? ' · ' : ''}${freqPart}`;

  // 内存
  ui.memBig.textContent = pctText(m.memPct);
  ui.memSpark.push([m.memPct ?? 0]);
  if (m.mem) {
    const used = m.mem.total - m.mem.available;
    const cache = Math.min(m.mem.cached + m.mem.buffers, m.mem.available);
    const free = Math.max(0, m.mem.total - used - cache);
    const seg = (cls: string, bytes: number): HTMLElement => {
      const s = el('span', cls);
      s.style.width = `${(bytes / m.mem!.total) * 100}%`;
      s.title = `${formatBytes(bytes)}（${((bytes / m.mem!.total) * 100).toFixed(1)}%）`;
      return s;
    };
    ui.memBar.replaceChildren(seg('used', used), seg('cache', cache), seg('free', free));
    const body = document.createDocumentFragment();
    body.append(row('已用', `${formatBytes(used)} / ${formatBytes(m.mem.total)}`));
    body.append(row('可用', formatBytes(m.mem.available)));
    body.append(row('缓存 / 缓冲', formatBytes(m.mem.cached + m.mem.buffers)));
    if (m.mem.swapTotal > 0) body.append(row('Swap', `${formatBytes(m.mem.swapTotal - m.mem.swapFree)} / ${formatBytes(m.mem.swapTotal)}`));
    ui.memBody.replaceChildren(body);
  } else {
    ui.memBar.replaceChildren();
    ui.memBody.replaceChildren(el('p', 'sm-empty', '/proc/meminfo 不可读'));
  }

  // 存储 I/O
  ui.diskBig.textContent = `R ${fmtRate(m.diskR)} · W ${fmtRate(m.diskW)}`;
  ui.diskSpark.push([m.diskR, m.diskW]);
  const diskKeys = Object.keys(m.disk);
  if (diskKeys.length > 0) {
    const frag = document.createDocumentFragment();
    for (const k of diskKeys) {
      frag.append(row(k, `读 ${formatBytes(m.disk[k].r * 512)} · 写 ${formatBytes(m.disk[k].w * 512)}（累计）`));
    }
    ui.diskBody.replaceChildren(frag);
  } else {
    ui.diskBody.replaceChildren(el('p', 'sm-empty', '/proc/diskstats 不可读或没有块设备'));
  }

  // 网络
  ui.netBig.textContent = `↓ ${fmtRate(m.netRx)} · ↑ ${fmtRate(m.netTx)}`;
  ui.netSpark.push([m.netRx, m.netTx]);
  const netKeys = Object.keys(m.net);
  if (netKeys.length > 0) {
    const frag = document.createDocumentFragment();
    for (const k of netKeys) {
      const c = m.net[k];
      frag.append(row(k, `↓ ${formatBytes(c.rx)} · ↑ ${formatBytes(c.tx)}（累计）`));
    }
    ui.netBody.replaceChildren(frag);
  } else {
    ui.netBody.replaceChildren(el('p', 'sm-empty', '/proc/net/dev 不可读'));
  }

  // 温度
  const therm = [...m.therm].sort((a, b) => b.temp - a.temp).slice(0, 10);
  if (therm.length > 0) {
    const frag = document.createDocumentFragment();
    for (const t of therm) {
      const line = el('div', 'sm-trow');
      const track = el('span', 'sm-track');
      const fill = el('i', tempClass(t.temp));
      fill.style.width = `${Math.min(100, (t.temp / 100) * 100)}%`;
      track.append(fill);
      line.append(el('span', 'sm-k', t.name), track, el('span', `sm-v ${tempClass(t.temp)}`, `${t.temp.toFixed(0)}°C`));
      line.title = `${t.name}：${t.temp.toFixed(1)} °C（刻度 0–100 °C）`;
      frag.append(line);
    }
    ui.tempBody.replaceChildren(frag);
  } else {
    ui.tempBody.replaceChildren(el('p', 'sm-empty', '未读到 thermal_zone（/sys/class/thermal 不可读）'));
  }

  // 电源
  const batt = m.batts.find((b) => b.type.toLowerCase() === 'battery') ?? m.batts.find((b) => b.capacity !== null) ?? null;
  if (batt) {
    let watts: number | null = null;
    if (batt.power !== null && batt.power !== 0) watts = Math.abs(batt.power) / 1_000_000;
    else if (batt.current !== null && batt.voltage !== null) watts = Math.abs(batt.current * batt.voltage) / 1e12;
    ui.powerBig.textContent = watts === null ? `${batt.capacity === null ? '—' : batt.capacity.toFixed(0)}%` : `${watts.toFixed(2)} W`;
    ui.powerSpark.push([watts ?? 0]);
    const frag = document.createDocumentFragment();
    if (batt.capacity !== null) {
      const bar = el('div', 'sm-membar');
      const used = el('span', 'used');
      used.style.width = `${Math.min(100, Math.max(0, batt.capacity))}%`;
      bar.append(used);
      frag.append(bar);
      frag.append(row('电量', `${batt.capacity.toFixed(0)}%`));
    }
    if (batt.status) {
      const statusZh: Record<string, string> = {
        Charging: '充电中', Discharging: '放电中', Full: '已充满', 'Not charging': '未充电', Unknown: '未知',
      };
      frag.append(row('状态', statusZh[batt.status] ?? batt.status));
    }
    if (watts !== null) frag.append(row('功率', `${watts.toFixed(2)} W`));
    if (batt.current !== null) frag.append(row('电流', `${(batt.current / 1000).toFixed(0)} mA`));
    if (batt.voltage !== null) frag.append(row('电压', `${(batt.voltage / 1_000_000).toFixed(2)} V`));
    if (batt.temp !== null) frag.append(row('电池温度', `${normalizeTemp(batt.temp).toFixed(1)} °C`));
    ui.powerBody.replaceChildren(frag);
  } else {
    ui.powerBig.textContent = '—';
    ui.powerSpark.push([0]);
    ui.powerBody.replaceChildren(el('p', 'sm-empty', '/sys/class/power_supply 不可读'));
  }

  // GPU / NPU / 调频
  const accel = document.createDocumentFragment();
  for (const d of m.devfreq) {
    const load = d.load === null ? '' : ` · 负载 ${Math.round(d.load)}%`;
    accel.append(row(d.name, `${fmtHz(d.cur)}${d.max ? ` / ${fmtHz(d.max)}` : ''}${load}`));
  }
  for (const x of m.extra) {
    accel.append(row(basename(x.path), x.text.slice(0, 80) || '（空）'));
  }
  if (m.devfreq.length === 0 && m.extra.length === 0) {
    accel.append(el('p', 'sm-empty', '未发现 GPU / NPU 可读节点：HarmonyOS 通常只在 root 或调试版本才会暴露 /sys/kernel/debug'));
  }
  ui.accelBody.replaceChildren(accel);
}

function clearRenders(): void {
  if (!ui) return;
  coreCountCached = -1;
  ui.cpuBig.textContent = '—';
  ui.cpuSub.textContent = '';
  ui.cpuSpark.clear();
  ui.cpuCores.replaceChildren();
  ui.cpuFoot.textContent = '';
  ui.memBig.textContent = '—';
  ui.memSpark.clear();
  ui.memBar.replaceChildren();
  ui.memBody.replaceChildren();
  ui.diskBig.textContent = '—';
  ui.diskSpark.clear();
  ui.diskBody.replaceChildren();
  ui.netBig.textContent = '—';
  ui.netSpark.clear();
  ui.netBody.replaceChildren();
  ui.tempBody.replaceChildren(el('p', 'sm-empty', '连接设备后开始采样'));
  ui.powerBig.textContent = '—';
  ui.powerSpark.clear();
  ui.powerBody.replaceChildren();
  ui.accelBody.replaceChildren();
}

// ---------------- 初始化 ----------------
function buildCard(title: string, big: HTMLElement, cls = ''): {
  card: HTMLElement; head: HTMLElement; sparkHost: HTMLElement; body: HTMLElement;
} {
  const card = el('section', `card sm-card ${cls}`.trim());
  const head = el('header', 'sm-head');
  const left = el('div', 'sm-head-left');
  left.append(el('h3', 'sm-title', title), big);
  head.append(left);
  const sparkHost = el('div', 'sm-spark-host');
  const body = el('div', 'sm-body');
  card.append(head, sparkHost, body);
  return { card, head, sparkHost, body };
}

export function initSysMon(): void {
  const root = $('smRoot');
  root.textContent = '';

  // 顶部控制条
  const bar = el('div', 'sm-bar');
  const statusWrap = el('span', 'sm-status off');
  const statusText = el('span', '', '未连接设备');
  statusWrap.append(el('i', 'sm-dot'), statusText);
  bar.append(statusWrap);
  const tools = el('div', 'tools');
  const intervalSel = el('select', 'sm-interval');
  intervalSel.title = '采样间隔';
  for (const [v, label] of [[1000, '1s'], [2000, '2s'], [5000, '5s']] as const) {
    const opt = el('option', '', label);
    opt.value = String(v);
    intervalSel.append(opt);
  }
  try {
    const saved = Number(localStorage.getItem('webhdc.smInterval'));
    if ([1000, 2000, 5000].includes(saved)) intervalMs = saved;
  } catch { /* ignore */ }
  intervalSel.value = String(intervalMs);
  const pauseBtn = el('button', '', '暂停');
  pauseBtn.type = 'button';
  const probeBtn = el('button', '', '诊断数据源');
  probeBtn.type = 'button';
  tools.append(el('span', 'sm-ctl-label', '采样间隔'), intervalSel, pauseBtn, probeBtn);
  bar.append(tools);

  // 卡片
  const grid = el('div', 'sm-grid');

  const cpuBigWrap = el('span', 'sm-big');
  const cpuBig = el('b', '', '—');
  cpuBigWrap.append(cpuBig, el('i', '', '%'));
  const cpuSub = el('span', 'sm-sub', '');
  const cpuCard = buildCard('处理器', cpuBigWrap, 'sm-cpu');
  cpuCard.head.append(cpuSub);
  const cpuSparkHost = cpuCard.sparkHost;
  const cpuSpark = new Spark(cpuSparkHost, 1, 100);
  const cpuFoot = el('p', 'sm-foot');

  const memBigWrap = el('span', 'sm-big');
  const memBig = el('b', '', '—');
  memBigWrap.append(memBig, el('i', '', '%'));
  const memCard = buildCard('内存 DRAM', memBigWrap, 'sm-mem');
  const memSpark = new Spark(memCard.sparkHost, 1, 100);
  const memBar = el('div', 'sm-membar sm-membar-3');
  const memNote = el('p', 'sm-foot', '紫：已用 · 灰：缓存 / 缓冲');
  memCard.card.insertBefore(memBar, memCard.body);
  memCard.card.insertBefore(memNote, memCard.body);

  const diskBig = el('span', 'sm-rate', '—');
  const diskCard = buildCard('存储 I/O UFS', diskBig, 'sm-disk');
  const diskSpark = new Spark(diskCard.sparkHost, 2);
  diskCard.head.append(legend([['读', 'l0'], ['写', 'l1']]));

  const netBig = el('span', 'sm-rate', '—');
  const netCard = buildCard('网络', netBig, 'sm-net');
  const netSpark = new Spark(netCard.sparkHost, 2);
  netCard.head.append(legend([['下行', 'l0'], ['上行', 'l1']]));

  const tempBig = el('span', 'sm-rate', '');
  const tempCard = buildCard('温度', tempBig, 'sm-tempcard');

  const powerBig = el('span', 'sm-big sm-big-w');
  const powerCard = buildCard('电源 / 电池', powerBig, 'sm-power');
  const powerSpark = new Spark(powerCard.sparkHost, 1);

  const accelBig = el('span', 'sm-rate', '');
  const accelCard = buildCard('GPU / NPU / 调频', accelBig, 'sm-accel');

  cpuCard.card.append(cpuCard.body, cpuFoot);
  cpuCard.body.classList.add('sm-cores');
  grid.append(cpuCard.card, memCard.card, diskCard.card, netCard.card, tempCard.card, powerCard.card, accelCard.card);

  const probeOut = el('pre', 'sm-probe');
  probeOut.hidden = true;
  const hint = el('p', 'sm-foot', '曲线为最近 60 个采样点（横轴随时间滚动；百分比 0–100，其余自动量程）。GPU / NPU 利用率需要设备暴露 devfreq / debug 节点，HarmonyOS 上通常仅 root 可读。');

  root.append(bar, grid, hint, probeOut);

  ui = {
    bar, statusWrap, statusText, intervalSel, pauseBtn, probeBtn, probeOut,
    cpuBig, cpuSub, cpuSpark, cpuCores: cpuCard.body, cpuFoot,
    memBig, memSpark, memBar, memBody: memCard.body,
    diskBig, diskSpark, diskBody: diskCard.body,
    netBig, netSpark, netBody: netCard.body,
    tempBody: tempCard.body,
    powerBig, powerSpark, powerBody: powerCard.body,
    accelBody: accelCard.body,
  };

  intervalSel.onchange = () => {
    intervalMs = Number(intervalSel.value) || 1000;
    try { localStorage.setItem('webhdc.smInterval', String(intervalMs)); } catch { /* ignore */ }
    updateControls();
  };
  pauseBtn.onclick = () => {
    paused = !paused;
    if (!paused) prev = null;
    updateRunState();
  };
  probeBtn.onclick = async () => {
    if (!ui || !isConnected()) return;
    probeOut.hidden = false;
    probeOut.textContent = '诊断中…';
    try {
      const res = await client.exec(SM_PROBE_CMD, { timeout: 15_000 });
      probeOut.textContent = String(res.stdout ?? '').trim() || '（无输出）';
    } catch (e) {
      probeOut.textContent = '诊断失败：' + formatError(e);
    }
  };

  onConnectionChange((connected) => {
    prev = null;
    lastError = null;
    if (!connected) {
      paused = false;
      clearRenders();
    }
    updateRunState();
  });

  document.addEventListener('visibilitychange', () => updateRunState());
  clearRenders();
  updateRunState();
}

/** 由 showTab 调用：只在监视器页可见时轮询 */
export function setSysMonTabActive(active: boolean): void {
  tabActive = active;
  if (!active) prev = null;
  updateRunState();
}
