// 全局共享：HdcClient 单例、日志、连接状态广播
import { HdcClient } from '@webhdc/core';
import type { HdcDeviceInfo } from '@webhdc/core';

export function safeStr(v: unknown): string {
  try { return typeof v === 'string' ? v : JSON.stringify(v); } catch { return String(v); }
}

let logSink: (msg: string, level?: 'err') => void = (msg) => console.log(msg);
export function setLogSink(fn: (msg: string, level?: 'err') => void): void { logSink = fn; }
export function log(msg: string, level?: 'err'): void { logSink(msg, level); }

export const client = new HdcClient({
  hostName: 'webhdc-web',
  logger: (level: string, msg: string, detail?: unknown) => {
    log(`[${level}] ${msg}${detail ? ' ' + safeStr(detail) : ''}`, level === 'error' ? 'err' : undefined);
  },
});

type ConnListener = (connected: boolean, info: HdcDeviceInfo | null) => void;
const listeners = new Set<ConnListener>();
let connected = false;
let deviceInfo: HdcDeviceInfo | null = null;

export function isConnected(): boolean { return connected; }
export function currentDevice(): HdcDeviceInfo | null { return deviceInfo; }

export function setConnection(next: boolean, info: HdcDeviceInfo | null): void {
  if (next === connected && info === deviceInfo) return;
  connected = next;
  deviceInfo = info;
  for (const fn of listeners) {
    try { fn(connected, deviceInfo); } catch (e) { log('连接状态回调出错：' + safeStr(e), 'err'); }
  }
}

export function onConnectionChange(fn: ConnListener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
