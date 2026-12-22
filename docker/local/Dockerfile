# The local edition in one image: the backend, the MCP server and the local web
# app. Postgres runs beside it (compose.yml). Started by scripts/local/harbor-local.sh; to build by hand,
# from the ROOT of the open-source repo (the image refuses a checkout that holds the
# cloud schema; see the builder stage):
#   docker build -f docker/local/Dockerfile -t harbor-local .
#
# Inside the container the backend listens on 4100 and the MCP server on
# 127.0.0.1:4101, reached only through the backend's <app>/mcp pipe. Only 4100
# is published, and compose publishes it on 127.0.0.1 alone.
#
# No env file is copied in. The repo's .dockerignore keeps every .env out of
# the context except the frontend's .env.production, which is removed below
# before the build: the local build blanks those keys anyway
# (frontend/vite.config.ts, LOCAL_EDITION_BLANKS), and it has no reason to be
# in a layer. Prisma also reads packages/backend/.env, which must never be here.
#
# The `cli` target is separate: the `harbor` command as an npm package built
# from this checkout, so installing from source needs no build tools on the
# machine (`harbor-local.sh cli`). It comes first so the image is still the
# last stage, the one compose builds.

# ---------- cli ----------
# Node's official image, from AWS's public mirror of Docker Hub's library (same
# digest): Docker Hub rate-limits the shared addresses CI builds from.
FROM public.ecr.aws/docker/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS cli-build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/cli/package.json ./packages/cli/
# Each `npm ci` here gets one retry on a clean cache: npm can race itself writing one
# package to its cache ("EEXIST ... rename"), which failed the 0.7.2 image release once.
RUN npm pkg delete scripts.prepare && { npm ci || { echo "npm ci failed once, retrying with a clean cache"; npm cache clean --force && npm ci; }; }
COPY packages/cli ./packages/cli/
RUN cd packages/cli && npm run build && mkdir /out && npm pack --pack-destination /out

FROM scratch AS cli
COPY --from=cli-build /out/ /

# ---------- builder ----------
FROM public.ecr.aws/docker/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS builder
WORKDIR /app

# Prisma picks its engine from the libssl it finds at `generate`; slim has none.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# The image sets up its database from the core schema alone (prisma-local/), so its
# Prisma client must come from the core schema too. A prisma/ that also held a
# cloud.prisma would generate a client that asks for columns the core schema lacks
# at the first insert, and the app would exit on a fresh database, so the build
# refuses one.
COPY packages/backend/prisma ./packages/backend/prisma/
RUN if [ -f packages/backend/prisma/cloud.prisma ]; then \
      echo "packages/backend/prisma holds cloud.prisma, and an image built with it crashes on a fresh database. Build from the open-source repo." >&2; \
      exit 1; \
    fi

# Only the four workspaces this image builds: npm ci skips the ones whose
# directory is absent, which keeps the CLI out.
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages/backend/package.json ./packages/backend/
COPY packages/ai/package.json ./packages/ai/
COPY packages/mcp-server/package.json ./packages/mcp-server/
COPY packages/frontend/package.json ./packages/frontend/
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 HUSKY=0
RUN npm pkg delete scripts.prepare && { npm ci || { echo "npm ci failed once, retrying with a clean cache"; npm cache clean --force && npm ci; }; }

COPY packages/backend/prisma ./packages/backend/prisma/
RUN npm run prisma:generate -w packages/backend

COPY packages/ai ./packages/ai/
RUN npm run build -w packages/ai

COPY packages/backend ./packages/backend/
ENV NODE_OPTIONS="--max-old-space-size=4096"
RUN rm -f packages/backend/.env* && npm run build:compile -w packages/backend

COPY packages/mcp-server/tsconfig.json ./packages/mcp-server/
COPY packages/mcp-server/src ./packages/mcp-server/src
RUN npm run build -w packages/mcp-server

COPY packages/frontend ./packages/frontend/
RUN rm -f packages/frontend/.env* \
 && cd packages/frontend \
 && HARBOR_EDITION=local npm run build

# ---------- server ----------
# The same build as an npm package, `harborloop-server`, for the native local
# edition (`harbor local` with no Docker). Packed from
# this clean build, never from a checkout. The search model is fetched here,
# once, so the person's machine never fetches it. Build it with:
#   docker build -f docker/local/Dockerfile --target server --build-arg HARBOR_VERSION=<v> -o <dir> .
FROM builder AS server-build
ARG HARBOR_VERSION
RUN test -n "$HARBOR_VERSION" || { echo "pass --build-arg HARBOR_VERSION=<the CLI's version>"; exit 1; }
COPY docker/local/embed/package.json docker/local/embed/package-lock.json /opt/embed/
RUN cd /opt/embed && npm ci --omit=dev --no-audit --no-fund \
 && node --input-type=module -e "import('@huggingface/transformers').then(async ({ env, pipeline }) => { env.cacheDir = '/opt/models'; const run = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' }); const out = await run(['harbor'], { pooling: 'mean', normalize: true }); if (out.tolist()[0].length !== 384) process.exit(1); })"
