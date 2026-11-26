FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY apps/gateway/package.json apps/gateway/package.json
COPY apps/admin/package.json apps/admin/package.json
RUN npm ci --registry=https://registry.npmmirror.com/ --replace-registry-host=always --no-audit --no-fund
COPY apps apps
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

FROM build AS gateway
RUN sed -i 's|deb.debian.org|mirrors.aliyun.com|g; s|security.debian.org|mirrors.aliyun.com|g' /etc/apt/sources.list.d/debian.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && update-ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --registry=https://registry.npmmirror.com/ --replace-registry-host=always --no-audit --no-fund @openai/codex@0.164.0 \
    && mkdir -p /app/data /app/log /home/node/.codex \
    && chown -R node:node /app/data /app/log /home/node/.codex
ENV NODE_ENV=production GATEWAY_HOST=0.0.0.0 GATEWAY_DATA_DIR=/app/data
USER node
CMD ["node","apps/gateway/dist/main.js"]

FROM build AS admin
ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1
USER node
CMD ["npm","run","start","-w","@gateway/admin"]
