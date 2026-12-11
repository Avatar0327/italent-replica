# API 镜像样例（手册 §2.6 容器形态）。构建：docker build -f deploy/api.Dockerfile -t italent-api .
# 终态镜像只带 apps/api 的 dist、assets 和生产依赖：不含源码、测试、.env，也不含迁移脚本
# （迁移与平台命令从仓库检出目录在运维机上跑，见手册 §2.3）。
# 机密不进镜像：运行时由 compose 的 env_file / Secret 或编排平台注入（手册 §2.6.4）。
FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
RUN pnpm --filter @italent/api deploy --prod --legacy /out

FROM node:22-bookworm-slim
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app/apps/api
COPY --from=build /out/package.json /app/apps/api/package.json
COPY --from=build /out/node_modules /app/apps/api/node_modules
COPY --from=build /out/dist /app/apps/api/dist
COPY --from=build /out/assets /app/apps/api/assets
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "dist/server.js"]
