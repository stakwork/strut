# docker build -t strut .      — or —      docker compose -f docker-compose.yml -f docker-compose.build.yml up --build
#
# Published from main as ghcr.io/stakwork/strut (.github/workflows/publish-image.yml),
# which is what a plain `docker compose up` runs.
#
# The standalone strut server: engine + web UI, plus the tools workflows call
# through the `exec` step and the agent step's bash — ffmpeg, yt-dlp, tesseract,
# poppler, pandoc, ripgrep, git, stakgraph (the code parser), an agent python
# venv, and uv for scripts with inline (PEP 723) dependencies. Mirrors
# stakgraph's mcp/Dockerfile (the process that embeds strut today) minus the
# lab-only pieces. Until specs/ENV_SPEC.md lands, a native binary a workflow
# needs goes in the apt line below, or in a pinned download of its own as
# stakgraph does.
#
# A bare `docker run` defaults to the filesystem workspace backend (no Neo4j);
# docker-compose.yml runs it on the graph backend beside a neo4j container
# (STRUT_WORKSPACE_BACKEND=graph + NEO4J_URI). Runs, artifacts, secrets, and
# models live under /data — mount volumes there.

# One Node for every stage. Pinned to the patch so a security release is a
# visible bump here, not whatever the floating tag held when the cache was made.
ARG NODE_VERSION=24.22.1

# Web UI → web/dist, served by the engine (STRUT_WEB_DIST default). It is
# arch-independent, so it builds once on the build host, not per target. It
# imports src/search.ts, hence the src copy, and parts of the kit from source
# (`@strut/kit/folds`, `/wallet`, `/channels`, aliased in web/vite.config.ts),
# hence the whole of kit/src — a new alias needs no change here. No web
# lockfile is committed (package-lock.json is gitignored), so `npm install`,
# not `npm ci`.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS web
WORKDIR /usr/src/strut
COPY web/package.json ./web/
RUN npm install --prefix web
COPY src ./src
COPY kit/src ./kit/src
COPY web ./web
RUN npm run build --prefix web

# The app kit's vendor layer → kit/vendor (plans/apps.md §3; what every app
# build resolves against, src/apps/kit.ts): a frozen module tree, arch-independent,
# built once on the build host like web/. Only kit/vendor reaches the image —
# the kit's own node_modules (React and the rest of the set) stays here.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS kit
WORKDIR /usr/src/strut
COPY kit/package.json kit/yarn.lock ./kit/
RUN yarn --cwd kit install --frozen-lockfile --ignore-scripts --production=false && yarn cache clean
COPY kit ./kit
RUN yarn --cwd kit build:vendor

# Engine → build/: tsc plus the src/workflows copy (job.yaml, the `job`
# workflow seeded at boot) and the seeded apps, via package.json's
# build:engine script (`build` would also build the kit, which the `kit` stage
# did). Compiled JS is arch-independent, so it builds once on the build host
# like web/: under QEMU, arm64's tsc was 7 of a publish's 10 minutes
# (2026-12-04). --ignore-scripts: tsc needs the packages' types, none of their
# binaries.
FROM --platform=$BUILDPLATFORM node:${NODE_VERSION}-bookworm-slim AS engine
WORKDIR /usr/src/strut
COPY package.json yarn.lock ./
COPY third_party ./third_party
RUN yarn install --frozen-lockfile --ignore-scripts && yarn cache clean
COPY tsconfig.json ./
COPY src ./src
RUN npm run build:engine

FROM node:${NODE_VERSION}-bookworm-slim

WORKDIR /usr/src/strut

