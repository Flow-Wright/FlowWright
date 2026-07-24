# --- build ---
FROM node:26-bookworm-slim AS build
WORKDIR /app
RUN npm install -g pnpm@9.12.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm fetch
COPY . .
RUN pnpm install --frozen-lockfile --offline
RUN pnpm -r build

# --- runtime ---
FROM node:26-bookworm-slim AS runtime
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app

# Run from the data dir so .flowwright/ (state.db, logs) lands on the volume.
WORKDIR /data
EXPOSE 4317
ENTRYPOINT ["node"]
CMD ["/app/apps/server/dist/main.js"]
