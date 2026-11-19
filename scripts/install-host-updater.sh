#!/usr/bin/env bash

set -Eeuo pipefail
umask 077

INSTALL_DIR="${INSTALL_DIR:-/opt/open-ai-canvas}"
REPOSITORY="${REPOSITORY:-ddcat-ai/open-ai-canvas}"
SOCKET_DIR="${CANVAS_UPDATER_SOCKET_DIR:-/run/open-ai-canvas-updater}"
UPDATER_BIN="/usr/local/bin/open-ai-canvas-host-updater"
UPDATER_ENV="/etc/open-ai-canvas-updater.env"
UPDATER_SERVICE="/etc/systemd/system/open-ai-canvas-updater.service"
UPDATER_DOCKER_CONFIG="/var/lib/open-ai-canvas-updater/docker"
export CANVAS_UPDATER_GITHUB_TOKEN="${CANVAS_UPDATER_GITHUB_TOKEN:-}"

fail() {
    printf 'Host Updater 安装失败：%s\n' "$1" >&2
    exit 1
}

require_root() {
    [[ "${EUID}" -eq 0 ]] || fail "请使用 sudo 运行"
    [[ "$(uname -s)" == "Linux" ]] || fail "仅支持 Linux 服务器"
    command -v systemctl >/dev/null 2>&1 || fail "服务器必须使用 systemd"
    command -v curl >/dev/null 2>&1 || fail "缺少 curl"
    command -v sha256sum >/dev/null 2>&1 || fail "缺少 sha256sum"
    command -v openssl >/dev/null 2>&1 || fail "缺少 openssl"
    command -v python3 >/dev/null 2>&1 || fail "缺少 python3"
    [[ "$REPOSITORY" =~ ^[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9][A-Za-z0-9_.-]*$ ]] || fail "REPOSITORY 必须使用 owner/repository 格式"
    REPOSITORY="${REPOSITORY,,}"
    [[ -f "${INSTALL_DIR}/.env" ]] || fail "未找到 ${INSTALL_DIR}/.env"
    [[ -f "${INSTALL_DIR}/docker-compose.deploy.yml" ]] || fail "未找到部署 Compose"
    local backend_image web_image
    backend_image="$(sed -n 's/^CANVAS_BACKEND_IMAGE=//p' "${INSTALL_DIR}/.env" | tail -n 1)"
    web_image="$(sed -n 's/^CANVAS_WEB_IMAGE=//p' "${INSTALL_DIR}/.env" | tail -n 1)"
    [[ "$backend_image" =~ ^(ghcr\.io|ghcr\.nju\.edu\.cn)/[^[:space:]]+@sha256:[a-f0-9]{64}$ ]] || fail "CANVAS_BACKEND_IMAGE 必须固定为 GHCR 或南京大学镜像源 digest"
    [[ "$web_image" =~ ^(ghcr\.io|ghcr\.nju\.edu\.cn)/[^[:space:]]+@sha256:[a-f0-9]{64}$ ]] || fail "CANVAS_WEB_IMAGE 必须固定为 GHCR 或南京大学镜像源 digest"
}

read_image_tag() {
    local configured
    configured="${UPDATER_RELEASE_TAG:-$(sed -n 's/^CANVAS_IMAGE_TAG=//p' "${INSTALL_DIR}/.env" | tail -n 1)}"
    [[ -n "$configured" && "$configured" != "latest" ]] || fail "请先把 CANVAS_IMAGE_TAG 固定为已发布版本"
    if [[ "$configured" == v* ]]; then
        RELEASE_TAG="$configured"
    else
        RELEASE_TAG="v${configured}"
    fi
    [[ "$RELEASE_TAG" =~ ^v[0-9]+(\.[0-9]+){2,}(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?$ ]] || fail "更新器版本号无效"
}

install_binary() (
    local arch asset temporary
    case "$(uname -m)" in
        x86_64|amd64) arch="amd64" ;;
        aarch64|arm64) arch="arm64" ;;
        *) fail "不支持的 CPU 架构：$(uname -m)" ;;
    esac
    asset="open-ai-canvas-host-updater-linux-${arch}"
    temporary="$(mktemp -d)"
    trap 'rm -rf -- "$temporary"' EXIT
    python3 - "$REPOSITORY" "$RELEASE_TAG" "$asset" "$temporary/updater" <<'PY'