# System tools. ripgrep + git are what the agent step's built-in tools assume;
# openssh-client is the ssh a job logs in to a server with (the agent's
# `sshKeys`; git only recommends it, so it is named); nftables sets a sandbox's
# network walls (src/agent-launcher/walls.ts); the rest are the
# media/document CLIs workflows reach through `exec`.
RUN apt-get update && apt-get install -y \
      git openssh-client nftables ripgrep curl wget jq zip unzip bzip2 \
      python3 python3-pip python3-venv \
      ffmpeg poppler-utils pandoc tesseract-ocr tesseract-ocr-eng \
    && rm -rf /var/lib/apt/lists/* \
    && ln -s /usr/bin/python3 /usr/bin/python

# Agent python venv — the python that agent bash / exec `cmd: python3` see.
# Same contents as mcp's: PDF text (pypdf, pdfplumber; pdftotext from poppler),
# spreadsheets (openpyxl, pandas), numerics (numpy), images (pillow), scraping
# (requests, bs4), video frame OCR (opencv-python-headless + pytesseract over
# the tesseract binary). certifi is requests' CA bundle, pinned past the
# compromised emSign intermediates (GHSA-6q48-6c7w-9gw2). yt-dlp goes into this
# venv near the end of the file, in a layer of its own.
RUN python3 -m venv /usr/src/agent-venv && \
    /usr/src/agent-venv/bin/pip install --no-cache-dir \
      numpy pandas openpyxl pypdf pdfplumber pillow requests "certifi>=2026.10.19" \
      beautifulsoup4 opencv-python-headless pytesseract && \
    /usr/src/agent-venv/bin/python -c "import numpy, pandas, openpyxl, pypdf, pdfplumber, PIL, requests, bs4, cv2, pytesseract"
ENV PATH="/usr/src/agent-venv/bin:$PATH"

# uv — `cmd: uv, args: [run]` + a `# /// script` header lets an exec step use a
# library the venv lacks, installed on the fly into ~/.cache/uv (mount it to
# keep those envs across restarts). Pinned; copied from astral's multi-arch
# image so it touches neither python env.
COPY --from=ghcr.io/astral-sh/uv:0.12.1 /uv /uvx /usr/local/bin/

# stakgraph — the parser a code index is built with: `stakgraph --json graph .`
# prints every node and link of a checkout, with no source text. A package
# names it in `requires.binaries` (stadeum/code-graph does), and strut reports
# it missing when it is not on PATH. A static build from its release
# (stakwork/stakgraph), one per arch, pinned by version: a bump is the line
# below. Here with the other pinned tools, above the source, so the layer is
# the same from one image to the next and a box pulls it once.
ARG STAKGRAPH_VERSION=0.4.426
RUN curl -fsSL "https://github.com/stakwork/stakgraph/releases/download/v${STAKGRAPH_VERSION}/stakgraph-$(uname -m)-unknown-linux-musl.tar.gz" \
    | tar xz --no-same-owner -C /usr/local/bin stakgraph

# Fail the build, not a workflow, if a media binary is missing, or if stakgraph
# is one from before its `graph` command (it has no version to ask for: every
# release answers `--version` with 0.1.0).
RUN ffmpeg -version | head -1 && tesseract --version 2>&1 | head -1 && uv --version && \
    stakgraph graph --help | grep "Usage: stakgraph graph"

# Engine deps. yarn.lock is the lockfile (package-lock.json is gitignored).
# --ignore-scripts skips the root `prepare`, so the build is explicit below and
# this layer caches until the manifests change. It also skips the dependency
# install scripts in this tree; those of onnxruntime-node (CUDA libs only; the
# CPU binaries ship in the tarball), sharp, esbuild and protobufjs only fetch
# or verify optional binaries, so they are safe to lose. Dev deps stay: tsc
# builds, and tsx is needed at runtime to import the workspace's .ts steps.
# @ladybugdb/core's install script is not safe to lose: it copies the prebuilt
# lbugjs.node from its per-platform package (core-linux-<arch>) into place, and
# without it the memory/* steps fail to load. It is run on its own here, then
# the addon is loaded so a missing binary fails the build, not a workflow.
# third_party holds the one package that is a file here (@stakwork/baklava, a
# dev dependency the server needs: its README there), loaded for the same reason.
COPY package.json yarn.lock ./
COPY third_party ./third_party
RUN yarn install --frozen-lockfile --ignore-scripts && yarn cache clean \
    && node node_modules/@ladybugdb/core/install.js \
    && node -e "require('@ladybugdb/core')" \
    && node -e "import('@stakwork/baklava')"

# The engine, built by the `engine` stage; src/ and tsconfig.json stay in the
# image as they always have.
COPY tsconfig.json ./
COPY src ./src
COPY --from=engine /usr/src/strut/build ./build

# Ladybug's vector + fts extensions, which the graph backend needs to open:
# the pinned bytes for the installed core on the target arch (extensions.ts,
# sha256-verified), in native/ as the desktop package carries them, so the
# image never downloads them at start and needs no ~/.lbdb or model-cache
# volume for them. The check opens a graph with no network: a load that
# would reach for the extension host fails the build, amd64 and arm64 alike.
COPY scripts/image-ladybug-extensions.mjs ./scripts/
RUN node scripts/image-ladybug-extensions.mjs stage /usr/src/strut/native
ENV STRUT_LADYBUG_EXTENSION_DIR=/usr/src/strut/native
RUN --network=none node scripts/image-ladybug-extensions.mjs check

COPY --from=web /usr/src/strut/web/dist ./web/dist

# The kit as the app build reads it: the vendor layer + the base stylesheet,
# at <strut>/kit where src/apps/kit.ts looks. Then the fixture app is built
# with the compiled engine, the image's esbuild and tailwindcss — an image in
# which `app/build` cannot produce a document fails here.
COPY --from=kit /usr/src/strut/kit/vendor ./kit/vendor
COPY kit/src/styles/base.css ./kit/src/styles/base.css
COPY scripts/check-app-build.mjs ./scripts/
RUN node scripts/check-app-build.mjs

# yt-dlp, last of the tools, so it follows yt-dlp's releases: YouTube changes
# often, and an old yt-dlp stops reading it. Installed with the venv, the build
# cache kept the version it first got (2026-12-07: peel ran 2026.11.23 a day
# after 2026.12.6 came out). ADD reads PyPI's feed of yt-dlp's releases on
# every build and reuses this layer only while the feed is unchanged, so an
# image built after a release has it, and no layer above rebuilds. The feed
# lists the nightlies too, so this layer rebuilds about once a day; pip still
# takes the newest stable release.
#
# `[default]` brings the scripts that solve YouTube's JS challenges
# (yt-dlp-ejs), and /etc/yt-dlp.conf turns on node, the image's own runtime
# (yt-dlp enables only deno by default). Without them every video warns "n
# challenge solving failed: Some formats may be missing". The build fails if
# yt-dlp can't find node (`-v` with no URL prints its JS runtimes and exits).
ADD https://pypi.org/rss/project/yt-dlp/releases.xml /tmp/yt-dlp-releases.xml
RUN /usr/src/agent-venv/bin/pip install --no-cache-dir "yt-dlp[default]" && \
    rm /tmp/yt-dlp-releases.xml && \
    echo "--js-runtimes node" > /etc/yt-dlp.conf && \
    yt-dlp --version && \
    yt-dlp -v 2>&1 | grep "JS runtimes:.*node"

ENV STRUT_WORKSPACE_BACKEND=fs \
    STRUT_WORKSPACE=/data/workspace \
    STRUT_MODEL_DIR=/data/models \
    NODE_ENV=production

# strut's heap may grow to half the memory it has: the container's limit, or
# the machine's without one. Node's own default is about 4 GB however large
# the box (a 16 GB box: 4 GB, now 8; a 64 GB box: 4, now 32); the other half
# is left to the stack beside it (Neo4j, voice) and to memory outside the heap.
# A box sets its own NODE_OPTIONS to change it. A program strut starts gets
# none of it: shell.ts hands a child PATH, HOME and the like alone.
ENV NODE_OPTIONS=--max-old-space-size-percentage=50

# The commit this image is built from (publish-image.yml passes it; unset,
# package.json's version): `strut move` only moves between equal builds.
# Last, so a new commit rebuilds no layer above.
ARG STRUT_VERSION
ENV STRUT_VERSION=${STRUT_VERSION}

EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=6 \
  CMD wget -qO- http://127.0.0.1:3000/health >/dev/null || exit 1

# `--import tsx` registers a TypeScript loader so strut can dynamically import
# the workspace's `.ts` custom steps at runtime (same as mcp's CMD).
CMD ["node", "--import", "tsx", "build/server.js"]
