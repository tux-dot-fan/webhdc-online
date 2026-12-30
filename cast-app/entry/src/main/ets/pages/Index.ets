import streamer from 'libcast.so';
import { CastStatus } from 'libcast.so';
import { display } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x5748;
const TAG = 'WebHDCCast';
const BITRATE = 6_000_000;
const FPS = 30;
const TARGET_SHORT_EDGE = 720;

interface CaptureSize {
  width: number;
  height: number;
}

@Entry
@Component
struct Index {
  @State listening: boolean = false;
  @State streaming: boolean = false;
  @State frames: number = 0;
  @State fps: number = 0;
  @State traffic: string = '0 B';
  @State resolution: string = '';
  @State message: string = '正在初始化…';
  @State errorCode: number = 0;
  private timer: number = -1;

  aboutToAppear(): void {
    this.startListening();
    this.timer = setInterval(() => {
      this.refresh();
    }, 500);
  }

  aboutToDisappear(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
    streamer.stop();
  }

  private computeSize(): CaptureSize {
    let w = 720;
    let h = 1560;
    try {
      const d = display.getDefaultDisplaySync();
      w = d.width;
      h = d.height;
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'getDefaultDisplaySync failed: %{public}s', JSON.stringify(e));
    }
    const shortEdge = Math.min(w, h);
    const scale = TARGET_SHORT_EDGE / shortEdge;
    let outW = Math.round(w * scale);
    let outH = Math.round(h * scale);
    outW = outW - (outW % 2);
    outH = outH - (outH % 2);
    return { width: outW, height: outH };
  }

  private formatBytes(n: number): string {
    if (n < 1024) {
      return `${n} B`;
    }
    if (n < 1048576) {
      return `${(n / 1024).toFixed(1)} KB`;
    }
    if (n < 1073741824) {
      return `${(n / 1048576).toFixed(1)} MB`;
    }
    return `${(n / 1073741824).toFixed(2)} GB`;
  }

  private startListening(): void {
    const size = this.computeSize();
    this.resolution = `${size.width}×${size.height} @${FPS}fps`;
    const rc: number = streamer.start(size.width, size.height, BITRATE, FPS);
    if (rc === 0) {
      this.listening = true;
      this.message = '等待网页连接（localabstract:webhdc_cast）…';
    } else {
      this.message = `启动失败（${rc}）`;
    }
  }

  private stopListening(): void {
    streamer.stop();
    this.listening = false;
    this.streaming = false;
    this.message = '已停止';
  }

  private refresh(): void {
    const st: CastStatus = streamer.status();
    this.listening = st.listening;
    this.streaming = st.streaming;
    this.frames = st.frames;
    this.fps = Math.round(st.fps * 10) / 10;
    this.traffic = this.formatBytes(st.bytes);
    this.errorCode = st.lastError;
    if (!st.listening) {
      this.message = '未监听';
    } else if (st.streaming) {
      this.message = '投屏中 — 请保持本页面在前台';
    } else if (st.lastError !== 0) {
      this.message = `已断开（错误码 ${st.lastError}）：在网页上重新点「开始投屏」，手机上点「允许」`;
    } else {
      this.message = '等待网页连接（localabstract:webhdc_cast）…';
    }
  }

  build() {
    Column({ space: 12 }) {
      Text('WebHDC 投屏')
        .fontSize(24)
        .fontWeight(FontWeight.Bold)

      Text(this.message)
        .fontSize(15)
        .fontColor('#333333')
        .textAlign(TextAlign.Center)

      Divider()

      Row({ space: 8 }) {
        Text('分辨率').fontSize(14).fontColor('#666666').width(96)
        Text(this.resolution).fontSize(14)
      }

      Row({ space: 8 }) {
        Text('状态').fontSize(14).fontColor('#666666').width(96)
        Text(this.streaming ? '推流中' : (this.listening ? '等待连接' : '已停止')).fontSize(14)
      }

      Row({ space: 8 }) {
        Text('帧率 / 帧数').fontSize(14).fontColor('#666666').width(96)
        Text(`${this.fps} fps · ${this.frames} 帧`).fontSize(14)
      }

      Row({ space: 8 }) {
        Text('已发送').fontSize(14).fontColor('#666666').width(96)
        Text(this.traffic).fontSize(14)
      }

      Row({ space: 8 }) {
        Text('错误码').fontSize(14).fontColor('#666666').width(96)
        Text(String(this.errorCode)).fontSize(14)
      }

      Button('开始监听')
        .width('82%')
        .enabled(!this.listening)
        .onClick(() => {
          this.startListening();
        })

      Button('停止')
        .width('82%')
        .enabled(this.listening)
        .onClick(() => {
          this.stopListening();
        })
    }
    .width('100%')
    .height('100%')
    .padding(24)
    .justifyContent(FlexAlign.Center)
  }
}
