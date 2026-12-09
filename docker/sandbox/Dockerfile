# Reference sandbox image for TECH_SANDBOX_MODE=docker. Runs as uid 1000 (matches SANDBOX_USER default).
FROM node:22-bookworm-slim
RUN mkdir -p /workspace /opt/ll && chown 1000:1000 /workspace
COPY run.mjs /opt/ll/run.mjs
USER 1000:1000
WORKDIR /workspace
ENTRYPOINT ["node", "/opt/ll/run.mjs"]
