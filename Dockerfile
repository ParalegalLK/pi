# This file builds three images for one agent, the one AGENT names (its folder in agents/). Docker Compose
# takes AGENT from .env; without Compose, give it with --build-arg:
#   bridge (the default):  docker compose build junior-silva-v2
#   pi-sandbox:            docker build --build-arg AGENT=junior-silva --target pi-sandbox -t junior-silva-pi:local .
#   runner:                docker build --build-arg AGENT=junior-silva --target runner -t junior-silva-runner:local .
#
# The base image is pinned by digest, so a moved tag can't start a surprise full rebuild. The digest
# is the multi-platform index, so the same line builds on x86 and ARM servers. To move to a newer
# base on purpose, run `docker buildx imagetools inspect node:24-bookworm-slim` and copy its Digest.
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

# Stage 1: build Pi from source. The bridge image continues from here, because it still runs Pi
# itself until P3.7. These steps are the same as before the split, so the build cache still applies.
FROM ${NODE_IMAGE} AS build

ENV NODE_ENV=production \
    PI_SKIP_VERSION_CHECK=1 \
    JUNIOR_SILVA_DATA_ROOT=/data \
    JUNIOR_SILVA_ARTIFACT_ROOT=/data/artifacts \
    JUNIOR_SILVA_UPLOAD_ROOT=/data/uploads \
    PI_CODING_AGENT_DIR=/data/pi-agent \
    PI_CODING_AGENT_SESSION_DIR=/data/sessions

WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates libreoffice-impress libreoffice-writer pandoc poppler-utils python3 python3-pip python3-defusedxml tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*
# bayoo-docx adds Word comments to the standard python-docx API. The native
# review renderer uses it to keep comments and highlights at source clauses.
RUN python3 -m pip install --break-system-packages --no-cache-dir "pdf2docx==0.5.8" "bayoo-docx>=0.2.14"

COPY package.json package-lock.json ./
COPY packages ./packages
COPY scripts ./scripts
COPY tsconfig.json tsconfig.base.json biome.json ./
RUN npm ci --include=dev --ignore-scripts \
      --fetch-retries=5 \
      --fetch-retry-mintimeout=10000 \
      --fetch-retry-maxtimeout=120000 \
      --fetch-timeout=600000
RUN npx playwright install --with-deps chromium
RUN mkdir -p /ms-playwright && cp -a /root/.cache/ms-playwright/. /ms-playwright/ && chmod -R a+rX /ms-playwright
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# Provider catalog JSON is generated and intentionally ignored by Git. Remove
# any developer-hydrated copy first: Docker's overlay filesystem cannot rename
# that copied lower-layer directory into the generator's temporary staging area.
RUN rm -rf packages/ai/src/providers/data \
    && npm run hydrate:model-data \
    && npm run build:offline

# The agent's own files, sorted into what each image may hold. A missing or unknown AGENT stops the build
# here. The long steps in the other stages don't depend on AGENT, so every agent shares their build cache.
FROM ${NODE_IMAGE} AS agent
ARG AGENT
WORKDIR /app
COPY bridge/core/agent.mjs bridge/core/environment.mjs ./bridge/core/
COPY deploy/agent-files.mjs ./deploy/
COPY agents ./agents
RUN AGENT="${AGENT}" node deploy/agent-files.mjs /out