import hashlib
import json
import os
import pathlib
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

repository, version, asset_name, output = sys.argv[1:]
token = os.environ.get('CANVAS_UPDATER_GITHUB_TOKEN', '')
api = 'https://api.github.com/repos/' + repository

class ReleaseRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, request, fp, code, message, headers, newurl):
        target = urllib.parse.urlparse(newurl)
        if target.scheme != 'https' or target.username or target.password or target.port not in (None, 443) or not (target.hostname == 'api.github.com' or (target.hostname or '').endswith('.githubusercontent.com')):
            raise ValueError('拒绝不可信的下载重定向')
        redirected = super().redirect_request(request, fp, code, message, headers, newurl)
        redirected.remove_header('Authorization')
        if target.hostname == 'api.github.com' and target.path.startswith('/repos/' + repository + '/') and token:
            redirected.add_header('Authorization', 'Bearer ' + token)
        return redirected

opener = urllib.request.build_opener(ReleaseRedirect())
def download(path, accept, limit):
    headers = {'Accept': accept, 'User-Agent': 'open-ai-canvas-updater-installer', 'X-GitHub-Api-Version': '2022-11-28'}
    if token:
        headers['Authorization'] = 'Bearer ' + token
    request = urllib.request.Request(api + path, headers=headers)
    with opener.open(request, timeout=60) as response:
        data = response.read(limit + 1)
    if len(data) > limit:
        raise ValueError('下载超过允许大小')
    return data

try:
    release = json.loads(download('/releases/tags/' + urllib.parse.quote(version, safe=''), 'application/vnd.github+json', 4 << 20))
    if release['draft'] or release['tag_name'] != version:
        raise ValueError('目标 Release 尚未发布')
    assets = {asset['name']: asset['id'] for asset in release['assets']}
    def attachment(name, limit):
        asset_id = assets.get(name)
        if not isinstance(asset_id, int) or asset_id <= 0:
            raise ValueError('Release 缺少附件 ' + name)
        return download('/releases/assets/' + str(asset_id), 'application/octet-stream', limit)
    checksums = attachment('SHA256SUMS', 1 << 20).decode('utf-8')
    expected = next((line.split()[0] for line in checksums.splitlines() if len(line.split()) == 2 and line.split()[1] == asset_name), '')
    binary = attachment(asset_name, 128 << 20)
    if not re.fullmatch('[a-f0-9]{64}', expected) or hashlib.sha256(binary).hexdigest() != expected:
        raise ValueError('Host Updater SHA-256 校验失败')
    pathlib.Path(output).write_bytes(binary)
except urllib.error.HTTPError as error:
    raise SystemExit('GitHub 下载失败，HTTP ' + str(error.code))
except (urllib.error.URLError, TimeoutError):
    raise SystemExit('GitHub 下载连接失败，请检查网络与凭据')
except (ValueError, KeyError) as error:
    raise SystemExit(str(error))
PY
    if [[ -f "$UPDATER_BIN" ]]; then
        install -m 0755 "$UPDATER_BIN" "${UPDATER_BIN}.previous"
    fi
    install -m 0755 "$temporary/updater" "${UPDATER_BIN}.next"
    mv -f "${UPDATER_BIN}.next" "$UPDATER_BIN"
)

