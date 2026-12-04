FROM node:22-slim

WORKDIR /app

# Install with the committed lockfile for a reproducible build. npm 10 needs
# its bundled tar@7.5.22 to install (tar 8 API breaks the reifier), so the
# CVE swap happens AFTER ci/build - the final image (what Trivy scans) ends
# up with the patched tar while npm's own installs ran on the stock one.
COPY package.json package-lock.json ./
RUN npm ci

COPY . .
RUN npm run build

# node's bundled npm ships tar@7.5.22, hit by the 2026-12-03 node-tar CVE
# batch (symlink containment bypass family; fixed in tar >= 8.0.0, no 7.x
# backport). Our app never extracts archives at runtime - this is npm's own
# install tooling - so after installs are done, swap npm's bundled copy for
# the patched one. tar@8.1.2 has no dependencies, and `npm install` inside
# npm's own tree refuses (@npmcli/docs is unpublished), hence pack-and-replace.
RUN cd /tmp && npm pack tar@8.1.2 >/dev/null && \
    rm -rf /usr/local/lib/node_modules/npm/node_modules/tar && \
    mkdir -p /usr/local/lib/node_modules/npm/node_modules/tar && \
    tar -xzf tar-8.1.2.tgz -C /usr/local/lib/node_modules/npm/node_modules/tar --strip-components=1 && \
    rm tar-8.1.2.tgz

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
