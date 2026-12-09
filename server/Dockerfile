# imessage-server: the BlueBubbles-compatible API (README). Node 22 on Debian
# so better-sqlite3 uses its prebuilt binary.
FROM node:22-bookworm-slim
LABEL org.opencontainers.image.source=https://github.com/azoff/imessage-server \
      org.opencontainers.image.description="BlueBubbles-compatible iMessage API server" \
      org.opencontainers.image.licenses=Apache-2.0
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