ensure_token() {
    local token temporary
    token="$(sed -n 's/^CANVAS_UPDATER_TOKEN=//p' "${INSTALL_DIR}/.env" | tail -n 1)"
    if [[ -z "$token" ]]; then
        token="$(openssl rand -hex 32)"
        temporary="$(mktemp "${INSTALL_DIR}/.env.XXXXXX")"
        awk -v token="$token" '
            BEGIN { updated=0 }
            /^CANVAS_UPDATER_TOKEN=/ { print "CANVAS_UPDATER_TOKEN=" token; updated=1; next }
            { print }
            END { if (!updated) print "CANVAS_UPDATER_TOKEN=" token }
        ' "${INSTALL_DIR}/.env" > "$temporary"
        chmod --reference="${INSTALL_DIR}/.env" "$temporary"
        mv "$temporary" "${INSTALL_DIR}/.env"
    fi
    [[ ${#token} -ge 32 ]] || fail "CANVAS_UPDATER_TOKEN 长度不足"
    umask 077
    CANVAS_INSTALL_SOCKET_TOKEN="$token" python3 - "$UPDATER_ENV" "$INSTALL_DIR" "$SOCKET_DIR" "$REPOSITORY" "$UPDATER_DOCKER_CONFIG" <<'PY'
import os
import pathlib
import sys

target, install_dir, socket_dir, repository, docker_config = sys.argv[1:]
path = pathlib.Path(target)
updates = {
    'CANVAS_UPDATER_TOKEN': os.environ['CANVAS_INSTALL_SOCKET_TOKEN'],
    'CANVAS_UPDATER_INSTALL_DIR': install_dir,
    'CANVAS_UPDATER_SOCKET': socket_dir + '/updater.sock',
    'CANVAS_UPDATER_REPOSITORY': repository,
    'DOCKER_CONFIG': docker_config,
}
if os.environ.get('CANVAS_UPDATER_GITHUB_TOKEN'):
    updates['CANVAS_UPDATER_GITHUB_TOKEN'] = os.environ['CANVAS_UPDATER_GITHUB_TOKEN']
lines = [line for line in path.read_text().splitlines() if line.partition('=')[0] not in updates] if path.exists() else []
for key, value in updates.items():
    if '\n' in value or '\r' in value:
        raise SystemExit('更新器配置不能包含换行')
    value = value.replace('\\', '\\\\').replace('"', '\\"').replace('$', '\\$').replace('`', '\\`')
    lines.append(key + '="' + value + '"')
temporary = path.with_suffix('.next')
temporary.write_text('\n'.join(lines) + '\n')
temporary.chmod(0o600)
temporary.replace(path)
PY
}

prepare_docker_credentials() {
    install -d -m 0700 "$UPDATER_DOCKER_CONFIG"
    # ProtectHome hides /root/.docker from the service. Copy only the GHCR login.
    python3 - "${DOCKER_CONFIG:-$HOME/.docker}/config.json" "$UPDATER_DOCKER_CONFIG/config.json" <<'PY'
import json
import pathlib
import sys

source, target = map(pathlib.Path, sys.argv[1:])
if source.exists() and source.resolve() != target.resolve():
    auth = json.loads(source.read_text()).get('auths', {}).get('ghcr.io', {})
    if auth.get('auth') or auth.get('identitytoken'):
        saved = json.loads(target.read_text()) if target.exists() else {}
        saved.setdefault('auths', {})['ghcr.io'] = auth
        temporary = target.with_suffix('.next')
        temporary.write_text(json.dumps(saved) + '\n')
        temporary.chmod(0o600)
        temporary.replace(target)
PY
}

install_service() {
    local temporary_service
    install -d -m 0755 "$SOCKET_DIR"
    install -d -m 0700 /var/lib/open-ai-canvas-updater "${INSTALL_DIR}/backups"
    temporary_service="$(mktemp)"
    printf '%s\n' \
        '[Unit]' \
        'Description=Open AI Canvas Host Updater' \
        'After=docker.service network-online.target' \
        'Requires=docker.service' \
        'Wants=network-online.target' \
        '' \
        '[Service]' \
        'Type=simple' \
        "EnvironmentFile=${UPDATER_ENV}" \
        "ExecStart=${UPDATER_BIN}" \
        'Restart=on-failure' \
        'RestartSec=5s' \
        'NoNewPrivileges=true' \
        'PrivateTmp=true' \
        'ProtectHome=true' \
        'ProtectSystem=full' \
        "ReadWritePaths=${INSTALL_DIR} /var/lib/open-ai-canvas-updater ${SOCKET_DIR} /usr/local/bin" \
        '' \
        '[Install]' \
        'WantedBy=multi-user.target' > "$temporary_service"
    install -m 0644 "$temporary_service" "$UPDATER_SERVICE"
    rm -f "$temporary_service"
    systemctl daemon-reload
    systemctl enable --now open-ai-canvas-updater.service
    systemctl restart open-ai-canvas-updater.service
}

main() {
    require_root
    read_image_tag
    install_binary
    ensure_token
    prepare_docker_credentials
    install_service
    printf 'Host Updater 已安装，Socket：%s/updater.sock\n' "$SOCKET_DIR"
    printf '更新源：%s；更新器版本：%s。\n' "$REPOSITORY" "$RELEASE_TAG"
    printf '已配置 Token 与 Socket 的现有实例无需重建应用；首次接入需重建 backend。\n'
}

main "$@"
