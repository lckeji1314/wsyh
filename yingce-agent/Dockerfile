# syntax=docker/dockerfile:1.7

ARG YINGCE_AGENT_BUILD_SDK_BUNDLE=0
FROM node:22.24.0-alpine AS pi-runtime-deps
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

FROM node:22.24.0-alpine

RUN apk add --no-cache ca-certificates wget \
    && addgroup -S app \
    && adduser -S app -G app

WORKDIR /app
COPY --from=pi-runtime-deps /app/backend/agent-runtime/pi/ /app/agent-runtime/
COPY backend/agent-runtime/pi/agent-runtime.mjs backend/agent-runtime/pi/agent-bootstrap.mjs /app/agent-runtime/
COPY --from=pi-sdk /out/pi/ /app/agent-runtime/
COPY yingce-agent/server.mjs yingce-agent/run-directories.mjs yingce-agent/session-admission.mjs yingce-agent/warm-processes.mjs /app/
COPY LICENSE LICENSE-WSYH.md NOTICE /usr/share/doc/wsyh/

ENV NODE_ENV=production
USER app
ARG YINGCE_AGENT_BUILD_SDK_BUNDLE
# Assert the final tree as the production user, before the image can be pushed.
# No network, mounted user data or model credentials are available.
RUN --network=none --mount=type=tmpfs,target=/tmp set -eu; \
    if [ "$YINGCE_AGENT_BUILD_SDK_BUNDLE" = 1 ]; then \
      export PI_OFFLINE=1 YINGCE_AGENT_SDK_BUNDLE=1; \
      timeout 45 node /app/agent-runtime/agent-bootstrap.mjs --verify-sdk-bundle; \
      run_dir="$(mktemp -d /tmp/agent-verify.XXXXXX)"; \
      ready="$(YINGCE_AGENT_RUN_DIR="$run_dir" YINGCE_AGENT_PREWARM=1 timeout 30 node /app/agent-runtime/agent-bootstrap.mjs </dev/null)"; \
      node -e 'const r=JSON.parse(process.argv[1]); if (r.event!=="ready" || r.version!==1 || r.sdkBundleState!=="ready" || !r.metrics?.bundled) process.exit(1)' "$ready"; \
    fi
LABEL io.wsyh.agent.sdk-verified-v1="$YINGCE_AGENT_BUILD_SDK_BUNDLE"
EXPOSE 8081
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD wget -qO- http://127.0.0.1:8081/healthz >/dev/null || exit 1
CMD ["node", "server.mjs"]
