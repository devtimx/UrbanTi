# syntax=docker/dockerfile:1.7

# UrbanTi by DevTiMx - multi-stage build for API, Web PWA and E2E runner.
# Targets: api (Express + migrations), web (nginx static PWA), e2e (sync E2E).

FROM node:24-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared-domain/package.json packages/shared-domain/
COPY apps/client-app/package.json apps/client-app/
COPY apps/api-server/package.json apps/api-server/
RUN npm ci

FROM deps AS build
COPY . .
RUN npm run build

FROM node:24-bookworm-slim AS api
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/packages/shared-domain ./packages/shared-domain
COPY apps/api-server/package.json ./apps/api-server/package.json
COPY --from=build /app/apps/api-server/dist ./apps/api-server/dist
COPY --from=build /app/apps/api-server/drizzle ./apps/api-server/drizzle
WORKDIR /app/apps/api-server
EXPOSE 3000
USER node
# Migrations are idempotent and read-only against the image; the compose E2E
# profile overrides this command to also seed the demo tenant.
CMD ["sh", "-c", "node dist/migrate.js && exec node dist/server.js"]

FROM nginx:1.27-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/apps/client-app/dist /usr/share/nginx/html
EXPOSE 80
HEALTHCHECK --interval=5s --timeout=3s --retries=12 CMD wget -q -O /dev/null http://127.0.0.1/ || exit 1

FROM node:24-bookworm-slim AS e2e
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY e2e ./e2e
CMD ["node", "e2e/sync.e2e.mjs"]
