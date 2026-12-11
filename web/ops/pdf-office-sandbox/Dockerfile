# syntax=docker/dockerfile:1.7
FROM cgr.dev/chainguard/wolfi-base:latest@sha256:f451ed0bb366a673c00f8c785c525714aee443096c7e2376b7b98aa0b74c88d7
USER root
# Wolfi moved Node.js 24 to its enterprise repository. Keep a signed public LTS package.
RUN set -eu; \
    apk -U upgrade --no-cache; \
    apk add --no-cache 'libreoffice-26.8=26.8.3.1-r0' 'nodejs-26=26.15.0-r0' \
      'openssl-4.0-libcrypto>=4.0.4-r0' 'openssl-4.0-libssl>=4.0.4-r0' \
      'font-liberation=2.1.5-r7' 'ttf-dejavu=2.37-r10'; \
    addgroup -g 1001 pdf-office; \
    adduser -D -H -u 1001 -G pdf-office -h /tmp -s /sbin/nologin pdf-office; \
    mkdir -p /run/pdf-office; chown 1001:1001 /run/pdf-office; \
    if ! test -x /usr/bin/soffice; then \
      test -x /usr/lib/libreoffice/program/soffice; \
      ln -s /usr/lib/libreoffice/program/soffice /usr/bin/soffice; \
    fi
WORKDIR /app
COPY --chmod=0444 server.mjs healthcheck.mjs ./
ENV HOME=/tmp LANG=C.UTF-8 PDF_OFFICE_SOCKET=/run/pdf-office/convert.sock
ARG SOURCE_REVISION=unknown
ARG BUILD_DATE=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="PerfectUtilitares PDF Office Sandbox" \
      org.opencontainers.image.description="Isolated Word and Excel to PDF converter" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
USER 1001:1001
RUN node --version && soffice --version \
    && ! command -v npm && ! command -v corepack && ! command -v yarn
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 CMD ["node", "/app/healthcheck.mjs"]
CMD ["node", "/app/server.mjs"]
