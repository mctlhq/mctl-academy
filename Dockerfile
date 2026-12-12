FROM oven/bun:1-alpine AS builder

WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY client/package.json client/bun.lock client/.npmrc ./client/
# client/ depends on @mctlhq/ui from GitHub Packages; theme CSS comes from
# the ui.mctl.ai CDN. The secret is only injected for this repo by
# mctl-gitops's build-image.yaml allow-list; on any other build context the
# mount resolves empty and this becomes a normal public-package install.
RUN --mount=type=secret,id=github_token \
    GITHUB_PACKAGES_TOKEN="$(cat /run/secrets/github_token 2>/dev/null || true)" \
    sh -c 'cd client && bun install --frozen-lockfile'

COPY . .
# The full content lint gates the image: the bundle builder withholds defective
# items quietly, so a bad record would otherwise only shrink the catalog. It is
# a step here rather than part of the builder because the Source drift workflow
# builds a quarantined tree that the lint may reject until a human has acted.
RUN bun run scripts/validate-content.mjs
RUN bun run scripts/build-content-bundle.mjs
RUN cd client && bun run build

FROM oven/bun:1-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8080

# bun.lock by name: `package*.json` does not match it, and with no lockfile in
# the stage `--frozen-lockfile` does not fail, it resolves the ranges of
# package.json (#752). Hence the explicit refusal. scripts/ci-image-smoke.sh
# compares what the built image holds with the lockfile.
COPY package.json bun.lock ./
RUN if [ ! -f bun.lock ]; then echo "no bun.lock in the runner stage: refusing to install" >&2; exit 1; fi \
    && bun install --production --frozen-lockfile

COPY server ./server
# Pure progress projection (planned server use; the client consumes it today).
COPY shared ./shared
COPY content ./content
COPY migrations ./migrations
# One operator script, run only by a one-shot Kubernetes Job (docs/mcp-pilot-operator-runbook.md):
# `bun scripts/oauth-client.mjs <create|disable|list>`. It is not started by CMD and adds no
# route; it imports only server/ files already copied above and ./package.json.
COPY scripts/oauth-client.mjs scripts/provision-reviewer.mjs ./scripts/
COPY --from=builder /app/client/dist ./client/dist
# server/spa.mjs renders course pages with the client's own head-tag builder
# and route list, and checks course ids against the generated catalog. The
# server refuses to boot without them, so they ship next to client/dist.
COPY --from=builder /app/client/src/seo ./client/src/seo
COPY --from=builder /app/client/src/course-catalog.json ./client/src/course-catalog.json
# Internal eligible bundle, catalogue and hash manifest for the opt-in local MCP
# adapter (ACADEMY_MCP=on). Outside client/dist, so never served statically;
# flag-off boot does not read it.
COPY --from=builder /app/server/generated ./server/generated

EXPOSE 8080

USER bun

CMD ["bun", "run", "server/index.mjs"]
