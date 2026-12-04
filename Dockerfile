FROM node:22-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# Patch Debian base packages flagged by the Trivy gate (libzstd/zlib got
# point releases in bookworm; the slim image ships the originals).
RUN apt-get update && apt-get -y --no-install-recommends upgrade \
    && rm -rf /var/lib/apt/lists/*

# Trivy keeps flagging node's bundled npm and its own vendored tooling
# (tar@7.5.22 CVE batch 2026-12-03, cross-spawn CVE-2026-137199, brace-
# expansion, picomatch...). None of it runs at runtime - the CMD is plain
# `node` and installs already happened - so the honest fix is to not ship
# npm at all. Trade-off: no npm/npx inside the image for debugging.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
    /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# For a local `docker build` / `docker run` of the MCP server over stdio.
# Glama does not use this file: it generates its own Dockerfile from the
# Build steps and CMD arguments set on the server's admin page, and runs
# that under mcp-proxy. Keep the two in step: `npm ci && npm run build`,
# then `node dist/mcp-server/index.js`.
#
# Introspection (initialize + tools/list) needs no live Gateway, real APK
# tooling (jadx/apktool/adb/frida) or device, since tools/list is served
# from the static table in src/mcp-server/tools.ts. Only `tools/call` needs
# a running Gateway (see docs/MCP_SERVER.md).
CMD ["node", "dist/mcp-server/index.js"]
