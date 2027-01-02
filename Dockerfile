# syntax=docker/dockerfile:1

# kakake 服务端镜像（headless Web 控制台，不含 Electron / Android 产物）
# 基础镜像固定 Node 24 系列；需要更新到 24.x 最新补丁时重新构建即可。
ARG NODE_IMAGE=node:24-bookworm-slim
ARG NPM_REGISTRY=https://registry.npmjs.org
ARG SHARP_RANGE=^0.35.5

# ---------- 1. 全量依赖：用于构建前端与后端 bundle ----------
FROM ${NODE_IMAGE} AS deps
WORKDIR /app
ARG NPM_REGISTRY
ENV npm_config_registry=${NPM_REGISTRY} \
    ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---------- 2. 构建：npm run build = build:web + build:server ----------
FROM deps AS build
WORKDIR /app
COPY tsconfig.json ./
COPY src ./src
COPY scripts ./scripts
COPY "使用教程" "./使用教程"
RUN node -v \
 && npm run build \
 && test -f packages/server/main.mjs \
 && test -f packages/web/dist/index.html

# ---------- 3. 生产依赖（含内置 sharp） ----------
FROM ${NODE_IMAGE} AS prod-deps
WORKDIR /app
ARG NPM_REGISTRY
ARG SHARP_RANGE
ENV npm_config_registry=${NPM_REGISTRY}
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npm install --no-save --no-package-lock --omit=dev --no-audit --no-fund "sharp@${SHARP_RANGE}" \
 && node -e "const s=require('sharp'); console.log('[sharp]', s.versions.sharp, 'libvips', s.versions.vips)" \
 && npm cache clean --force

# ---------- 4. 运行时 ----------
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app
ARG SHARP_RANGE
LABEL org.opencontainers.image.title="kakake" \
      org.opencontainers.image.description="咔咔珂 - TypeScript 插件平台框架（Docker 服务端）" \
      org.opencontainers.image.source="https://github.com/tc-404/kakake"

ENV NODE_ENV=production \
    KAKAKE_DATA_ROOT=/app \
    KAKAKE_DOCKER=1 \
    KAKAKE_NPM_REGISTRY=https://registry.npmjs.org \
    SHARP_RANGE=${SHARP_RANGE}

COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=build /app/packages/server ./packages/server
COPY --from=build /app/packages/web/dist ./packages/web/dist
COPY --from=build /app/packages/web/package.json ./packages/web/package.json
COPY --from=build /app/使用教程 ./使用教程
# AI 知识源的公开部分（README）；更新记录/ 是维护者本地记忆目录，不随仓库发布，也不进镜像
COPY README.md README.en-US.md ./
COPY package.json ./
COPY docker/entrypoint.sh /usr/local/bin/kakake-entrypoint.sh

RUN chmod +x /usr/local/bin/kakake-entrypoint.sh \
 && mkdir -p data log plugins plugins_two config dist \
 && chown -R node:node /app

USER node

# Web 控制台默认监听 0.0.0.0:8787（data/config.json 里的 host/port 可改）
EXPOSE 8787

# 运行时数据落在挂载卷里：data（含 config.json、runtime-deps）、plugins、plugins_two、config、log
VOLUME ["/app/data", "/app/plugins", "/app/plugins_two", "/app/config", "/app/log"]

# 端口以 data/config.json 为准（默认 8787），用户改端口后健康检查也跟着走
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "let p=8787; try{p=require('/app/data/config.json').port||8787}catch{} fetch('http://127.0.0.1:'+p+'/').then(r=>process.exit(r.ok||r.status<500?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/usr/local/bin/kakake-entrypoint.sh"]
