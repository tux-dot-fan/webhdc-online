export interface CastStatus {
  listening: boolean;
  streaming: boolean;
  frames: number;
  bytes: number;
  fps: number;
  width: number;
  height: number;
  lastError: number;
}

/** 开始监听 localabstract:webhdc_cast（返回 0 成功，负数失败） */
export const start: (width: number, height: number, bitrate: number, fps: number) => number;

/** 停止监听并释放采集/编码器 */
export const stop: () => void;

/** 当前状态 */
export const status: () => CastStatus;
