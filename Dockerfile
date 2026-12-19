# syntax=docker/dockerfile:1
# One image: the API, the MCP endpoint and the built web app.
# The stages that build run on the builder's own processor, whatever the image is for.
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS base
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
COPY shared/package.json shared/
COPY server/package.json server/
COPY web/package.json web/

FROM base AS build
RUN npm ci
COPY tsconfig.base.json ./
COPY shared shared
COPY server server
COPY web web
RUN npm run build

FROM base AS modules
ARG TARGETARCH
# Only sharp has a part for each processor, and npm gets the target's.
RUN npm ci --omit=dev --workspace=server --workspace=shared --os=linux --libc=musl --cpu="$([ "$TARGETARCH" = amd64 ] && echo x64 || echo "$TARGETARCH")"

FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33
# New volumes take their folders' mode from here: APP_UID may be anyone, and nobody else is in this container.
# pg_dump and pg_restore, of the database's own major version. npm isn't needed to run.
RUN apk upgrade --no-cache && apk add --no-cache postgresql19-client \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /opt/yarn* \
  && install -d -m 755 /data && install -d -m 1777 /data/files /data/backups
WORKDIR /app
ENV NODE_ENV=production FILES_PATH=/data/files BACKUPS_PATH=/data/backups
COPY --from=modules /app/node_modules node_modules
COPY --from=build /app/shared/package.json shared/package.json
COPY --from=build /app/shared/dist shared/dist
COPY --from=build /app/server/package.json server/package.json
COPY --from=build /app/server/dist server/dist
COPY --from=build /app/web/dist web/dist
COPY server/migrations server/migrations
COPY LICENSE ./
# Last, so that a new version changes only this.
ARG APP_VERSION=dev
ENV APP_VERSION=$APP_VERSION
USER node
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=5s --start-period=60s CMD ["node", "-e", "fetch('http://127.0.0.1:8080/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "server/dist/main.js"]
