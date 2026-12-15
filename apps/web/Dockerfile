# Console web (console.ivrm.jp) for app-01 — migration 案2 (G2).
#
# Build context is the repository root, because apps/web is a pnpm
# workspace package and needs the root lockfile:
#   docker build -f apps/web/Dockerfile -t ivrm-dashboard-web:<sha> .
#
# The image is pushed to ECR (ivrm/dashboard-web) and run on app-01 via
# deploy/postgrest/docker-compose.web.yml. See that file for runtime env.

FROM node:24-alpine AS base
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
WORKDIR /repo

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web/package.json ./apps/web/package.json
RUN pnpm install --frozen-lockfile

FROM base AS builder
COPY --from=deps /repo/node_modules ./node_modules
COPY --from=deps /repo/apps/web/node_modules ./apps/web/node_modules
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/web ./apps/web
RUN pnpm --filter @ivrm/web build

FROM node:24-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Next.js standalone output: the traced server for the workspace package
# lands in apps/web/server.js inside the standalone tree.
COPY --from=builder --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=builder --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
USER node
EXPOSE 3000
CMD ["node", "apps/web/server.js"]
