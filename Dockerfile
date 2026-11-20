FROM node:22-bookworm
RUN npm i -g pnpm@10 && apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN pnpm install --no-frozen-lockfile
# which service to run is chosen by `command:` in docker-compose.yml
