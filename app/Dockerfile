FROM oven/bun:1.3.9 AS bunbin

FROM node:25-bookworm-slim AS bunbase

COPY --from=bunbin /usr/local/bin/bun /usr/local/bin/bun

FROM bunbase AS deps

WORKDIR /app
COPY package.deps.json ./package.json
COPY bun.lock* ./
RUN bun install --frozen-lockfile || bun install

FROM bunbase AS builder

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build

FROM node:25-bookworm-slim AS runner

WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000

# 运行时以 node 用户写入 .next/cache
COPY --from=builder --chown=node:node /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
# next start 在运行时读取这个文件；没有它时所有运行时设置都退回默认值（例如图片优化接口会重新打开）
COPY --from=builder /app/next.config.ts ./next.config.ts
COPY --from=builder /app/workers ./workers
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/public ./public
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/LICENSE /app/NOTICE ./

RUN mkdir -p /app/data/images

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# 以 root 启动以便调整绑定挂载目录的属主，随后脚本自行降权为 node
CMD ["node", "scripts/start-container.mjs"]
