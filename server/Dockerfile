# imessage-server: the BlueBubbles-compatible API (README). Node 22 on Debian
# so better-sqlite3 uses its prebuilt binary.
FROM node:22-trixie-slim
LABEL org.opencontainers.image.source=https://github.com/azoff/imessage-server \
      org.opencontainers.image.description="BlueBubbles-compatible iMessage API server" \
      org.opencontainers.image.licenses=Apache-2.0
# libheif turns HEIC photos into JPEG for apps that can't show HEIC (src/heic.js); 1.15 in Debian 12 can't read newer iPhone photos.
# ffmpeg turns voice messages (Opus in CAF) into .m4a, which every client plays (src/audio.js)
RUN apt-get update && apt-get install -y --no-install-recommends libheif-examples libheif-plugin-libde265 ffmpeg \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src/ src/
ENV NODE_ENV=production
USER node
EXPOSE 1234 1235
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:1235/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/main.js"]
