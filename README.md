# WebHDC Online · 浏览器直连鸿蒙设备

直接体验：[链接](https://webhdc.com)

纯前端的 HarmonyOS / OpenHarmony 调试工具：基于 `@webhdc/core`（HDC-over-WebUSB 客户端）+ `xterm.js`。
不用装 `hdc`，Chrome/Edge 打开网页、插上手机、点一下授权就能用。

- 在线版：https://webhdc.com （Cloudflare Worker；`www.webhdc.com` 同站）
- 备用：https://webhdc.dean-sinaean.workers.dev （workers.dev）、https://tux-dot-fan.github.io/webhdc-online/ （GitHub Pages）
- 仓库：https://github.com/tux-dot-fan/webhdc-online
- 也可下载单文件 HTML 直接打开：`dist/webhdc.html`（自行 `npm run build:single` 生成）
- 功能对齐了上游 demo（`yearsyan/webhdc` 的 `apps/demo`）并做了增强

## 功能（左侧功能导航 8 项 + 右侧内容区，底部可收起日志抽屉；hash 路由 `#/terminal #/files #/transfer #/sysmon #/mirror #/screenshot #/apps #/devtools`，快捷键 Alt+1..8）

**界面**
- 明暗双主题：顶栏太阳/月亮按钮切换（默认跟随系统 prefers-color-scheme），浅色参考 Tango（app.tangoapp.dev）的近白底 + 白色卡片 + 蓝紫强调色；终端配色随主题在 GitHub Dark / GitHub Light 间自动切换（手动选过终端配色后不再覆盖）
- 可拖拽分栏：左侧导航宽度、底部日志高度都能拖动调整（分隔条悬停/拖动高亮，键盘方向键可微调），尺寸记在 localStorage
- 侧栏可收起为 68px 图标栏、日志可收起为 40px 标题条；≤1040px 侧栏自动图标化，≤760px 变顶部横向功能条

**终端**（`#/terminal`）
- 两种模式：**交互**（真 PTY shell，`openShell`，退格/Ctrl-C/箭头/颜色）与 **命令**（一次性 `exec`，输入框 + ↑↓ 历史）
- 11 套配色方案（GitHub Dark / GitHub Light / Dracula / One Dark / Solarized Dark & Light / Nord / Gruvbox Dark / Monokai / Tokyo Night / Catppuccin Mocha），记在 localStorage
- 连接后自动向设备 shell 注入 `TERM=xterm-256color COLORTERM=truecolor`，让 `ls`/`grep`/`vi`/`top` 出颜色；支持 256 色 / truecolor

**AI 助手**（终端工具栏「AI 助手」按钮 → 弹窗）
- 支持两类接口、填 Key 即用：**OpenAI 兼容**（`/chat/completions`）与 **Anthropic 兼容**（`/messages`，带 `anthropic-dangerous-direct-browser-access`）；内置预设：OpenAI / Anthropic / DeepSeek / Moonshot / 智谱 / 通义千问 / SiliconFlow / OpenRouter / Ollama 本地 / 自定义
- 流式输出（SSE）、极简 Markdown（代码块/行内代码/粗体）；配置保存在 localStorage（`webhdc.ai.v1`），浏览器直连 Base URL（需接口允许 CORS）；报错信息里的 API Key 自动脱敏
- 勾选项：**连续会话**（多轮上下文，关闭则每次单轮）、**允许执行设备命令**（工具 `device_exec` → `client.exec`，最多 6 轮工具循环）、**回传工具执行结果**（关闭时只执行不把输出交给模型，本轮结束）
- 工具调用在对话里以可折叠卡片显示命令与输出；运行中可点「停止」中断（AbortController）；切到工具时会自动清掉空气泡、错误提示与红色状态

**文件**（`#/files`）
- 面包屑导航 + 上级/刷新；点文件夹整行即进入，文件单击选中、双击下载
- 名称/大小/修改时间/权限四列可排序（文件夹恒在前）；目录内即时筛选
- 上传（按钮多选或拖拽）、下载（流式 `receiveFile`）、重命名、删除、新建文件夹
- 兼容 HarmonyOS 与 Android 两种 `ls -l` 时间格式；远程路径统一 POSIX 单引号转义

**传输**（`#/transfer`）
- 指定远端路径的单文件上传 / 下载（带进度条与状态）

**系统监控**（`#/sysmon`）
- 类 Linux System Monitor：每 1s（可选 1/2/5s）单次 `exec` 采集 `/proc` + `/sys`，实时曲线（最近 60 个采样点）
- 处理器：总利用率 + 每核利用率/频率（`/proc/stat`、`cpufreq/scaling_cur_freq`）、loadavg、平均/最低/最高频率
- 内存：已用/可用/缓存/缓冲/Swap（`/proc/meminfo`）
- 存储 I/O：读写速率 + 各块设备累计（`/proc/diskstats`，按 512B sector 差分）
- 网络：各接口下行/上行速率与累计（`/proc/net/dev`）
- 温度：`/sys/class/thermal/thermal_zone*` 按温度排序（≥45°C 橙、≥60°C 红）
- 电源：电量/状态/电流/电压/电池温度/功率（`/sys/class/power_supply`，功率优先取 `power_now`，否则 `|电流×电压|`）
- GPU / NPU / 调频：`/sys/class/devfreq/*` 的当前/最高频率与 load，附加探测 `/sys/kernel/debug/gpu_utilization` 等；HarmonyOS 上这些节点通常仅 root 可读，读不到会显示说明
- 「暂停」「诊断数据源」按钮；只在监视器页可见时轮询，切走/隐藏标签页/断开自动停采

**投屏**（`#/mirror`）
- 设备端组件 `cast-app/`（独立 HarmonyOS 工程，包名 `com.webhdc.cast`，`libcast.so` NAPI）：`AVScreenCapture`（surface 模式）→ `OH_VideoEncoder` H.264（CBR 6 Mbps / 30 fps / 2s 关键帧）→ unix abstract socket `webhdc_cast`
- 协议：20 字节头（`WHDC` + ver + codec + width + height + rotation）；帧包 `[be32 payloadLen][u8 flags][be64 ptsUs][Annex-B ES]`，flags bit0=SPS/PPS、bit1=关键帧
- 浏览器：`aa start -b com.webhdc.cast -a EntryAbility` → `forward('localabstract:webhdc_cast')` → 解析 SPS 构造 `avc1.PPCCLL` → WebCodecs `VideoDecoder`（`annexb`）解码到 canvas；未安装组件时自动下载 `./webhdc-cast.hap` → `sendFile` → `bm install -p`
- 触控：点击/拖动 → `uitest uiInput click|swipe`，返回/Home → `uitest uiInput keyEvent`；状态条显示 fps / 分辨率 / 码率 / 帧数
- 限制与前提：手机每次开始投屏会弹系统录屏授权（点「允许」）；HAP 是 jarsigner 自签名调试包，正式 HarmonyOS 设备可能拒绝安装（被拒时需用 DevEco 自动签名 / AGC 调试证书重打）；分辨率固定为短边 720，暂不处理横竖屏旋转
- 构建：`cd cast-app && ./build.sh`（构建 + jarsigner 自签并把 HAP 同步到 `docs/` 与 `public/`）；`./build.sh agc` 用 AGC 调试证书/Profile 走 `hap-sign-tool` 签名（hdc 可装到已登记 UDID 的设备）；`./build.sh release` 用发布证书签出上架用 `.app`（材料放本地 `cast-app/signing/release.*`，**不入库**，见 `cast-app/SIGNING.md` 与上架说明 `cast-app/STORE.md`）

**截图**（`#/screenshot`）
- `snapshot_display` 截屏 → 拉回浏览器预览 → 下载；自动清理设备临时文件

**应用**（`#/apps`）
- HAP 安装：上传 `.hap` → `bm install -p` → 可选自动删除远端安装包，带步骤日志
- 已安装应用：`bm dump -a` 列表 + 包名过滤、`bm dump -n` 详情（版本/versionCode/minCompatible + 原始输出）、`bm uninstall [-k] -n` 卸载（可保留数据）

**WebView 调试**（`#/devtools`）
- `cat /proc/net/unix | grep devtools` 发现调试 socket → `client.forward('localabstract:…')` 虚拟映射 → 读取 `/json/list` → 内嵌匹配版本的官方 Chrome DevTools frontend
- iframe 里的 `window.WebSocket` 由 `MessageChannel` shim 接管，父窗口在 WebSocket wire protocol 与 HDC 双向流之间转发 CDP；支持多 target 切换、全屏、bridge 状态显示
- 注意：**必须通过 http(s) 打开**（GitHub Pages 或 `npm run dev`；`file://` 下 iframe 跨源拿不到 bridge），且需要能访问 `chrome-devtools-frontend.appspot.com`

**设备信息浮层**：点顶栏状态胶囊展开，显示握手信息 + `param get` 读取型号/系统版本/API/ABI 等

## 本地运行

```bash
npm install              # postinstall 会自动给 @webhdc/core 打补丁（见下）
npm run dev              # https://localhost:5173
npm run build            # dist/（index.html + assets/ + devtools-frame.html）
npm run build:single     # 额外产出 dist/webhdc.html（JS/CSS 内联）并同步 docs/（GitHub Pages）
npm run preview

# Cloudflare Worker（静态资源托管 docs/）
npm run cf:dev           # 本地 workerd 预览 http://127.0.0.1:8787
npm run cf:deploy        # 部署（改完 docs/ 后重新跑一遍即可更新线上）
```

## 部署

同一份 `docs/` 产物有两处线上：

- **Cloudflare Worker（主站）**：https://webhdc.com （`wrangler.jsonc` + `worker/index.ts`）
  - Workers Static Assets 绑定 `ASSETS` → `docs/`，`run_worker_first: true` 让请求先过 Worker；
    Worker 做：http→https 301、GET/HEAD 白名单（其余 405）、安全头（`x-content-type-options`、
    `referrer-policy`）、缓存策略（`/`、`index.html`、`devtools-frame` 为 `no-cache`，
    `.hap` 10 分钟，图标 1 天）和 `/__health` 探活。
  - 域名：`webhdc.com` 的 DNS 已托管在 Cloudflare（zone id `240be970e5e77dd69554c0b516946613`，
    NS `eva.ns.cloudflare.com` / `fattouche.ns.cloudflare.com`），通过 Worker **Routes**
    `webhdc.com/*` 与 `www.webhdc.com/*` 指向该 Worker（自动签发 Universal SSL）。
  - `npm run cf:deploy` 会同时上传 `worker/index.ts` 和 `docs/` 下 7 个资源
    （`index.html`、`webhdc-cast.hap`、`devtools-frame.html`、favicon 等）。
  - `worker/worker-configuration.d.ts` 由 `npm run cf:types` 生成（只含 `Env` 绑定，不含运行时大类型）。
  - `workers_dev: true` 保留 https://webhdc.dean-sinaean.workers.dev 作为备用入口
    （注意 `*.workers.dev` 在中国大陆通常无法直连）。
- **GitHub Pages（备用）**：https://tux-dot-fan.github.io/webhdc-online/ （`docs/` 目录直接托管；`docs/CNAME` 仍保留）

## 使用

1. 手机：开启「USB 调试 / HDC 调试」，插线，解锁屏幕。
2. 网页：点「选择设备」→ 选鸿蒙设备 → 手机弹窗点「允许」。
3. 各标签页按需使用；WebView 调试需应用侧开启 `setWebContentsDebuggingEnabled(true)` 并保持页面运行。

详细步骤、功能说明与 10 条常见问题见 **https://webhdc.com/guide**（应用侧栏底部「使用指南」也有入口）；隐私政策见 **https://webhdc.com/privacy**（网站与「WebHDC 投屏」应用共用）。

## 登录 / 积分 / 支付（Worker API）

参照 WebADB.online 的《登录与支付接入手册》（`docs/auth-and-payments.md`）在同一个 Worker 里实现了：

- **认证**：邮箱 6 位验证码注册（PBKDF2 密码哈希，10 分钟验证码 + 60s 冷却 + 5 次错误上限）、邮箱密码登录、Google Identity Services 登录（后端用 `oauth2.googleapis.com/tokeninfo` 校验 `id_token` 的 aud/email_verified，不需要 Client Secret）、`webhdc_session` Cookie（30 天，HttpOnly/Secure/SameSite=Lax）
- **管理后台**：`/admin`（独立 `admin.html`，`X-Robots-Tag: noindex` + robots 屏蔽）；首次访问设置管理密码，之后分区保存：模型服务（upstreamUrl/upstreamApiKey/model）、Google 登录（googleClientId）、积分规则（freeCredits/creditsPerPurchase）、支付（Stripe secret/price/webhook secret/外部链接兜底）、用户统计、手动充值
- **积分与云端模型**：`/api/agent`（OpenAI 兼容代理，`X-Agent-Client-Id` header，按次扣 1 积分，一次提问的工具后续轮 `charge:false` 不重复扣；新 clientId 首次送 `freeCredits` 积分）、`/api/agent/credits`、`/api/agent/pricing`（公开的积分/价格信息）、`/api/agent/checkout`（Stripe Checkout：**默认动态价格** `price_data`，用 `/admin` 的「每份价格 + 币种 + 每次购买积分」即时生成订单，无需预建 Price；若填了 Price ID 则优先用固定 Price；带 Adaptive Pricing + locale 映射 + 不支持时自动回退）、`/api/agent/webhook`（校验 `stripe-signature`，300s 容差，按 `event.id` 去重后按 `metadata.clientId` 入账，优先用下单时写入的 `metadata.credits` 数量）
- **前端**：顶栏「登录」按钮 → 未登录打开登录/注册弹窗（tab、验证码倒计时、两次密码一致校验、Google 按钮，支持 `?login=1&next=/account` 登录后跳转）；已登录则是下拉菜单（个人中心 → `/account`、退出登录）。**个人中心是独立页面 `account.html`**（`src/account-page.ts` 经 esbuild 内联，noindex）：头像昵称/邮箱/登录方式/注册时间、剩余积分大号显示 + 刷新、「充值 / 购买积分」（显示 `¥9.90 = 100 积分` 动态价格，Stripe Checkout 新标签打开，成功回跳 `/account?agentCredits=success`）、退出登录；**个人中心支持 8 种语言**（zh-CN / en / ja / ko / ru / es / pt-BR / de，跟随浏览器语言，可下拉切换并存 localStorage `webhdc.lang`）；主页不展示管理后台入口（管理员直接访问 `/admin`）；AI 助手设置新增「WebHDC 云端（积分）」预设（默认）、额度显示 +「购买积分」按钮（Stripe 返回 `?agentCredits=success` 时自动刷新并提示）
- **发信**：走共享邮件网关 `https://mail.webadb.online/v1/send`（`Authorization: Bearer <MAIL_GATEWAY_KEY>`，`siteName: WebHDC`，按 locale 用网关的腾讯云 SES 模板）；网关里已为 `webhdc.com` 创建独立站点 Key（本地备份 `~/.config/webhdc/mail-gateway-key`，**不入库**）
- **存储**：`AGENT_KV`（namespace `webhdc-agent-kv`，id `9fd28d57fa0146e3b6ce0a806f30925d`），key 结构与手册一致（`user:*` / `auth:code:*` / `auth:session:*` / `credits:*` / `admin:config` / `admin:tokenHash` / `stripe:event:*`）
- **部署注意**：KV 绑定在 `wrangler.jsonc`；secret `MAIL_GATEWAY_KEY` 用 `wrangler secret put` 设置（已设）；改完重新 `npm run cf:deploy`。可选 env 默认值：`AGENT_UPSTREAM_URL/AGENT_UPSTREAM_API_KEY/AGENT_MODEL/AGENT_FREE_CREDITS/AGENT_CREDITS_PER_PURCHASE/STRIPE_SECRET_KEY/STRIPE_PRICE_ID/STRIPE_WEBHOOK_SECRET/GOOGLE_CLIENT_ID`（也可全部在 /admin 里配置）
- **上线后待配置**（在 `/admin` 里填）：① 管理密码（首次访问 `/admin` 设置）；② 模型服务：OpenAI 兼容的完整 chat/completions URL + Key + 模型名；③ Google OAuth Client ID（Authorized JavaScript origins 加 `https://webhdc.com`、`https://webhdc.dean-sinaean.workers.dev`、本地）; ④ Stripe：Secret Key、**每份价格 + 币种**（动态价格，默认 9.9 CNY / 100 积分；Price ID 可选，填了则优先用固定 Price）、Webhook Signing Secret（Webhook URL `https://webhdc.com/api/agent/webhook`，事件 `checkout.session.completed`）

## SEO

针对开发者搜索「鸿蒙调试工具 / hdc 网页版 / WebUSB 鸿蒙 / 免装 DevEco 安装 HAP / 鸿蒙投屏」等意图做的静态 SEO：

- `index.html` head：title / description / keywords、canonical（`https://webhdc.com/`）、hreflang、robots、Open Graph / Twitter Card（配图 `/og.png` 1200×630）、JSON-LD `WebSite` + `WebApplication`（含 featureList、offers）
- `public/guide.html` → 线上 `/guide`（clean URL；`/guide.html` 由 Cloudflare 307 到 `/guide`）：静态「使用指南 + 功能一览 + 三步上手 + 同类对比 + 10 条 FAQ」，带 JSON-LD `TechArticle` + `BreadcrumbList` + `HowTo` + `FAQPage`；应用侧栏底部新增「使用指南」链接，`index.html` 的 `softwareHelp` 指向它
- `public/privacy.html` → 线上 `/privacy`：隐私政策（网站 + WebHDC 投屏应用：不收集数据、无网络权限、投屏数据仅本机 USB 传输），JSON-LD `WebPage`；`index.html` 的 `privacyPolicy` 与 guide 页脚均指向它
- `public/robots.txt`（允许抓取，屏蔽 `/devtools-frame.html` 与 `/__health`，声明 Sitemap）、`public/sitemap.xml`（列出 `/`、`/guide`、`/privacy`）
- `devtools-frame.html` 加 `meta robots noindex`（内部 iframe，不进索引）
- IndexNow 校验文件：`public/ab0402b0414cfe88e7d746a5f7f064eb.txt`（Bing / Yandex 等）
- 构建时 `scripts/inline.mjs` 把 `public/{guide.html,robots.txt,sitemap.xml,og.png,<indexnow-key>.txt}` 一起同步到 `docs/`
- 建议在 Google Search Console / Bing Webmaster / 百度搜索资源平台提交 `https://webhdc.com/sitemap.xml`（需账号登录，无法由 CI 代办）

## 硬性要求

- 仅 Chromium 内核（Chrome / Edge）。Firefox / Safari 不支持 WebUSB。
- 必须 HTTPS、`http://localhost`，或 `file://`（仅终端/文件/传输/截图/应用；WebView 调试需要 http(s)）。
- **Linux 需要 udev 规则**，否则 `device.open()` 报 `Access denied`（设备节点默认 `root:root 0664`）：

  ```bash
  sudo tee /etc/udev/rules.d/52-harmonyos-hdc.rules <<'EOF'
  SUBSYSTEM=="usb", ATTR{idVendor}=="12d1", ATTR{idProduct}=="5000", MODE="0664", GROUP="plugdev", TAG+="uaccess"
  EOF
  sudo udevadm control --reload-rules && sudo udevadm trigger --subsystem-match=usb
  ```

  换设备型号时用 `lsusb` 查 `idProduct` 加进去即可。
- WebUSB 只能连**本机** USB：不能用 A 电脑的网页去连 B 电脑的手机（那需要本地桥进程）。
- 连接前停止本机 hdc server（或退出 DevEco Studio），否则 USB 接口被占用。

## 关于 `@webhdc/core` 的补丁

`scripts/patch-webhdc-core.mjs`（挂在 `postinstall`，幂等）修了两个 0.1.5 的问题：

1. **交互式 shell 没回显**：鉴权成功后设备会在 `channelId=0` 上发一包 `CMD_KERNEL_CHANNEL_CLOSE`
   作为「鉴权通道结束」通知；库回了 channel-0 的 close ack，而 hdc 设备端把 channelId 0 的
   close 当成 **ClearOwnTasks(整个会话)**，于是刚 `openShell()` 建好的 shell task 被当场清掉
   （日志里能看到 `发送 HDC 数据`，但永远没有输出）。补丁：channelId 0 的 CHANNEL_CLOSE 不 ack。
2. 相关：`connect()` 后「断开」必须调用 `client.disconnect()`（库没有 `close()`），否则 USB 接口一直被占用。

## 目录结构

```
index.html                     页面骨架（6 个标签页 + 设备浮层）
src/main.ts                    连接 / 终端（shell+exec）/ 文件管理器 / 标签路由
src/panels.ts                  传输 / 截图 / 应用 / WebView 调试 / 设备浮层
src/ctx.ts                     HdcClient 单例 + 日志 + 连接状态广播
src/util.ts                    格式化 / 路径 / 转义工具
src/devtools/                  WebView 调试协议层（从上游 demo 移植）
  discovery.ts http.ts websocket.ts messageBridge.ts frame.ts
devtools-frame.html            iframe 桥接页模板（dev 直接加载；构建时把 frame.ts 内联进去）
scripts/inline.mjs             把 vite 产物内联成单文件 HTML 并同步 docs/
scripts/build-frame.mjs        用 esbuild 打包 frame.ts → dist/docs devtools-frame.html
scripts/build-admin.mjs        用 esbuild 打包 admin.ts → dist/docs admin.html
scripts/build-account.mjs      用 esbuild 打包 account-page.ts → dist/docs account.html
scripts/patch-webhdc-core.mjs  给 @webhdc/core 打补丁（postinstall）
docs/index.html, docs/devtools-frame.html   GitHub Pages 托管产物（也是 Cloudflare Worker 的静态资源）
public/guide.html, privacy.html, robots.txt, sitemap.xml, og.png   SEO/隐私静态资源（构建时同步到 docs/）
public/ab0402b0414cfe88e7d746a5f7f064eb.txt  IndexNow 校验文件
cast-app/STORE.md              上架华为应用市场材料（AGC 文案/隐私表单/审核备注/截图清单/待办）
cast-app/scripts/sign-material.mjs, inject-signing.mjs   hvigor CLI 加密签名材料生成/注入（./build.sh release）
cast-app/store/icon-512.png, icon-216.png   商店用高清图标
wrangler.jsonc                 Cloudflare Worker 配置（name=webhdc, assets=./docs）
worker/index.ts                Worker 入口（/api/* 路由 + /admin + ASSETS 绑定转发 + 安全头/缓存/__health）
worker/api.ts                  /api/auth/* /api/admin/* /api/agent* 路由与处理
worker/lib/auth.ts, config.ts, mail.ts   认证与 KV 存储、管理配置读写、共享邮件网关发信
src/account.ts, credits.ts     顶栏登录弹窗/下拉菜单与 Google GIS、积分 clientId 与购买
account.html + src/account-page.ts   个人中心独立页面（scripts/build-account.mjs → dist/docs account.html，/account）
src/admin.ts + admin.html      /admin 管理后台（scripts/build-admin.mjs 内联构建到 dist/docs/admin.html）
worker/worker-configuration.d.ts  wrangler types 生成的 Env 声明
```

## 已知边界

- 列目录靠解析 `ls -l`，非 POSIX 的极端文件名（含换行）解析不了。
- 终端尺寸变化不会通知远端 PTY（没有 `stty`/SIGWINCH 透传），复杂全屏程序可能错位。
- WebView 调试的 DevTools 静态资源从 `chrome-devtools-frontend.appspot.com` 加载，被墙/离线时不可用。
- `@webhdc/core` 仍是 0.1.x，升级时若 `patch-webhdc-core.mjs` 报「未找到目标代码」，按提示更新补丁位置。
