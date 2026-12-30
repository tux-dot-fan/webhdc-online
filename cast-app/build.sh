#!/usr/bin/env bash
# Build + sign the WebHDC Cast package (HarmonyOS CLI, no DevEco Studio).
#   ./build.sh            # assembleHap + jarsigner（自签调试）+ 同步 hap 到 ../docs 与 ../public
#   ./build.sh unsigned   # 只构建 HAP，不签名
#   ./build.sh agc        # assembleHap + hap-sign-tool（AGC 调试证书/Profile，材料放 signing/app.*）
#   ./build.sh app        # assembleApp（release .app，未签名；用于检查上架包结构）
#   ./build.sh release    # assembleApp + 发布证书签名 → build/outputs/default/cast-app-default-signed.app（上架用）
#                         # 材料：signing/release.p12 .cer .p7b；口令：REL_STORE_PASS / REL_KEY_PASS / REL_ALIAS
#   ./build.sh clean
set -euo pipefail

TOOLCHAIN_DIR=${TOOLCHAIN_DIR:-/home/dean/Code/harmony-sdk}
HVIGOR_BIN="$TOOLCHAIN_DIR/hvigor/hvigor/bin/hvigorw"
SDK_DIR="$TOOLCHAIN_DIR/ohpm/command-line-tools/sdk/default/openharmony"
PROJECT_DIR="$(cd "$(dirname "$0")" && pwd)"
WEB_ROOT="$(cd "$PROJECT_DIR/.." && pwd)"
KEYSTORE="$PROJECT_DIR/webhdc-debug.jks"
KEY_ALIAS="webhdc-cast"
KEY_PASS="openharmony-openharmony-oh-12345678"
HAP_SIGN_TOOL="$SDK_DIR/toolchains/lib/hap-sign-tool.jar"

# 签名材料目录（已在 .gitignore 里，绝不入库）
#   signing/app.p12  signing/app.cer  signing/app.p7b        —— AGC 调试证书/Profile（./build.sh agc）
#   signing/release.p12 .cer .p7b                            —— AGC 发布证书/Profile（./build.sh release，上架用）
# 口令来源（按优先级）：环境变量，或 signing/passwords.env
SIGN_DIR="$PROJECT_DIR/signing"


export DEVECO_SDK_HOME="$SDK_DIR"
export NODE_HOME=${NODE_HOME:-/home/dean/.hermes/node}
export PATH="$NODE_HOME/bin:$PATH"
if [[ -z "${JAVA_HOME:-}" ]]; then
  for candidate in "$TOOLCHAIN_DIR/java/jdk8u252" /usr/lib/jvm/java-17-openjdk-amd64 /usr/lib/jvm/java-17-openjdk /usr/lib/jvm/java-8-openjdk-amd64; do
    if [[ -x "$candidate/bin/java" ]]; then export JAVA_HOME="$candidate"; break; fi
  done
fi
export PATH="$JAVA_HOME/bin:$PATH"

log() { printf '\033[1;34m[cast]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[cast]\033[0m %s\n' "$*" >&2; exit 1; }

ensure_keystore() {
  [[ -f "$KEYSTORE" ]] && return
  log "生成调试 keystore $KEYSTORE"
  "$JAVA_HOME/bin/keytool" -genkeypair \
    -alias "$KEY_ALIAS" -keyalg EC -keysize 256 -storetype PKCS12 \
    -keystore "$KEYSTORE" -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
    -dname "CN=webhdc-cast,O=webhdc,C=CN" -validity 3650 >/dev/null 2>&1 \
    || die "keytool 生成 keystore 失败"
}

ACTION=${1:-build}
case "$ACTION" in
  clean)
    rm -rf "$PROJECT_DIR/entry/build" "$PROJECT_DIR/build" "$PROJECT_DIR/oh_modules" "$PROJECT_DIR/entry/oh_modules" "$PROJECT_DIR/.hvigor-cache" "$PROJECT_DIR/.signing-work"
    log "cleaned"
    exit 0
    ;;
esac

