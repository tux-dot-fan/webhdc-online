#!/usr/bin/env bash
# Build + sign the WebHDC Cast HAP (HarmonyOS CLI, no DevEco Studio).
#   ./build.sh            # assembleHap + jarsigner + 同步 hap 到 ../docs 与 ../public
#   ./build.sh unsigned   # 只构建，不签名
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
    rm -rf "$PROJECT_DIR/entry/build" "$PROJECT_DIR/build" "$PROJECT_DIR/oh_modules" "$PROJECT_DIR/entry/oh_modules" "$PROJECT_DIR/.hvigor-cache"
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
log "assembleHap --mode module -p product=default"
"$HVIGOR_BIN" assembleHap --mode module -p product=default
HAP="$PROJECT_DIR/entry/build/default/outputs/default/entry-default-unsigned.hap"
[[ -f "$HAP" ]] || die "build finished but $HAP not found"
log "✅ unsigned: $HAP ($(stat -c%s "$HAP") bytes)"

if [[ "$ACTION" == "unsigned" ]]; then
  exit 0
fi

ensure_keystore
SIGNED="$PROJECT_DIR/entry/build/default/outputs/default/entry-default-signed.hap"
"$JAVA_HOME/bin/jarsigner" -keystore "$KEYSTORE" -storepass "$KEY_PASS" -keypass "$KEY_PASS" \
  -signedjar "$SIGNED" "$HAP" "$KEY_ALIAS" >/dev/null
log "✅ signed: $SIGNED ($(stat -c%s "$SIGNED") bytes)"

# 同步到站点（Pages 托管 docs/，public/ 供 vite dist 使用）
mkdir -p "$WEB_ROOT/docs" "$WEB_ROOT/public"
cp "$SIGNED" "$WEB_ROOT/docs/webhdc-cast.hap"
cp "$SIGNED" "$WEB_ROOT/public/webhdc-cast.hap"
log "同步到 docs/webhdc-cast.hap 与 public/webhdc-cast.hap"
