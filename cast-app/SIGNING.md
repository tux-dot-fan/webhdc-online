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
cd cast-app && ./build.sh agc     # assembleHap → hap-sign-tool sign-app → verify-app → 同步 docs/ public/
```

`./build.sh`（无参数）仍是 jarsigner 自签调试包，只用于流程自测（正式 HarmonyOS 手机可能拒装）。

## 4. 备份与轮换

- 备份：把 `app.p12`、`app.cer`、`app.p7b`、alias、密码存进密码管理器（1Password/Bitwarden）或 `age`/`gpg` 加密压缩包后放云盘。**丢失私钥 = 无法用同一签名升级**，只能换证书。
- 有效期：调试证书/Profile 以 AGC 页面显示为准（通常 1 年）；到期前在 AGC 续/新建，重新下载 `.cer`/`.p7b` 后重签。
- 新增调试设备：在 AGC 设备管理加 UDID → 重新生成 Profile（设备列表在 Profile 里）→ 重新签。
- 只分享产物：给别人装只需发签好的 `.hap`，**不要**把 `signing/` 发给任何人/共享盘。
- 泄露应对：AGC 删除/吊销证书与 Profile → 重新生成密钥对、证书、Profile → 重签。