COPY docker/local/server ./docker/local/server
COPY docker/local/embed/package.json ./docker/local/embed/
RUN node docker/local/server/assemble.mjs /pkg "$HARBOR_VERSION" /opt/models \
 && mkdir /out && cd /pkg && npm pack --pack-destination /out

FROM scratch AS server
COPY --from=server-build /out/ /

# ---------- runner ----------
FROM public.ecr.aws/docker/library/node:26-bookworm-slim@sha256:91800df00693b328158b9ed5ed77eb28d63afdba500fed37789eed57dc17e214 AS runner
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
COPY packages/backend/package.json ./packages/backend/
COPY packages/ai/package.json ./packages/ai/
COPY packages/mcp-server/package.json ./packages/mcp-server/
RUN npm pkg delete scripts.prepare && { npm ci --omit=dev || { echo "npm ci failed once, retrying with a clean cache"; npm cache clean --force && npm ci --omit=dev; }; } && npm cache clean --force

# The local edition's embedding model, so search by meaning needs no key and no
# network (packages/ai/src/lib/local-embeddings.ts says why this model). The
# runtime is installed on its own, from its own lockfile (docker/local/embed/),
# because only this image needs it. Only its `@huggingface`
# folder is linked into node_modules; its own dependencies resolve from its
# real path. The model is fetched once, here, and never at run time
# (HARBOR_EMBED_MODEL_DIR turns remote models off). Dropped, about 210 MB:
# ONNX Runtime's builds for other systems and CPUs, and its browser runtime,
# which Node never loads.
ENV HARBOR_EMBED_MODEL_DIR=/app/models
COPY docker/local/embed/package.json docker/local/embed/package-lock.json /opt/embed/
RUN cd /opt/embed && npm ci --omit=dev --no-audit --no-fund \
 && npm cache clean --force \
 && rm -rf node_modules/onnxruntime-web node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32 \
 && case "$(uname -m)" in aarch64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/x64 ;; x86_64) rm -rf node_modules/onnxruntime-node/bin/napi-v*/linux/arm64 ;; esac \
 && ln -s /opt/embed/node_modules/@huggingface /app/node_modules/@huggingface \
 && node --input-type=module -e "import('@huggingface/transformers').then(async ({ env, pipeline }) => { env.cacheDir = process.env.HARBOR_EMBED_MODEL_DIR; const run = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { dtype: 'q8' }); const out = await run(['harbor'], { pooling: 'mean', normalize: true }); if (out.tolist()[0].length !== 384) process.exit(1); })"

COPY --from=builder /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=builder /app/node_modules/@prisma ./node_modules/@prisma
COPY --from=builder /app/packages/ai/dist ./packages/ai/dist
COPY --from=builder /app/packages/backend/dist ./packages/backend/dist
COPY --from=builder /app/packages/mcp-server/dist ./packages/mcp-server/dist
COPY --from=builder /app/packages/frontend/build/client ./web
COPY packages/backend/prisma-local/core.snapshot.prisma ./packages/backend/prisma-local/schema.prisma
COPY packages/backend/prisma-local/migrations ./packages/backend/prisma-local/migrations
COPY docker/local/entrypoint.sh /usr/local/bin/harbor-entrypoint

# The data folder is a volume (compose.yml); the user owns it.
RUN groupadd -g 1001 harbor && useradd -u 1001 -g harbor -s /usr/sbin/nologin harbor \
 && mkdir -p /data && chown harbor:harbor /data \
 && chmod 0755 /usr/local/bin/harbor-entrypoint
USER harbor

# What does not change between installs. The secrets come from the env file
# the installer writes (harbor-local.sh), never from the image.
# CHECKPOINT_DISABLE: the entrypoint's `prisma migrate deploy` must not report to
# checkpoint.prisma.io (launcher.mjs says what it would send).
ENV NODE_ENV=production \
    CHECKPOINT_DISABLE=1 \
    HARBOR_EDITION=local \
    PORT=4100 \
    HARBOR_DATA_DIR=/data/objects \
    HARBOR_WEB_DIR=/app/web \
    HARBOR_WEB_ORIGIN=http://localhost:4100,http://127.0.0.1:4100 \
    HARBOR_MCP_INTERNAL_URL=http://127.0.0.1:4101 \
    TS_NODE_BASEURL=./dist

EXPOSE 4100
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4100/v1/health/ready').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["harbor-entrypoint"]
