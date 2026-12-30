import streamer from 'libcast.so';
import { CastStatus } from 'libcast.so';
import { display } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { common } from '@kit.AbilityKit';

const DOMAIN = 0x5748;
const TAG = 'WebHDCCast';
const BITRATE = 6_000_000;
const FPS = 30;
const TARGET_SHORT_EDGE = 720;

// 首次启动隐私政策同意状态（本地持久化，不联网）
PersistentStorage.persistProp('privacyAgreed', false);

const PRIVACY_TEXT = `本应用《WebHDC 投屏》是 WebHDC（https://webhdc.com）的投屏组件，用于把本机屏幕画面通过 USB 数据线发送到您电脑上的浏览器页面显示。

1. 我们不收集、不存储、不上传任何个人信息：应用未申请网络权限（无法联网），不含第三方 SDK，不做统计、埋点或广告。
2. 屏幕画面：只有在您点击「开始监听」并在系统弹窗中点击「允许」后，系统录屏能力才会采集屏幕画面；画面仅在本机内存中编码，通过 USB 本地通道（localabstract:webhdc_cast）发送给电脑端网页，不落盘、不经过任何服务器。
3. 权限说明：本应用仅使用系统「屏幕录制」授权（由系统弹窗控制），不申请任何其他权限。
4. 拒绝或撤回：您可以随时点击「停止」结束采集，或卸载本应用；不同意本政策可选择退出。
5. 完整隐私政策：https://webhdc.com/privacy
6. 反馈与联系方式：https://github.com/tux-dot-fan/webhdc-online/issues

更新日期：2026-12-30`;

interface CaptureSize {
  width: number;
  height: number;
}

@Entry
@Component
struct Index {
  @StorageLink('privacyAgreed') privacyAgreed: boolean = false;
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
    // 只有同意隐私政策后才开始计时/监听，避免同意前触发系统录屏授权
    if (this.privacyAgreed) {
      this.startListening();
      this.startTimer();
    }
  }

  aboutToDisappear(): void {
    if (this.timer >= 0) {
      clearInterval(this.timer);
      this.timer = -1;
    }
    streamer.stop();
  }

  private startTimer(): void {
    if (this.timer >= 0) {
      return;
    }
    this.timer = setInterval(() => {
      this.refresh();
    }, 500);
  }

  private onAgree(): void {
    this.privacyAgreed = true;
    this.startListening();
    this.startTimer();
  }

  private exitApp(): void {
    const ctx = this.getUIContext().getHostContext() as common.UIAbilityContext;
    ctx.terminateSelf();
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
      this.message = '等待网页连接 — 请在电脑 Chrome 打开 https://webhdc.com 连接本机';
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
      this.message = '等待网页连接 — 请在电脑 Chrome 打开 https://webhdc.com 连接本机';
    }
  }

  @Builder
  private privacyGate() {
    Column({ space: 12 }) {
      Text('隐私政策')
        .fontSize(22)
        .fontWeight(FontWeight.Bold)

      Text('使用前请阅读并同意隐私政策')
        .fontSize(14)
        .fontColor('#666666')

      Scroll() {
        Text(PRIVACY_TEXT)
          .fontSize(13)
          .fontColor('#333333')
          .lineHeight(21)
          .textAlign(TextAlign.Start)
      }
      .width('100%')
      .layoutWeight(1)
      .padding(14)
      .backgroundColor('#f5f6fa')
      .borderRadius(12)
      .scrollBar(BarState.Auto)

      Text('完整版：https://webhdc.com/privacy')
        .fontSize(12)
        .fontColor('#888888')
        .copyOption(CopyOptions.LocalDevice)

      Row({ space: 12 }) {
        Button('不同意并退出')
          .layoutWeight(1)
          .backgroundColor('#eef0f5')
          .fontColor('#333333')
          .onClick(() => {
            this.exitApp();
          })

        Button('同意并继续')
          .layoutWeight(1)
          .onClick(() => {
            this.onAgree();
          })
      }
      .width('100%')
    }
    .width('100%')
    .height('100%')
    .padding(24)
    .justifyContent(FlexAlign.Center)
  }

  build() {
    Column() {
      if (!this.privacyAgreed) {
        this.privacyGate()
      } else {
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
        .layoutWeight(1)
        .padding(24)
        .justifyContent(FlexAlign.Center)
      }
    }
    .width('100%')
    .height('100%')
  }
}
