# Bipolar OA 生产镜像（多阶段构建，Node 22 Alpine / Debian Slim）
FROM node:22-bookworm-slim AS builder
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

FROM node:22-bookworm-slim AS runtime
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends sqlite3 ca-certificates && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production
ENV HUB_HOST=0.0.0.0
ENV PORT=8787
ENV DATA_DIR=/data
ENV DOWNLOADS_DIR=/downloads

COPY --from=builder /app/package.json /app/package-lock.json ./
RUN npm ci --omit=dev
COPY --from=builder /app/dist ./dist
COPY --from=builder /app/scripts/backup.sh ./scripts/backup.sh
RUN chmod +x ./scripts/backup.sh && mkdir -p /data /downloads /nas

VOLUME ["/data", "/downloads"]
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/server/index.js"]