[[ -x "$HVIGOR_BIN" ]] || die "hvigorw not found at $HVIGOR_BIN"
[[ -d "$SDK_DIR/native" ]] || die "SDK native not found at $SDK_DIR/native"

# node_modules/@ohos 指向 SDK 里的 hvigor（git 不跟踪软链）
if [[ ! -e "$PROJECT_DIR/node_modules/@ohos/hvigor" ]]; then
  mkdir -p "$PROJECT_DIR/node_modules/@ohos"
  ln -sfn "$TOOLCHAIN_DIR/hvigor/hvigor/hvigor" "$PROJECT_DIR/node_modules/@ohos/hvigor"
  ln -sfn "$TOOLCHAIN_DIR/hvigor/hvigor/hvigor-ohos-plugin" "$PROJECT_DIR/node_modules/@ohos/hvigor-ohos-plugin"
fi

cd "$PROJECT_DIR"

# ---------- 应用市场发布包（.app） ----------
if [[ "$ACTION" == "app" || "$ACTION" == "release" ]]; then
  if [[ -f "$SIGN_DIR/passwords.env" ]]; then
    # shellcheck disable=SC1091
    source "$SIGN_DIR/passwords.env"
  fi

  if [[ "$ACTION" == "release" ]]; then
    STORE="$SIGN_DIR/release.p12"
    CERT="$SIGN_DIR/release.cer"
    PROFILE="$SIGN_DIR/release.p7b"
    [[ -f "$STORE" ]] || die "缺少 $STORE（AGC 发布证书密钥库 .p12，放本地 signing/，不入库）"
    [[ -f "$CERT" ]] || die "缺少 $CERT（AGC 发布证书 .cer）"
    [[ -f "$PROFILE" ]] || die "缺少 $PROFILE（AGC 发布 Profile .p7b）"
    : "${REL_ALIAS:=webhdc-cast}"
    : "${REL_STORE_PASS:?需要 REL_STORE_PASS（发布证书密钥库口令，环境变量或 signing/passwords.env）}"
    : "${REL_KEY_PASS:=$REL_STORE_PASS}"

    WORK="$PROJECT_DIR/.signing-work"
    rm -rf "$WORK"
    mkdir -p "$WORK"
    BP_ORIG="$WORK/build-profile.json5.orig"
    cp "$PROJECT_DIR/build-profile.json5" "$BP_ORIG"
    cleanup() {
      cp -f "$BP_ORIG" "$PROJECT_DIR/build-profile.json5" 2>/dev/null || true
      rm -rf "$WORK"
    }
    trap cleanup EXIT

    log "生成 hvigor 加密签名材料（signing/release.* → $WORK）"
    node "$PROJECT_DIR/scripts/sign-material.mjs" \
      --workdir "$WORK" --store "$STORE" --cert "$CERT" --profile "$PROFILE" \
      --store-pass "$REL_STORE_PASS" --key-pass "$REL_KEY_PASS" > "$WORK/sign-material.json"
    node "$PROJECT_DIR/scripts/inject-signing.mjs" "$WORK/sign-material.json" "$PROJECT_DIR/build-profile.json5" "$REL_ALIAS"
  fi

  log "assembleApp --mode project -p product=default -p buildMode=release"
  "$HVIGOR_BIN" assembleApp --mode project -p product=default -p buildMode=release

  if [[ "$ACTION" == "release" ]]; then
    OUT_APP="$PROJECT_DIR/build/outputs/default/cast-app-default-signed.app"
    [[ -f "$OUT_APP" ]] || die "签名失败：未产出 $OUT_APP"
    mkdir -p "$PROJECT_DIR/dist"
    cp "$OUT_APP" "$PROJECT_DIR/dist/webhdc-cast-release.app"
    cleanup
    trap - EXIT
    log "✅ signed .app（上架用）: $OUT_APP ($(stat -c%s "$OUT_APP") bytes)"
    log "已复制到 dist/webhdc-cast-release.app"
  else
    OUT_APP="$PROJECT_DIR/build/outputs/default/cast-app-default-unsigned.app"
    [[ -f "$OUT_APP" ]] || die "未产出 $OUT_APP"
    log "✅ unsigned .app: $OUT_APP ($(stat -c%s "$OUT_APP") bytes)"
  fi
  exit 0
