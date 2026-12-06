# Reviewer agent image. Build from the repository root:
#   docker build -f agents/reviewer/Dockerfile -t unruggable-reviewer .
# Runs as a non-root user; see agents/reviewer/README.md for the run command and resource limits.

# oven/bun:1.4.4-slim (Debian), pinned by digest
FROM oven/bun:1.4.4-slim@sha256:1846adf22496bd711036aae8be147e57bdebbaea2e5264e3e0b5af1db187d9a4

ARG TARGETARCH
ARG SYFT_VERSION=1.57.2
ARG SYFT_SHA256_AMD64=ad92bd3ec1b94a3df01d4d0aec199afa9c42b72e86da436ff5f837914d32706b
ARG SYFT_SHA256_ARM64=8efe605309c98798e1ee0cffdcf8c05ca26819b4cd44c0b03650f1e963e9bdb6
ARG GRYPE_VERSION=0.122.1
ARG GRYPE_SHA256_AMD64=f1ba7e2917ee1395618de20a98da0aa7c0fb1788927797651047c50502a37538
ARG GRYPE_SHA256_ARM64=819e5be3d9516432fedb7b6b56df7306c3a16607606dfc05826eefbb00e471da

# xz for .tar.xz image archives; curl and certificates for the tool downloads (curl is removed afterwards)
RUN apt-get update \
 && apt-get install -y --no-install-recommends xz-utils ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*

# syft and grype release tarballs, each checked against its pinned SHA-256 before it is unpacked
RUN set -eu; \
    case "${TARGETARCH:-amd64}" in \
      amd64) syft_sha="$SYFT_SHA256_AMD64"; grype_sha="$GRYPE_SHA256_AMD64"; arch=amd64 ;; \
      arm64) syft_sha="$SYFT_SHA256_ARM64"; grype_sha="$GRYPE_SHA256_ARM64"; arch=arm64 ;; \
      *) echo "unsupported arch ${TARGETARCH}"; exit 1 ;; \
    esac; \
    cd /tmp; \
    curl -fsSLo syft.tgz "https://github.com/anchore/syft/releases/download/v${SYFT_VERSION}/syft_${SYFT_VERSION}_linux_${arch}.tar.gz"; \
    echo "${syft_sha}  syft.tgz" | sha256sum -c -; \
    curl -fsSLo grype.tgz "https://github.com/anchore/grype/releases/download/v${GRYPE_VERSION}/grype_${GRYPE_VERSION}_linux_${arch}.tar.gz"; \
    echo "${grype_sha}  grype.tgz" | sha256sum -c -; \
    tar -xzf syft.tgz -C /usr/local/bin syft; \
    tar -xzf grype.tgz -C /usr/local/bin grype; \
    rm -f syft.tgz grype.tgz; \
    apt-get purge -y curl && apt-get autoremove -y; \
    syft version >/dev/null && grype version >/dev/null && xz --version >/dev/null

RUN useradd --system --uid 10001 --create-home --home-dir /home/reviewer reviewer \
 && mkdir -p /data && chown reviewer /data

WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --ignore-scripts
# gateway/ provides `redact`; it reads contracts/script/chains.json at import
COPY agents ./agents
COPY reviews ./reviews
COPY gateway ./gateway
COPY contracts/script/chains.json ./contracts/script/chains.json

USER reviewer
ENV DATA_DIR=/data \
    GRYPE_DB_CACHE_DIR=/home/reviewer/.cache/grype \
    TMPDIR=/tmp \
    PORT=8080
EXPOSE 8080
CMD ["bun", "agents/reviewer/main.ts"]
