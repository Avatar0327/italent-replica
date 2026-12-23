# API 镜像样例（手册 §2.6 容器形态）。构建：docker build -f deploy/api.Dockerfile -t italent-api .
# 终态镜像只带 apps/api 的 dist、assets、start.sh 和生产依赖：不含源码、测试、.env，也不含迁移脚本
# （迁移与平台命令从仓库检出目录在运维机上跑，见手册 §2.3）。
# 机密不进镜像：运行时由 compose 的 env_file / Secret 或编排平台注入（手册 §2.6.3）。
# 构建阶段（--target build）同时是 compose 里一次性运维服务 ops 的镜像：带完整检出目录，只用于迁移与平台命令，不对外运行。
FROM node:22-bookworm-slim AS build
RUN corepack enable
WORKDIR /repo
COPY . .
RUN pnpm install --frozen-lockfile && pnpm build
RUN pnpm --filter @italent/api deploy --prod --legacy /out
# deploy --legacy 会把 @italent/* 工作区包整包注入（packages/domain 没有 files 字段，带进全部 src 与测试）。
# 终态只留 dist 与 package.json：删掉各包的 src 与 tsconfig，并断言工作区包与 API 自己的 dist、assets 里没有 src 目录文件与 *.test.*
# （第三方依赖自带的 src 与测试不在此列，它们属于依赖本身）。
RUN for d in /out/node_modules/.pnpm/@italent+*/node_modules/@italent/*; do \
      rm -rf "$d/src" "$d/tsconfig.json" "$d/tsconfig.build.json"; \
    done \
 && test -z "$(find /out/dist /out/assets /out/node_modules/.pnpm/@italent+* \( -path '*/src/*' -o -name '*.test.*' \) -type f -print -quit)"

FROM node:22-bookworm-slim
ENV NODE_ENV=production
ENV PORT=3000
WORKDIR /app/apps/api
COPY --from=build /out/package.json /app/apps/api/package.json
COPY --from=build /out/node_modules /app/apps/api/node_modules
COPY --from=build /out/dist /app/apps/api/dist
COPY --from=build /out/assets /app/apps/api/assets
COPY --from=build --chmod=755 /out/start.sh /app/apps/api/start.sh
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["sh", "./start.sh"]
