# 签名材料管理（AGC 证书 / Profile / 密钥库）

> 这些文件**不入库**（`cast-app/.gitignore` 已忽略 `signing/`、`*.p12`、`*.cer`、`*.p7b`、`*.csr`、`*.keystore`）。
> 网页（GitHub Pages）部署不需要它们；只有本地出 HAP 时才用到。

## 1. 材料来源（Huawei AGC 网页，无需 DevEco Studio）

| 文件 | 本地放哪 | 从哪来 |
|---|---|---|
| 密钥对 `app.p12` | `cast-app/signing/app.p12` | 本地生成：`hap-sign-tool generate-keypair -keyAlias webhdc-cast -keyAlg ECC -keySize NIST-P-256 -keystoreFile app.p12 ...`，再 `generate-csr` 出 `.csr` |
| 证书 `app.cer` | `cast-app/signing/app.cer` | AGC → 用户与访问 → 证书管理 → 新增证书（调试/发布）→ 上传 CSR → 下载 |
| Profile `app.p7b` | `cast-app/signing/app.p7b` | AGC → 我的项目 → 项目 → HarmonyOS 应用 → HAP Provision Profile 管理 → 添加（选证书 + 设备）→ 下载 |

- 控制台入口：https://developer.huawei.com/consumer/cn/service/josp/agc/index.html
- 官方步骤：https://developer.huawei.com/consumer/cn/doc/agc-help-harmonyos-debugapp-manual-0000001177608893

## 2. 目录约定与权限

```
cast-app/signing/              chmod 700（本地、不入库）
├── app.p12                    chmod 600   私钥（真正机密）
├── app.cer                    chmod 644   证书（公开信息）
├── app.p7b                    chmod 644   Profile（含设备 UDID，别外传）
└── passwords.env              chmod 600   可选，signing/ 已被忽略
```

`passwords.env` 示例（**不要**放进 shell history，用 `read -s` 写入或用编辑器）：

```bash
SIGN_ALIAS=webhdc-cast
SIGN_STORE_PASS='...'
SIGN_KEY_PASS='...'
```

也可直接用环境变量：`SIGN_STORE_PASS=... SIGN_KEY_PASS=... ./build.sh agc`。

## 3. 出包

```bash
cd cast-app && ./build.sh agc     # 调试签名 HAP（hdc 可装到 Profile 里登记的 UDID 设备）→ docs/ public/
./build.sh app                    # 未签名 release .app（检查上架包结构用）
./build.sh release                # 【应用市场】发布证书签名 .app → build/outputs/default/cast-app-default-signed.app + dist/webhdc-cast-release.app
```

`./build.sh`（无参数）仍是 jarsigner 自签调试包，只用于流程自测（正式 HarmonyOS 手机可能拒装）。

### 3.1 上架用发布证书（`./build.sh release`）

| 文件 | 路径 | 说明 |
|---|---|---|
| 发布密钥库 | `signing/release.p12` | 可复用生成 CSR 的那把私钥（keyAlias 一般 `webhdc-cast`） |
| 发布证书 | `signing/release.cer` | AGC「证书管理」里类型选 **发布证书** 下载的 `.cer` |
| 发布 Profile | `signing/release.p7b` | AGC「HAP Provision Profile 管理」里类型选 **发布**（绑定上面的发布证书 + bundleName `com.webhdc.cast`）下载 |
| 口令 | 环境变量或 `signing/passwords.env` | `REL_ALIAS=webhdc-cast`、`REL_STORE_PASS=...`、`REL_KEY_PASS=...` |

调试证书（`app.*`）与发布证书（`release.*`）用途不同：调试包能 `hdc install` 但审不过应用市场；发布包只能走应用市场分发、不能 hdc 安装。

hvigor CLI 要求 `build-profile.json5` 里的口令是 DevEco 同款加密 hex 串（明文会报 `at least 32 characters`）。
`scripts/sign-material.mjs` 会在 `signing/../.signing-work/` 临时生成 hvigor 需要的 `material/{fd,ac,ce}` 加密材料并加密口令，
`scripts/inject-signing.mjs` 把 `signingConfigs` 注入 `build-profile.json5`，构建结束后 `build.sh` 恢复原文件并删除临时目录（`trap` 保证异常也清理）。
因此无需 DevEco Studio GUI 也能出正式的签名 `.app`（已用自建测试证书链验证过整条 `assembleApp → SignApp` 流程）。

`dist/`（发布产物）与 `.signing-work/`（临时材料）已 gitignore。

## 4. 备份与轮换

- 备份：把 `app.p12`、`app.cer`、`app.p7b`、alias、密码存进密码管理器（1Password/Bitwarden）或 `age`/`gpg` 加密压缩包后放云盘。**丢失私钥 = 无法用同一签名升级**，只能换证书。
- 有效期：调试证书/Profile 以 AGC 页面显示为准（通常 1 年）；到期前在 AGC 续/新建，重新下载 `.cer`/`.p7b` 后重签。
- 新增调试设备：在 AGC 设备管理加 UDID → 重新生成 Profile（设备列表在 Profile 里）→ 重新签。
- 只分享产物：给别人装只需发签好的 `.hap`，**不要**把 `signing/` 发给任何人/共享盘。
- 泄露应对：AGC 删除/吊销证书与 Profile → 重新生成密钥对、证书、Profile → 重签。
