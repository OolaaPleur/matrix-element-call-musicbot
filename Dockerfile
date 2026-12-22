FROM docker.io/library/node:24-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive

# ffmpeg: audio; python3 + venv: yt-dlp and the call worker's patch; procps: the healthcheck uses pgrep
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    python3 \
    python3-venv \
    procps \
    ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

ENV VIRTUAL_ENV=/opt/venv
ENV PATH="/opt/venv/bin:$PATH"

RUN python3 -m venv /opt/venv \
    && pip install --no-cache-dir --upgrade pip \
    && pip install --no-cache-dir -U yt-dlp

# The bot: exact versions from package-lock.json. The install script of @matrix-org/matrix-sdk-crypto-nodejs
# downloads the native crypto library for the image's platform (amd64 / arm64).
COPY package.json package-lock.json /app/
RUN npm ci --omit=dev --ignore-scripts=false \
    && node -e "require('@matrix-org/matrix-sdk-crypto-nodejs')" \
    && npm cache clean --force

# The call worker
COPY --from=docker.io/oven/bun:1.4.3-debian /usr/local/bin/bun /usr/local/bin/bun
COPY call_worker/package.json call_worker/bun.lock /app/call_worker/
COPY call_worker/patches /app/call_worker/patches
RUN bun install --cwd /app/call_worker --frozen-lockfile --production \
    && python3 /app/call_worker/patches/apply-pr768.py

COPY . /app

# Same uid as the Python image, so the existing musicbot_data / musicbot_cache / musicbot_logs volumes stay writable
RUN useradd -m -u 10001 musicbot \
    && mkdir -p /app/logs /app/data /app/cache \
    && chown -R musicbot:musicbot /app

USER musicbot

# Tells the setup how to say "start the bot".
ENV BOT_IN_DOCKER=1
ENV NODE_ENV=production

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD pgrep -f "node src/main.ts" > /dev/null || exit 1

CMD ["node", "src/main.ts"]
