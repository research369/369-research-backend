# Stage-only deployment context; application sources remain byte-identical.
FROM node:22-bookworm-slim
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends poppler-utils ca-certificates \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --include=dev
COPY . .
ENV NODE_ENV=production DOTENV_CONFIG_PATH=/dev/null
CMD ["sh", "deploy-staging/start.sh"]
