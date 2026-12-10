# relay-proxy: the engine's RELAY_HOST in front of a registration relay (README).
FROM python:3.12-alpine
LABEL org.opencontainers.image.source=https://github.com/azoff/imessage-server \
      org.opencontainers.image.description="Registration relay proxy for imessage-engine" \
      org.opencontainers.image.licenses=Apache-2.0
WORKDIR /app
COPY relay_proxy.py .
# /data/registry.json holds the relay device's identity: keep it on a volume, never delete it.
ENV REGISTRY_PATH=/data/registry.json PYTHONUNBUFFERED=1
USER 1000
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s \
  CMD python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"
CMD ["python", "-I", "relay_proxy.py"]
