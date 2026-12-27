# WebHDC Online · 浏览器直连鸿蒙设备（终端 + 文件管理）

纯前端的 HarmonyOS / OpenHarmony 调试工具：基于 `@webhdc/core`（HDC-over-WebUSB 客户端）+ `xterm.js`。
不用装 `hdc`，Chrome/Edge 打开网页、插上手机、点一下授权就能用。

- 在线版（GitHub Pages）：https://tux-dot-fan.github.io/webhdc-online/
- 仓库：https://github.com/tux-dot-fan/webhdc-online
- 也可以直接下载单文件 HTML 双击打开：`dist/webhdc.html`（或自己 `npm run build:single` 生成）

## 功能

**终端**
- 真 PTY 交互式 shell（`openShell`），退格、Ctrl-C、箭头、颜色都正常
- 10 套配色方案：GitHub Dark / Dracula / One Dark / Solarized Dark & Light / Nord / Gruvbox Dark / Monokai / Tokyo Night / Catppuccin Mocha，选择记在 localStorage
- 连接后自动向设备 shell 注入 `TERM=xterm-256color COLORTERM=truecolor`，让 `ls` / `grep` / `vi` / `top` 等会出颜色
- 支持 xterm 256 色 / truecolor 转义序列

**文件管理器**
- 面包屑路径导航 + 上级目录 + 刷新
- 点文件夹整行即可进入；文件单击选中、双击下载
- 列：名称 / 大小 / 修改时间 / 权限（可点表头按名称、大小、时间排序，文件夹永远排前面）
- 当前目录筛选框（按名字即时过滤）
- 上传（按钮多选或拖拽）、下载（流式 `receiveFile`，带进度）、重命名、删除、新建文件夹
- 兼容 HarmonyOS 与 Android 两种 `ls -l` 时间格式；文件名里带空格/引号也安全（远程路径统一 POSIX 单引号转义）

## 本地运行

```bash
npm install              # postinstall 会自动给 @webhdc/core 打补丁（见下）
npm run dev              # https://localhost:5173
npm run build            # 产物 dist/（index.html + assets/）
npm run build:single     # 再产出一个自包含的 dist/webhdc.html（JS/CSS 全内联，可直接双击）
npm run preview
```

## 使用

1. 手机：开启「USB 调试 / HDC 调试」，插线，解锁屏幕。
2. 网页：点「选择设备」→ 选鸿蒙设备 → 手机弹窗点「允许」。
3. 终端页：直接敲命令（`ls` / `ps` / `hilog` 等）。
4. 文件页：点文件夹进入；拖文件进来上传；每行右侧可下载 / 重命名 / 删除。

## 硬性要求

- 仅 Chromium 内核（Chrome / Edge）。Firefox / Safari 不支持 WebUSB。
- 必须 HTTPS、`http://localhost`，或 `file://`（Chrome 把本地文件当成安全上下文）。
- **Linux 需要 udev 规则**，否则 `device.open()` 报 `Access denied`（设备节点默认 `root:root 0664`）：

  ```bash
  sudo tee /etc/udev/rules.d/52-harmonyos-hdc.rules <<'EOF'
  SUBSYSTEM=="usb", ATTR{idVendor}=="12d1", ATTR{idProduct}=="5000", MODE="0664", GROUP="plugdev", TAG+="uaccess"
  EOF
  sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=usb
  ```

  换设备型号时用 `lsusb` 查 `idProduct` 加进去即可。
- WebUSB 只能连**本机** USB：不能用 A 电脑的网页去连 B 电脑的手机（那需要本地桥进程）。

## 关于 `@webhdc/core` 的补丁

`scripts/patch-webhdc-core.mjs`（挂在 `postinstall`，幂等）修了两个 0.1.5 的问题：

1. **交互式 shell 没回显**：鉴权成功后设备会在 `channelId=0` 上发一包 `CMD_KERNEL_CHANNEL_CLOSE`
   作为「鉴权通道结束」通知；库回了 channel-0 的 close ack，而 hdc 设备端把 channelId 0 的
   close 当成 **ClearOwnTasks(整个会话)**，于是刚 `openShell()` 建好的 shell task 被当场清掉
   （日志里能看到 `发送 HDC 数据`，但永远没有输出）。补丁：channelId 0 的 CHANNEL_CLOSE 不 ack。
2. 相关：`connect()` 后「断开」必须调用 `client.disconnect()`（库没有 `close()`），否则 USB 接口一直被占用。

## 目录结构

```
index.html                 页面骨架
src/main.ts                全部逻辑（连接 / 终端 / 文件管理器）
src/style.css              样式
scripts/inline.mjs         把 vite 产物内联成单个 HTML
scripts/patch-webhdc-core.mjs  给 @webhdc/core 打补丁（postinstall）
docs/index.html            单文件构建产物，供 GitHub Pages 直接托管
```

## 已知边界

- 列目录靠解析 `ls -l`，非 POSIX 的极端文件名（含换行）解析不了。
- 终端尺寸变化不会通知远端 PTY（没有 `stty`/SIGWINCH 透传），复杂全屏程序可能错位。
- `@webhdc/core` 仍是 0.1.x，升级时若 `patch-webhdc-core.mjs` 报「未找到目标代码」，按提示更新补丁位置。