fi

# ---------- HAP（网页下载 / hdc 推送安装用） ----------
log "assembleHap --mode module -p product=default"
"$HVIGOR_BIN" assembleHap --mode module -p product=default
HAP="$PROJECT_DIR/entry/build/default/outputs/default/entry-default-unsigned.hap"
[[ -f "$HAP" ]] || die "build finished but $HAP not found"
log "✅ unsigned: $HAP ($(stat -c%s "$HAP") bytes)"

if [[ "$ACTION" == "unsigned" ]]; then
  exit 0
fi

SIGNED="$PROJECT_DIR/entry/build/default/outputs/default/entry-default-signed.hap"

if [[ "$ACTION" == "agc" ]]; then
  # ---------- AGC 调试签名（hap-sign-tool，调试证书 + Profile，可用 hdc install 到已登记 UDID 的设备） ----------
  STORE="$SIGN_DIR/app.p12"
  CERT="$SIGN_DIR/app.cer"
  PROFILE="$SIGN_DIR/app.p7b"
  [[ -f "$STORE" ]] || die "缺少 $STORE（AGC 密钥库，放本地 signing/，不入库）"
  [[ -f "$CERT" ]] || die "缺少 $CERT（AGC 下载的调试证书）"
  [[ -f "$PROFILE" ]] || die "缺少 $PROFILE（AGC 下载的调试 Profile）"
  [[ -f "$HAP_SIGN_TOOL" ]] || die "找不到 hap-sign-tool.jar：$HAP_SIGN_TOOL"
  if [[ -f "$SIGN_DIR/passwords.env" ]]; then
    # shellcheck disable=SC1091
    source "$SIGN_DIR/passwords.env"
  fi
  : "${SIGN_ALIAS:=webhdc-cast}"
  : "${SIGN_STORE_PASS:?需要 SIGN_STORE_PASS（环境变量或 signing/passwords.env）}"
  : "${SIGN_KEY_PASS:=$SIGN_STORE_PASS}"
  log "hap-sign-tool sign-app（localSign, alias=$SIGN_ALIAS）"
  "$JAVA_HOME/bin/java" -jar "$HAP_SIGN_TOOL" sign-app \
    -mode localSign -keyAlias "$SIGN_ALIAS" -keyPwd "$SIGN_KEY_PASS" \
    -keystoreFile "$STORE" -keystorePwd "$SIGN_STORE_PASS" \
    -appCertFile "$CERT" -profileFile "$PROFILE" -profileSigned 1 \
    -signAlg SHA256withECDSA -signCode 1 -compatibleVersion 12 \
    -inFile "$HAP" -outFile "$SIGNED" 2>&1 | tail -3
  [[ -f "$SIGNED" ]] || die "签名失败，未产出 $SIGNED"
  "$JAVA_HOME/bin/java" -jar "$HAP_SIGN_TOOL" verify-app -inFile "$SIGNED" \
    -outCertChain "$PROJECT_DIR/entry/build/default/outputs/default/verify-chain.cer" \
    -outProfile "$PROJECT_DIR/entry/build/default/outputs/default/verify-profile.p7b" 2>&1 | tail -2
  log "✅ signed (AGC): $SIGNED ($(stat -c%s "$SIGNED") bytes)"
else
  ensure_keystore
  "$JAVA_HOME/bin/jarsigner" -keystore "$KEYSTORE" -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
    -signedjar "$SIGNED" "$HAP" "$KEY_ALIAS" >/dev/null
  log "✅ signed (jarsigner 自签): $SIGNED ($(stat -c%s "$SIGNED") bytes)"
fi

# 同步到站点（Pages 托管 docs/，public/ 供 vite dist 使用）
mkdir -p "$WEB_ROOT/docs" "$WEB_ROOT/public"
cp "$SIGNED" "$WEB_ROOT/docs/webhdc-cast.hap"
cp "$SIGNED" "$WEB_ROOT/public/webhdc-cast.hap"
log "同步到 docs/webhdc-cast.hap 与 public/webhdc-cast.hap"