# Stage 2: the Pi sandbox image. Each Pi run gets its own container from this image (plan 3.10).
# It holds only Pi, the agent's hosted extensions, the skills, and the tools and libraries they use:
# no server code, tests or keys. Everything is built in, because the container has no internet.
FROM ${NODE_IMAGE} AS pi-sandbox
WORKDIR /app
# Debian names fd "fdfind". Pi looks for both names.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates fd-find libreoffice-calc libreoffice-impress libreoffice-writer pandoc poppler-utils \
      python3 python3-defusedxml python3-pip qpdf ripgrep tesseract-ocr \
    && rm -rf /var/lib/apt/lists/*
# Every Python package is pinned, including the ones the libraries pull in. --no-deps installs
# exactly this list, and pip check stops the build if the list misses something.
COPY deploy/pi-libs/requirements.txt /tmp/pi-libs/requirements.txt
RUN python3 -m pip install --break-system-packages --no-cache-dir --no-deps -r /tmp/pi-libs/requirements.txt \
    && python3 -m pip check \
    && rm -rf /tmp/pi-libs
# The /node_modules link lets scripts in any folder, such as a chat's folder, load these libraries.
COPY deploy/pi-libs/package.json deploy/pi-libs/package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts \
      --fetch-retries=5 \
      --fetch-retry-mintimeout=10000 \
      --fetch-retry-maxtimeout=120000 \
      --fetch-timeout=600000 \
    && npm cache clean --force \
    && ln -s /app/node_modules /node_modules
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright install --with-deps chromium \
    && chmod -R a+rX /ms-playwright \
    && rm -rf /var/lib/apt/lists/*
# Pi's built package, with the files npm would publish.
COPY --from=build /app/packages/coding-agent/package.json /app/packages/coding-agent/README.md /app/packages/coding-agent/CHANGELOG.md ./packages/coding-agent/
COPY --from=build /app/packages/coding-agent/dist ./packages/coding-agent/dist
COPY --from=build /app/packages/coding-agent/docs ./packages/coding-agent/docs
COPY --from=build /app/packages/coding-agent/examples ./packages/coding-agent/examples
COPY --from=build /app/packages/coding-agent/schemas ./packages/coding-agent/schemas
COPY deploy/pi-libs/check-pi-packages.mjs /tmp/check-pi-packages.mjs
# Also removes npm's own logs from the steps above. They hold no secrets, but don't belong in the image.
RUN node /tmp/check-pi-packages.mjs && rm -rf /tmp/check-pi-packages.mjs /root/.npm
# The software only this agent needs. It's before the agent's other files, so a changed skill doesn't install
# it again.
COPY deploy/agent-software.sh /tmp/agent-software.sh
COPY --from=agent /out/software/pi/ /tmp/software/
RUN bash /tmp/agent-software.sh /tmp/software && rm -rf /tmp/software /tmp/agent-software.sh
# The 2 bridge files the agent's extensions import. Both only work on text, and import nothing themselves.
COPY bridge/core/legal-scope.mjs bridge/core/legal-research.mjs ./bridge/core/
# Pi's tool helper only forwards tool calls to the bridge, and holds no tool code. It goes where
# .pi/mcp.json looks, which comes with the agent's files below.
COPY bridge/mcp/sandbox-launcher.mjs ./bridge/mcp/launcher.mjs
COPY .agents/skills ./.agents/skills
# The start-up script checks the runner's settings, fills Pi's settings folder (/run/pi-agent, in
# memory), makes this message's folder, then starts Pi.
COPY deploy/pi-entrypoint.sh ./deploy/pi-entrypoint.sh
COPY deploy/pi-agent-seed ./deploy/pi-agent-seed
# The agent's hosted extensions, its own skills next to the shared ones, and the settings the start-up script
# reads. The rest of its folder is bridge code, so it stays out.
COPY --from=agent /out/pi/ ./
ENV NODE_ENV=production \
    LANG=C.UTF-8 \
    TZ=Asia/Colombo \
    PI_OFFLINE=1 \
    PI_TELEMETRY=0 \
    PI_SKIP_VERSION_CHECK=1
USER node
ENTRYPOINT ["/app/deploy/pi-entrypoint.sh"]

# Stage 3: the runner. The only part with Docker access: it starts and stops Pi containers for the
# bridge (task P3.4). It holds Node, the Docker command and its own code, and no keys.
FROM ${NODE_IMAGE} AS runner
COPY --from=docker:29.9.2-cli@sha256:5e6baf67325a79f64ed3bed6863954d5e05d0f3d4e57cbdb14809346814bbfdb /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
# The agent's profile gives the names and the network. It's plain data, with no keys (bridge/core/agent.mjs).
COPY bridge/core/agent.mjs bridge/core/environment.mjs ./bridge/core/
COPY --from=agent /out/runner/ ./
COPY bridge/runner ./bridge/runner
ENV NODE_ENV=production
USER node
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "bridge/runner/health.mjs"]
CMD ["node", "bridge/runner/server.mjs"]

# Stage 4: the bridge image. Keep it last: `docker compose build` builds the last stage.
FROM build AS bridge
COPY deploy/agent-software.sh /tmp/agent-software.sh
COPY --from=agent /out/software/bridge/ /tmp/software/
RUN bash /tmp/agent-software.sh /tmp/software && rm -rf /tmp/software /tmp/agent-software.sh
COPY bridge/package.json bridge/package-lock.json ./bridge/
RUN npm --prefix bridge ci --omit=dev --ignore-scripts

COPY .pi ./.pi
COPY .agents ./.agents
COPY --from=agent /out/bridge/ ./
COPY bridge ./bridge
COPY Overview.md ./Overview.md
RUN mkdir -p /data/artifacts /data/uploads /data/sessions /data/pi-agent && chown -R node:node /data
USER node

HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD ["node", "bridge/server/health.mjs"]
CMD ["node", "bridge/server/openai.mjs"]
