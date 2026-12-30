# 上架华为应用市场（AppGallery）— WebHDC 投屏

> 目标应用：`com.webhdc.cast`（应用名 **WebHDC 投屏**）
> 网页端 `webhdc.com` 是网站，不需要上架；只有投屏组件需要。

## 0. 现状（工程侧已就绪）

| 项 | 状态 |
|---|---|
| 应用名 / 包名 / 版本 | `WebHDC 投屏` / `com.webhdc.cast` / 1.0.0 (1000000) |
| 图标 | `entry/src/main/resources/base/media/app_icon.png`（512×512，已替换原 64×64 占位）；商店用图 `store/icon-512.png`、`store/icon-216.png` |
| 隐私合规 | 首启隐私政策弹窗（同意前不启动监听、不触发录屏授权）；不同意可退出；同意状态持久化；隐私政策页 https://webhdc.com/privacy |
| 应用内引导 | 状态页提示「请在电脑 Chrome 打开 https://webhdc.com 连接本机」 |
| 权限 | 未申请任何静态权限（无 INTERNET），属「单机应用」；录屏由系统弹窗授权 |
| 可独立运行 | 打开即见「隐私政策 → 状态页（开始监听/停止/分辨率/状态/帧率/已发送/错误码）」 |
| 发布包 | `./build.sh release` → `build/outputs/default/cast-app-default-signed.app`（复制到 `dist/webhdc-cast-release.app`） |
| 未签名包 | `./build.sh app` → `build/outputs/default/cast-app-default-unsigned.app` |
| 待补 | 真机/模拟器截图（≥3 张）；AGC 账号实名、创建应用、发布证书/Profile、上传包与信息、提交审核 |

## 1. AGC 信息草稿（可直接复制）

- **应用名称**：WebHDC 投屏
- **一句话简介**（≤30 字）：把鸿蒙手机屏幕实时投屏到电脑浏览器（配合 webhdc.com）
- **应用分类**：工具 > 其他 / 效率（免费，无内购、无广告）
- **支持设备**：手机、平板（`module.json5` 已声明 phone / tablet）
- **包名**：`com.webhdc.cast` · **版本**：1.0.0（versionCode 1000000）
- **隐私政策 URL**：<https://webhdc.com/privacy>
- **应用简介（短）**：
  > WebHDC 投屏是 WebHDC（https://webhdc.com）的配套组件：用 USB 连接电脑后在 Chrome / Edge 里实时查看手机屏幕，支持点击、拖动、返回等操作。纯本地通信、无网络权限、不收集任何数据。
- **应用介绍（长）**：

  > WebHDC 投屏是网页调试工具 WebHDC（https://webhdc.com）的投屏组件。在电脑 Chrome 或 Edge 浏览器打开 webhdc.com，通过 USB 数据线连接手机后，即可在网页里实时查看手机屏幕，并进行点击、返回、Home 等触控操作。
  >
  > 使用方法：
  > 1. 手机安装本应用并打开，阅读并同意隐私政策；
  > 2. 用 USB 数据线连接电脑，在电脑 Chrome / Edge 打开 https://webhdc.com；
  > 3. 在网页「投屏」面板点击「开始投屏」，手机弹出系统录屏授权后点「允许」，即可在网页中看到手机画面。
  >
  > 特点：
  > - 纯本地 USB 通信：应用未申请网络权限，无法联网；
  > - 不收集、不存储、不上传任何个人信息，无第三方 SDK、无广告、无统计；
  > - 屏幕画面仅在内存中编码为 H.264 视频流，不保存到文件；
  > - 进入「投屏」页面时自动推送并安装本组件（网页端旧方式），也可从应用市场直接安装；
  > - 完全免费，无需注册。

- **标签/关键词**：鸿蒙、投屏、调试、HDC、WebUSB、屏幕镜像、开发者工具

## 2. AGC 表单填写建议（隐私与权限）

| AGC 表单项 | 填写建议 |
|---|---|
| 是否收集用户数据 | 否（不收集、不共享、不存储） |
| 隐私标签 / 数据安全 | 全部选「不收集」；无账户、无位置、无通讯录、无应用列表 |
| 是否联网 | 否（未申请网络权限；单机应用） |
| 权限声明 | 无静态权限（`module.json5` 无 requestPermissions）；屏幕录制由系统弹窗授权 |
| 第三方 SDK 清单 | 无 |
| 是否含广告 | 否 |
| 整改/备案 | 先按「单机应用」申报（不联网、不通过公网提供服务，按华为文档可免 APP 备案）；若审核要求补 APP 备案，见 README 流程（云厂商代备案，平台勾「鸿蒙」） |

## 3. 权限使用场景说明（屏幕录制）

- **用途**：把本机屏幕画面采集成 H.264 视频流，通过 USB 本地通道（`localabstract:webhdc_cast`）发送给已授权的电脑端网页（https://webhdc.com）显示。
- **触发时机**：用户在本应用点击「开始监听」（或电脑网页发起）后，由系统弹出录屏授权；用户拒绝则无法采集，点击「停止」可随时终止。
- **数据去向**：仅本机内存 → USB → 电脑浏览器；不落盘、不上传服务器、不分享给第三方。
- **演示视频脚本（约 20 秒，建议按此录屏上传）**：
  1. 0–3s：手机桌面打开「WebHDC 投屏」→ 显示隐私政策弹窗 → 点「同意并继续」；
  2. 3–8s：电脑 Chrome 打开 https://webhdc.com → 点「选择设备」→ 选中 HDC 设备并授权；
  3. 8–14s：网页进入「投屏」→ 点「开始投屏」→ 手机弹出系统录屏授权 → 点「允许」→ 网页出现手机画面；
  4. 14–20s：在网页上点击画面/返回，手机界面跟随操作 → 点「停止」结束。

