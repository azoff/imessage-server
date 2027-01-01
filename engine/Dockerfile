# imessage-engine: one registered iMessage device, headless. Hosts the
# OpenBubbles desktop backend (README, "How it works").
#
# Nothing from OpenBubbles is committed: the official Linux release is
# downloaded here, pinned by version and sha256 (Flathub's
# app.openbubbles.OpenBubbles pins the same digests), and only the jars and
# native libraries the engine loads are kept. A new release is a deliberate
# bump of all three ARGs, and may break the engine: it calls the backend's
# internal bindings, which carry no stability promise.
ARG OB_VERSION=2.0.0+236
ARG OB_RELEASE=v2.0.0+210
ARG OB_SHA256=039bbebe4c31aa32b4d16d891b1a88841e7c418419a6315a9ec516ff7c7605e7

FROM eclipse-temurin:21-jdk-noble@sha256:43151467884a80872f6b3683c08969a8d07188ce3d0c357da52bb7e931c350c1 AS ob
ARG OB_VERSION
ARG OB_RELEASE
ARG OB_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    enc() { printf '%s' "$1" | sed 's/+/%2B/g'; }; \
    curl -fsSL -o /tmp/ob.tar.gz \
      "https://github.com/OpenBubbles/site/releases/download/$(enc "$OB_RELEASE")/OpenBubbles-$(enc "$OB_VERSION")-linux-x64.tar.gz"; \
    echo "$OB_SHA256  /tmp/ob.tar.gz" | sha256sum -c -; \
    mkdir -p /tmp/ob /ob/lib; \
    tar -xzf /tmp/ob.tar.gz -C /tmp/ob; \
    app=/tmp/ob/OpenBubbles/lib/app; \
    for j in backend-jvm kotlin-stdlib-2.4.20 kotlinx-coroutines-core-jvm-1.11.0 atomicfu-jvm-0.33.0 \
             runtime-jvm-1.2.1 okio-jvm-3.18.1 jna-5.19.1 json-20240303; do \
      cp "$app/$j.jar" /ob/lib/; \
    done; \
    cp "$app/resources/librust_bridge.so" "$app/resources/libheifdec.so" /ob/lib/; \
    cp -r /tmp/ob/OpenBubbles/licenses /ob/licenses; \
    rm -rf /tmp/ob /tmp/ob.tar.gz

# Compiled with the Kotlin the backend was built with (its stdlib is 2.4.20).
FROM ob AS build
RUN set -eu; \
    curl -fsSL -o /tmp/kotlinc.zip https://github.com/JetBrains/kotlin/releases/download/v2.4.20/kotlin-compiler-2.4.20.zip; \
    echo "59e9ca74c7904ef2c122b12114937673ccce68de820a663f0ed66ccf8799e0b7  /tmp/kotlinc.zip" | sha256sum -c -; \
    unzip -q /tmp/kotlinc.zip -d /opt
COPY src/ /src/
RUN /opt/kotlinc/bin/kotlinc -jvm-target 21 -no-stdlib -Werror \
      -cp "$(ls /ob/lib/*.jar | tr '\n' ':')" $(find /src -name '*.kt') -d /engine.jar

# An optional diagnostic (QUICKRELAY_LOG). The compiler must be the one the backend was built with.
FROM rust:1.95.0-bookworm AS quickrelay-log
COPY quickrelay-log/ /src/
RUN cargo build --release --locked --manifest-path /src/Cargo.toml

FROM eclipse-temurin:21-jre-noble@sha256:d8c4be3c3bfbb003cf84ce7ad32dd73533cee8f21bd8a0a1f9a38eaddcdfd443
COPY --from=ob /ob /opt/openbubbles
COPY --from=build /engine.jar /opt/openbubbles/engine.jar
COPY --from=quickrelay-log /src/target/release/libquickrelay_log.so /opt/openbubbles/lib/
COPY launch.sh /usr/local/bin/imessage-engine
RUN chmod 755 /usr/local/bin/imessage-engine
USER 1000:1000
EXPOSE 3021
HEALTHCHECK --interval=30s --timeout=6s --start-period=30s CMD ["/usr/local/bin/imessage-engine", "--healthcheck"]
ENTRYPOINT ["/usr/local/bin/imessage-engine"]
