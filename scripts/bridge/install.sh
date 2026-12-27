#!/usr/bin/env sh
set -eu

VERSION="${YINGCE_BRIDGE_VERSION:-2.1.0}"
BASE_URL="${YINGCE_BRIDGE_BASE_URL:-https://github.com/ddcat-ai/open-ai-canvas/releases/download/bridge-v${VERSION}}"
INSTALL_DIR="${YINGCE_BRIDGE_INSTALL_DIR:-$HOME/.local/bin}"

OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
ARCH="$(uname -m)"
case "$ARCH" in
  x86_64|amd64) ARCH="amd64" ;;
  arm64|aarch64) ARCH="arm64" ;;
  *) echo "不支持的 CPU 架构: $ARCH" >&2; exit 1 ;;
esac

ASSET="yingce-bridge_${VERSION}_${OS}_${ARCH}.tar.gz"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

echo "正在核对 ${ASSET} 的 SHA256SUMS ..."
curl -fsSL "${BASE_URL%/}/SHA256SUMS" -o "${TMP}/SHA256SUMS"

EXPECTED="$(awk -v file="$ASSET" '
  { sub(/\r$/, "") }
  length($1) == 64 && $1 ~ /^[0-9A-Fa-f]+$/ && NF == 2 && ($2 == file || $2 == "*" file) { hash = tolower($1); count++ }
  END { if (count == 1) print hash }
' "${TMP}/SHA256SUMS")"
if [ -z "$EXPECTED" ]; then
  echo "SHA256SUMS 中没有 ${ASSET} 的唯一有效记录" >&2
  exit 1
fi
curl -fsSL "${BASE_URL%/}/${ASSET}" -o "${TMP}/${ASSET}"
if command -v sha256sum >/dev/null 2>&1; then
  ACTUAL="$(sha256sum "${TMP}/${ASSET}" | awk '{print $1}')"
else
  ACTUAL="$(shasum -a 256 "${TMP}/${ASSET}" | awk '{print $1}')"
fi
if [ "$EXPECTED" != "$ACTUAL" ]; then
  echo "SHA256 校验失败: expected=${EXPECTED} actual=${ACTUAL}" >&2
  exit 1
fi

mkdir -p "$INSTALL_DIR"
tar -xzf "${TMP}/${ASSET}" -C "$TMP"
install -m 0755 "${TMP}/yingce-bridge" "${INSTALL_DIR}/yingce-bridge"
ln -sf "${INSTALL_DIR}/yingce-bridge" "${INSTALL_DIR}/yc"
echo "安装完成: ${INSTALL_DIR}/yingce-bridge (短别名: ${INSTALL_DIR}/yc)"
echo "下一步: yc login --server <你的影策域名>"
