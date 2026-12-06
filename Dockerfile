# Docker CLI only (no daemon): proxy-tech talks to the host daemon through a mounted socket in sandbox mode.
FROM docker:27-cli AS dockercli

FROM node:22-bookworm
RUN npm i -g pnpm@10 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ git && rm -rf /var/lib/apt/lists/*
COPY --from=dockercli /usr/local/bin/docker /usr/local/bin/docker
WORKDIR /app
COPY . .
RUN pnpm install --no-frozen-lockfile && chown -R node:node /app
# Services run as the unprivileged `node` user (uid 1000); compose may override with LL_UID:LL_GID.
ENV HOME=/tmp
USER node
# which service to run is chosen by `command:` in docker-compose.yml
