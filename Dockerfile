FROM oven/bun:1-slim AS deps

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1-slim AS runtime

WORKDIR /app

# Setup a non-root user matching existing container UID/GID
RUN groupadd --system --gid 999 nonroot \
    && useradd --system --gid 999 --uid 999 --create-home nonroot

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates && \
    rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production

COPY --from=deps --chown=nonroot:nonroot /app/node_modules /app/node_modules
COPY --chown=nonroot:nonroot package.json tsconfig.json /app/
COPY --chown=nonroot:nonroot src /app/src

HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["bun", "-e", "const port = process.env.HEALTH_PORT || '8080'; const res = await fetch(`http://127.0.0.1:${port}/health`); process.exit(res.ok ? 0 : 1);"]

USER nonroot

CMD ["bun", "run", "src/index.ts"]
