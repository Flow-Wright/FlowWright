# --- build ---
FROM node:26-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.12.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline
RUN pnpm -r build

# Self-contained production trees, one per deployable app. The deploy targets
# mirror the source layout on purpose: apps/server/dist/main.js finds the web UI
# via a relative ../../web/dist, so apps/web/dist has to stay its sibling.
# /out is outside /app so the apps/* workspace glob doesn't pick it up.
RUN pnpm --filter @flowwright/server-host deploy --prod /out/apps/server \
 && pnpm --filter @flowwright/worker-host deploy --prod /out/apps/worker \
 && mkdir -p /out/apps/web \
 && cp -r apps/web/dist /out/apps/web/dist

# --- runtime ---
FROM node:26-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /out /app

# Run from the data dir so .flowwright/ (state.db, logs) lands on the volume.
WORKDIR /data
EXPOSE 4317
ENTRYPOINT ["node"]
CMD ["/app/apps/server/dist/main.js"]
