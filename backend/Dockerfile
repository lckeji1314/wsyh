# syntax=docker/dockerfile:1.7

ARG YINGCE_AGENT_BUILD_SDK_BUNDLE=0
ARG CANVAS_OCR_DEPS=0
FROM --platform=$BUILDPLATFORM golang:1.25-alpine AS payment-package-build

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=$GOPROXY

RUN apk add --no-cache nodejs unzip zip

WORKDIR /src
# 插件只下载实际依赖，不为四个小程序预取整个业务后端的模块图。
COPY backend ./backend
COPY plugin-packages ./plugin-packages
ARG TARGETOS
ARG TARGETARCH
RUN --mount=type=cache,target=/root/.cache/go-build set -eu; \
    test -n "$TARGETOS"; \
    test -n "$TARGETARCH"; \
    PAYMENT_PLUGIN_GOOS="$TARGETOS" \
    PAYMENT_PLUGIN_GOARCH="$TARGETARCH" \
    PAYMENT_PLUGIN_CGO_ENABLED=0 \
      ./plugin-packages/build-packages.sh --payments-only; \
    sh ./plugin-packages/verify-payment-packages.sh --compare-build "$TARGETOS" "$TARGETARCH"

FROM alpine:3.22 AS payment-package-smoke

ARG TARGETOS
ARG TARGETARCH
RUN apk add --no-cache unzip
COPY --from=payment-package-build /src/plugin-packages/*.yingce-plugin /src/plugin-packages/verify-payment-packages.sh /app/plugin-packages/
RUN PAYMENT_PLUGIN_SMOKE_TEST=1 \
    sh /app/plugin-packages/verify-payment-packages.sh "$TARGETOS" "$TARGETARCH"

FROM golang:1.25-alpine AS go-base-0
RUN apk add --no-cache build-base

# The optional CPU OCR wheels require glibc. Build CGO and Node dependencies for the same libc.
FROM golang:1.25-trixie AS go-base-1
FROM go-base-${CANVAS_OCR_DEPS} AS backend-build

ARG GOPROXY=https://proxy.golang.org,direct
ENV GOPROXY=$GOPROXY

WORKDIR /src/backend
COPY backend/go.mod backend/go.sum ./
# go.mod 含本地 replace（github.com/casdoor/go-sms-sender => ./third_party/go-sms-sender）。
# go mod download 解析依赖时就需要读到该目录的 go.mod，而这行执行时完整源码尚未复制，
# 缺了它会报 "reading third_party/go-sms-sender/go.mod: no such file or directory"。
# 后面 COPY backend ./ 会覆盖为完整源码，这里只为让依赖解析通过。
COPY backend/third_party ./third_party
# 模块保留在普通镜像层中，供后续编译及跨 Runner 的 GHA 层缓存复用。
RUN go mod download
COPY backend ./
COPY VERSION /src/VERSION
ARG BUILD_VERSION
ARG BUILD_COMMIT=unknown
ARG BUILD_TIME=unknown
RUN --mount=type=cache,target=/root/.cache/go-build set -eu; \
    version="${BUILD_VERSION:-$(tr -d '\r\n' </src/VERSION)}"; \
    ldflags="-s -w -X yingce/backend/internal/buildinfo.Version=${version} -X yingce/backend/internal/buildinfo.Commit=${BUILD_COMMIT} -X yingce/backend/internal/buildinfo.BuildTime=${BUILD_TIME}"; \
    CGO_ENABLED=1 GOOS=linux go build -trimpath -ldflags="$ldflags" -o /out/yingce-backend ./cmd/server; \
    CGO_ENABLED=1 GOOS=linux go build -trimpath -ldflags="$ldflags" -o /out/migrate-schema ./cmd/migrate-schema; \
    CGO_ENABLED=1 GOOS=linux go build -trimpath -ldflags="$ldflags" -o /out/migrate-sqlite-postgres ./cmd/migrate-sqlite-postgres

# Keep the original relative paths for notices and provenance without duplicating the embedded code.
RUN --network=none set -eu; \
    cd remake-runtime; \
    dst=/out/remake-notices; \
    mkdir -p "$dst"; \
    cp -R NOTICE DISTRIBUTION.md CHANGES43.md CHANGES51.md rights rights42 "$dst/"; \
    find runtime -type f \( -name '*.json' -o -path '*/licenses/*' \) > /tmp/remake-docs.list; \
    while IFS= read -r file; do \
      mkdir -p "$dst/${file%/*}"; \
      cp "$file" "$dst/$file"; \
    done < /tmp/remake-docs.list

FROM node:22.24.0-alpine AS node-base-0
FROM node:22.24.0-trixie-slim AS node-base-1
FROM node-base-${CANVAS_OCR_DEPS} AS pi-runtime-deps

WORKDIR /app/backend/agent-runtime/pi
COPY backend/agent-runtime/pi/package.json backend/agent-runtime/pi/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

# BuildKit skips the Bun stage entirely for a standard image.
FROM pi-runtime-deps AS pi-bundle-0
RUN mkdir -p /out/pi

FROM --platform=$BUILDPLATFORM oven/bun:1.3.9 AS pi-bundle-1
WORKDIR /src/pi
COPY --from=pi-runtime-deps /app/backend/agent-runtime/pi/ ./
COPY backend/agent-runtime/pi/agent-bootstrap.mjs backend/agent-runtime/pi/agent-runtime.mjs ./
RUN --network=none mkdir -p /out/pi && \
    BUN_FEATURE_FLAG_DISABLE_AUTO_INSTALL=1 BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    bun ./agent-bootstrap.mjs --build-sdk-bundle /out/pi

FROM pi-bundle-${YINGCE_AGENT_BUILD_SDK_BUNDLE} AS pi-sdk

FROM node-base-0 AS runtime-0

# Standard analysis uses only the Python standard library and FFmpeg.
ARG CANVAS_REMAKE_DEPS=1
RUN apk add --no-cache ca-certificates tzdata wget ffmpeg python3 postgresql17-client \
    && if [ "$CANVAS_REMAKE_DEPS" = 1 ]; then apk add --no-cache py3-numpy py3-opencv; fi \
    && addgroup -S app \
    && adduser -S app -G app
ENV CANVAS_REMAKE_PYTHON=/usr/bin/python3

# Only the approved Linux/amd64 Python dependencies are included. Models and fonts stay on the host.
FROM python:3.12-slim-trixie AS runtime-1
ARG TARGETARCH
# Match the existing data volume owner, including when the Alpine migration service creates it.
RUN --mount=type=bind,from=runtime-0,source=/etc/passwd,target=/tmp/alpine-passwd \
    set -eu; test "$TARGETARCH" = amd64; \
    uid="$(awk -F: '$1 == "app" { print $3 }' /tmp/alpine-passwd)"; \
    gid="$(awk -F: '$1 == "app" { print $4 }' /tmp/alpine-passwd)"; \
    test "$uid" -gt 0; test "$gid" -gt 0; \
    groupadd --system --gid "$gid" app; \
    useradd --system --uid "$uid" --gid app --no-create-home --shell /usr/sbin/nologin app; \
    apt-get update; \
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      ca-certificates tzdata wget ffmpeg postgresql-client-17 libstdc++6 libatomic1 libgomp1; \
    rm -rf /var/lib/apt/lists/*
COPY --from=node-base-1 /usr/local/bin/node /usr/local/bin/node
RUN --mount=type=bind,source=backend/remake-runtime/product_ocr/requirements-linux.txt,target=/tmp/ocr-requirements.txt \
    python3 -I -m pip install --no-cache-dir --require-hashes --only-binary=:all: --no-deps -r /tmp/ocr-requirements.txt \
    && python3 -I -B -c 'import cv2, numpy, onnxruntime, PIL.ImageFont; assert "CPUExecutionProvider" in onnxruntime.get_available_providers()' \
    && node --version
ENV CANVAS_REMAKE_PYTHON=/usr/local/bin/python3 CANVAS_OCR_PYTHON=/usr/local/bin/python3

FROM runtime-${CANVAS_OCR_DEPS}

WORKDIR /app
ENV GIN_MODE=release
ENV CANVAS_BACKEND_ADDR=:8080
ENV CANVAS_BACKEND_DATA_DIR=/data

RUN mkdir -p /data && chown -R app:app /data
COPY --from=backend-build /out/yingce-backend /usr/local/bin/yingce-backend
COPY --from=backend-build /out/migrate-schema /usr/local/bin/migrate-schema
COPY --from=backend-build /out/migrate-sqlite-postgres /usr/local/bin/migrate-sqlite-postgres
COPY --from=payment-package-smoke /app/plugin-packages/*.yingce-plugin /app/plugin-packages/
COPY --from=pi-runtime-deps /app/backend/agent-runtime/pi/node_modules /app/backend/agent-runtime/pi/node_modules
COPY backend/agent-runtime/pi/package.json backend/agent-runtime/pi/package-lock.json /app/backend/agent-runtime/pi/
COPY backend/agent-runtime/pi/agent-runtime.mjs backend/agent-runtime/pi/agent-bootstrap.mjs /app/backend/agent-runtime/pi/
COPY --from=pi-sdk /out/pi/ /app/backend/agent-runtime/pi/
COPY LICENSE LICENSE-WSYH.md NOTICE /usr/share/doc/wsyh/
COPY --from=backend-build /out/remake-notices/ /usr/share/doc/wsyh/backend/remake-runtime/

USER app
ARG YINGCE_AGENT_BUILD_SDK_BUNDLE
# Assert the final tree as the production user, before the image can be pushed.
# No network, mounted user data or model credentials are available.
RUN --network=none --mount=type=tmpfs,target=/tmp set -eu; \
    if [ "$YINGCE_AGENT_BUILD_SDK_BUNDLE" = 1 ]; then \
      export PI_OFFLINE=1 YINGCE_AGENT_SDK_BUNDLE=1; \
      timeout 45 node /app/backend/agent-runtime/pi/agent-bootstrap.mjs --verify-sdk-bundle; \
      run_dir="$(mktemp -d /tmp/agent-verify.XXXXXX)"; \
      ready="$(YINGCE_AGENT_RUN_DIR="$run_dir" YINGCE_AGENT_PREWARM=1 timeout 30 node /app/backend/agent-runtime/pi/agent-bootstrap.mjs </dev/null)"; \
      node -e 'const r=JSON.parse(process.argv[1]); if (r.event!=="ready" || r.version!==1 || r.sdkBundleState!=="ready" || !r.metrics?.bundled) process.exit(1)' "$ready"; \
    fi
LABEL io.wsyh.agent.sdk-verified-v1="$YINGCE_AGENT_BUILD_SDK_BUNDLE"
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD wget -qO- http://127.0.0.1:8080/api/health/ready >/dev/null || exit 1
CMD ["yingce-backend"]
