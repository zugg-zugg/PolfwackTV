# Debian trixie is required: the WebRTC library needs glibc 2.38 or newer.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389

# Held to 7.1.x, so rebuilding picks up security fixes but not a new major version.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates "ffmpeg=7:7.1.*" \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
# Every native library ships prebuilt, so no install scripts or compilers are needed.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY test ./test

# Fail the build, not the stream, if a native library cannot load on this machine.
RUN node --input-type=module -e "\
  await import('@dank074/discord-video-stream'); \
  await import('node-av'); \
  new (await import('better-sqlite3')).default(':memory:'); \
  process.exit(0)"

# The named volume copies this folder's owner the first time it is used.
RUN mkdir /data && chown node:node /data
USER node