## 4. 审核备注 / 测试说明（填在 AGC「审核备注」或「测试说明」）

```
测试说明：
本应用是网页端调试工具 WebHDC 的投屏组件，需配合电脑 Chrome/Edge 浏览器访问 https://webhdc.com 并通过 USB 数据线连接手机使用；手机端无法独立完成投屏。

审核步骤（需电脑 + USB 数据线）：
1. 手机安装本应用并打开，阅读并同意隐私政策；
2. 电脑 Chrome/Edge 打开 https://webhdc.com（WebUSB），USB 连接手机并开启 USB 调试；
3. 网页点「选择设备」→ 选中 HDC 设备并授权；
4. 网页左侧进入「投屏」→ 点「开始投屏」→ 手机弹出录屏授权点「允许」即可看到手机画面。

如不方便连接电脑，应用自身也有可独立运行的状态页：点「开始监听」后系统弹出录屏授权，允许后显示「等待网页连接 — 请在电脑 Chrome 打开 https://webhdc.com 连接本机」即表示录屏通道就绪。

其他说明：
- 应用未申请网络权限（纯本地 USB 通信），属单机应用；
- 不收集、不存储、不上传任何个人信息，无第三方 SDK、无广告；
- 隐私政策：https://webhdc.com/privacy
- 演示视频：<上传后填链接/附件>
```

## 5. 商店截图清单（需真机或模拟器，目前未拍）

| # | 画面 | 说明 |
|---|---|---|
| 1 | 首启隐私政策弹窗 | 展示「隐私政策」弹窗与「同意并继续 / 不同意并退出」 |
| 2 | 主状态页 | 显示「开始监听 / 停止 / 分辨率 / 状态 / 帧率」与 `https://webhdc.com` 引导 |
| 3 | 投屏中状态 | 状态=推流中，帧率/已发送有数值（需电脑网页发起投屏） |
| 4（可选） | 电脑网页投屏画面 | 展示实际效果（商店截图以手机端为主） |

- 尺寸建议：1080×1920（或按 AGC 提示），PNG/JPG，手机截图 ≥3 张。
- 拿到真机后安装 & 截屏步骤：
  1. 真机开启开发者模式 + USB 调试；
  2. `./build.sh agc`（需要 `signing/app.*` 调试证书/Profile，且 Profile 里登记了该设备 UDID）；
  3. `hdc install -r entry/build/default/outputs/default/entry-default-signed.hap`；
  4. 在手机上打开应用逐屏截图（手机自带截屏，或 `hdc shell snapshot_display -f /data/local/tmp/s.jpeg` + `hdc file recv`）。
- 无真机时：DevEco 模拟器安装调试包后截屏亦可（但投屏功能需要真实摄像头/录屏授权，模拟器可能不支持，至少拍到 1、2 两屏）。

## 6. 用户待办（AGC 网页操作）

1. 注册并实名华为开发者账号（个人或企业）；
2. AGC 创建 HarmonyOS 应用：包名 `com.webhdc.cast`、应用名「WebHDC 投屏」；
3. 「证书、APP ID 与 Profile」→ 生成密钥对/CSR（可本地 `hap-sign-tool generate-keypair/generate-csr`）→ 申请 **发布证书**（下载 `.cer`）→ 申请 **发布 Profile**（下载 `.p7b`）；
4. 把三个文件放本地 `cast-app/signing/`：`release.p12`（含私钥）、`release.cer`、`release.p7b`；口令写入 `signing/passwords.env`：

   ```bash
   REL_ALIAS=webhdc-cast
   REL_STORE_PASS='...'
   REL_KEY_PASS='...'
   ```
5. 告诉我一声 → 我执行 `cd cast-app && ./build.sh release` 出 `dist/webhdc-cast-release.app` 并校验；
6. AGC 上传 `.app`、填应用信息（见 §1）、隐私标签（见 §2）、权限场景说明（§3）、审核备注（§4）、截图（§5 补齐后）；
7. 提交审核（一般 1–3 个工作日；被打回按原因补材料）。通过后把网页「下载 APP」链接换成应用市场地址/二维码。

## 7. 容易被打回的点

- 提交了调试签名的包（`debug bundle can only be installed in developer mode`）→ 必须发布证书 + 发布 Profile 签的 `.app`；
- 隐私弹窗在同意前就触发录屏授权或申请权限 → 已修（`privacyAgreed` 门控 + 同意后才 `startListening`）；
- 未填写审核备注，审核员只拿手机测不出投屏功能 → 按 §4 写清楚并附演示视频；
- 应用截图与描述不符，或截图过少 → 补齐 §5；
- 若要求 APP 备案：按「单机应用」说明无网络权限；若仍被要求，去云厂商做 APP 备案（主体需与开发者账号一致）。
