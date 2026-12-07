# One image, many processes: ROLE picks what a container is (see docker-compose.yml).

# ---- React web app -------------------------------------------------------------
FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build

# ---- backend (TypeScript -> dist) ----------------------------------------------
FROM node:22-alpine AS build
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY backend/ ./
RUN npm run build

# ---- tools: tests, scenario runner, load test (has dev deps + docker cli) -------
FROM build AS tools
RUN apk add --no-cache docker-cli docker-cli-compose
ENV MIGRATIONS_DIR=/app/migrations
ENTRYPOINT ["npx", "tsx"]

# ---- runtime ---------------------------------------------------------------------
FROM node:22-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production MIGRATIONS_DIR=/app/migrations WEB_DIR=/app/web
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /app/dist ./dist
COPY backend/migrations ./migrations
COPY --from=web /web/dist ./web
USER node
EXPOSE 3000
CMD ["node", "dist/src/main.js"]
