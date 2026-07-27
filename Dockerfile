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

# Drop to the base image's own `node` user (uid 1000). /app stays root-owned and
# world-readable — nothing writes there at run time. /data is chowned so a *fresh*
# named volume inherits node:node: Docker initialises an empty volume from the
# image's mount point, ownership included. An existing root-owned volume predates
# this and needs a one-time chown — see DOCKERHUB.md.
RUN mkdir -p /data && chown node:node /data
USER node

# Run from the data dir so .flowwright/ (state.db, logs) lands on the volume.
WORKDIR /data
VOLUME /data
EXPOSE 4317

# Liveness for the *server* entrypoint; /healthz is public and returns 503 when the
# store probe fails, so 200 is the signal. No curl in the slim image. Shell form so
# $PORT expands at run time. The worker has no HTTP server — compose disables this
# for it, and `docker run` needs --no-healthcheck.
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||process.env.FW_SERVER_PORT||4317)+'/healthz',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["node"]
CMD ["/app/apps/server/dist/main.js"]
