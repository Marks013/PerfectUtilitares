# PERFECT_PDF_FULL32_V2_2
# PERFECT_PDF_ADAPTIVE_V4_2

# Keep pinned Alpine releases and signature checks; permit an official HTTPS
# mirror when the default CDN is unreachable from the build network.
ARG ALPINE_APK_MIRROR=dl-cdn.alpinelinux.org
# CVE-2026-38754: busybox 1.37.0-r33 is in aports 3.24-stable but not yet in its binary index.
# Edge carries the fix with the same musl 1.2.6; go back to 3.24 main once it serves >=1.37.0-r33.
FROM public.ecr.aws/docker/library/node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0 AS base
ARG ALPINE_APK_MIRROR
RUN case "$ALPINE_APK_MIRROR" in dl-cdn.alpinelinux.org|dl-3.alpinelinux.org) ;; *) exit 64 ;; esac \
    && sed -i "s|https://dl-cdn.alpinelinux.org/alpine/|https://${ALPINE_APK_MIRROR}/alpine/|g" /etc/apk/repositories \
    && apk add --no-cache 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' 'zlib>=1.3.2-r1' libc6-compat openssl vips \
    && apk add --no-cache --repository "https://${ALPINE_APK_MIRROR}/alpine/edge/main" \
      'busybox>=1.37.0-r33' 'busybox-binsh>=1.37.0-r33' 'ssl_client>=1.37.0-r33'
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 \
    NPM_CONFIG_UPDATE_NOTIFIER=false

FROM public.ecr.aws/docker/library/alpine:3.24.1@sha256:28bd5fe8b56d1bd048e5babf5b10710ebe0bae67db86916198a6eec434943f8b AS node-runtime-base
ARG ALPINE_APK_MIRROR
RUN case "$ALPINE_APK_MIRROR" in dl-cdn.alpinelinux.org|dl-3.alpinelinux.org) ;; *) exit 64 ;; esac \
    && sed -i "s|https://dl-cdn.alpinelinux.org/alpine/|https://${ALPINE_APK_MIRROR}/alpine/|g" /etc/apk/repositories \
    && apk add --no-cache 'musl>=1.2.6-r3' 'musl-utils>=1.2.6-r3' 'zlib>=1.3.2-r1' ca-certificates libc6-compat libstdc++ openssl \
    && apk add --no-cache --repository "https://${ALPINE_APK_MIRROR}/alpine/edge/main" \
      'busybox>=1.37.0-r33' 'busybox-binsh>=1.37.0-r33' 'ssl_client>=1.37.0-r33'
COPY --from=base /usr/local/bin/node /usr/local/bin/node
RUN test "$(node --version)" = "v24.24.0"
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1

FROM node-runtime-base AS runtime-base
RUN apk add --no-cache vips 'libexpat>=2.10.0-r0'

FROM base AS deps
COPY package*.json ./
# npm ci invokes preinstall before the full application source is copied.
COPY scripts/check-toolchain.mjs ./scripts/check-toolchain.mjs
RUN --mount=type=cache,target=/root/.npm npm ci

FROM base AS migrator-deps
COPY ops/migrator/package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true npm ci --omit=dev

FROM base AS pdf-worker-deps
COPY ops/pdf-worker/package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true npm ci --omit=dev

FROM deps AS prisma-generated
COPY prisma7.config.ts ./
COPY prisma ./prisma
# O contrato do Prisma 8 é versionado (src/generated/contract) e conferido na qualidade.
RUN PRISMA_ALLOW_LOCAL_FALLBACK=true npm run prisma7:generate

FROM base AS builder
ARG AUTH_URL=http://localhost:3002
ARG NEXTAUTH_URL=http://localhost:3002
ARG APP_URL=http://localhost:3002
ARG CONTACT_EMAIL=admin@perfectutilitares.com
ARG GOOGLE_SITE_VERIFICATION
ARG NEXT_PUBLIC_SENTRY_DSN
ARG SENTRY_ORG
ARG SENTRY_PROJECT
ARG SOURCE_REVISION=untracked
ARG BUILD_DATE=1970-01-01T00:00:00Z
ENV AUTH_URL=$AUTH_URL
ENV NEXTAUTH_URL=$NEXTAUTH_URL
ENV APP_URL=$APP_URL
ENV CONTACT_EMAIL=$CONTACT_EMAIL
ENV GOOGLE_SITE_VERIFICATION=$GOOGLE_SITE_VERIFICATION
ENV NEXT_PUBLIC_SENTRY_DSN=$NEXT_PUBLIC_SENTRY_DSN
ENV SENTRY_ORG=$SENTRY_ORG
ENV SENTRY_PROJECT=$SENTRY_PROJECT
ENV SOURCE_REVISION=$SOURCE_REVISION
ENV BUILD_DATE=$BUILD_DATE
COPY --from=prisma-generated /app/node_modules ./node_modules
COPY . .
COPY --from=prisma-generated /app/src/generated/prisma ./src/generated/prisma
RUN --mount=type=cache,id=perfectutilitares-next-cache,target=/app/.next/cache,sharing=locked \
    --mount=type=secret,id=sentry_auth_token,required=false \
    if [ -f /run/secrets/sentry_auth_token ]; then \
      export SENTRY_AUTH_TOKEN="$(cat /run/secrets/sentry_auth_token)"; \
    fi; \
    npm run setup:env && npm run sync:check && npm run sync:pdfjs && npm run build:ferias-worker && npm run build:unimed-worker && npm exec -- next build && npm run postbuild && \
    find /app/.next/standalone -maxdepth 1 -type f \
      \( -name '.env' -o -name '.env.*' \) -delete

FROM node-runtime-base AS migrator
ENV NODE_ENV=production
COPY --from=migrator-deps --chown=1000:1000 /app/node_modules ./node_modules
COPY ops/migrator/package*.json ./
COPY prisma7.config.ts ./
COPY tsconfig.json ./
COPY prisma ./prisma
COPY --from=prisma-generated /app/src/generated/prisma ./src/generated/prisma
COPY scripts ./scripts
COPY src/lib/jornada ./src/lib/jornada
COPY src/lib/prisma-adapter.ts ./src/lib/prisma-adapter.ts
COPY src/lib/auth/password.ts ./src/lib/auth/password.ts
COPY src/lib/system/seed-admin.ts ./src/lib/system/seed-admin.ts
COPY src/lib/unimed/defaults.ts ./src/lib/unimed/defaults.ts
ARG SOURCE_REVISION=untracked
ARG BUILD_DATE=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="PerfectUtilitares Migrator" \
      org.opencontainers.image.description="Migracoes e inicializacao do PerfectUtilitares" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
USER 1000:1000
CMD ["node", "node_modules/@prisma/prisma7/build/prisma7.js", "migrate", "deploy"]

FROM prisma-generated AS pdf-worker-builder
COPY prisma7.config.ts tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build:pdf-worker

FROM runtime-base AS pdf-runtime
ENV NODE_ENV=production
RUN apk add --no-cache \
    font-dejavu \
    font-liberation \
    'giflib>=5.2.2-r2' \
    ghostscript \
    jbig2enc \
    python3 \
    pngquant \
    poppler-utils \
    qpdf \
    unpaper \
    tesseract-ocr \
    tesseract-ocr-data-eng \
    tesseract-ocr-data-por

FROM pdf-runtime AS pdf-office-deps
USER root
RUN apk add --no-cache py3-pip
COPY ops/pdf-worker/office-requirements.txt ops/pdf-worker/runtime-requirements.txt /tmp/
# Pillow 13.0.0 can crash inside ImageMath (CVE-2026-137940) and has no fixed
# release yet. Nothing here uses that module, so both venvs ship without it.
# Drop the removal together with the audit exception when Pillow is updated.
RUN --mount=type=cache,id=perfectutilitares-office-pip-py314-arm64,target=/root/.cache/pip,sharing=locked \
    python3 -m venv /opt/pdf-runtime \
    && /opt/pdf-runtime/bin/pip install --require-hashes --only-binary=:all: -r /tmp/runtime-requirements.txt \
    && /opt/pdf-runtime/bin/pip check \
    && /opt/pdf-runtime/bin/python3 -c 'from importlib.metadata import version; import ocrmypdf, pikepdf; assert [version(name) for name in ("pillow", "cryptography", "setuptools")] == ["13.0.0", "50.0.2", "84.2.1"]' \
    && /opt/pdf-runtime/bin/ocrmypdf --version \
    && python3 -m venv /opt/pdf-office \
    && /opt/pdf-office/bin/pip install --require-hashes --only-binary=:all: -r /tmp/office-requirements.txt \
    && /opt/pdf-office/bin/pip check \
    && /opt/pdf-office/bin/python3 -c 'from importlib.metadata import version; import pdfplumber, openpyxl, docx; from pypdfium2 import raw; assert callable(raw.FPDFTextObj_GetTextRenderMode); assert [version(name) for name in ("pillow", "cryptography")] == ["13.0.0", "50.0.2"]' \
    && /opt/pdf-runtime/bin/python3 -m pip uninstall --yes pip \
    && /opt/pdf-office/bin/python3 -m pip uninstall --yes pip \
    && rm /opt/pdf-runtime/lib/python3.14/site-packages/PIL/ImageMath.py \
      /opt/pdf-runtime/lib/python3.14/site-packages/PIL/_imagingmath.* \
      /opt/pdf-office/lib/python3.14/site-packages/PIL/ImageMath.py \
      /opt/pdf-office/lib/python3.14/site-packages/PIL/_imagingmath.* \
    && /opt/pdf-runtime/bin/python3 -c 'from importlib.util import find_spec; import ocrmypdf, img2pdf, pikepdf, pi_heif; assert [find_spec(name) for name in ("pip", "PIL.ImageMath", "PIL._imagingmath")] == [None] * 3' \
    && /opt/pdf-runtime/bin/ocrmypdf --version \
    && /opt/pdf-office/bin/python3 -c 'from importlib.util import find_spec; import pdfplumber, openpyxl, docx; assert [find_spec(name) for name in ("pip", "PIL.ImageMath", "PIL._imagingmath")] == [None] * 3'

FROM pdf-runtime AS pdf-worker
# Keep security fixes even when an older PDF runtime layer is reused.
# cups-libs (CVE-2026-55453) also comes from edge until 3.24 main serves >=2.4.20.
RUN apk add --no-cache 'zlib>=1.3.2-r1' 'dbus-libs>=1.16.6-r0' \
    && apk add --no-cache --repository https://dl-cdn.alpinelinux.org/alpine/edge/main 'sqlite-libs>=3.54.1-r1' 'cups-libs>=2.4.20-r0'
ENV PDF_OFFICE_PYTHON=/opt/pdf-office/bin/python3 \
    PDF_OFFICE_SCRIPT=/app/pdf-office/office-export.py \
    PATH=/opt/pdf-runtime/bin:$PATH \
    PIP_NO_CACHE_DIR=1 \
    PYTHONDONTWRITEBYTECODE=1
COPY --from=pdf-office-deps /opt/pdf-runtime /opt/pdf-runtime
COPY --from=pdf-office-deps /opt/pdf-office /opt/pdf-office
COPY --chmod=0444 src/lib/pdf/office-export.py src/lib/pdf/office-export-word.py src/lib/pdf/office-export-excel.py /app/pdf-office/
COPY --from=pdf-worker-deps --chown=1001:1001 /app/node_modules ./node_modules
COPY --from=pdf-worker-builder --chown=1001:1001 /app/dist ./dist
COPY --chmod=0444 src/lib/pdf/mono-xobject-resample.py ./mono-xobject-resample.py
COPY --chmod=0444 src/lib/pdf/jpeg-xobject-resample.py ./jpeg-xobject-resample.py
COPY ops/container-health/pdf-worker-healthcheck /usr/local/bin/pdf-worker-healthcheck
COPY ops/container-health/pdf-processor-healthcheck /usr/local/bin/pdf-processor-healthcheck
COPY --chmod=0444 ops/pdf-office-sandbox/healthcheck.mjs /app/pdf-office-healthcheck.mjs
# BuildKit applies COPY --chmod to the new directory too. Allow traversal
# without making the bundled Office scripts writable or executable.
RUN chmod 0555 /app/pdf-office /usr/local/bin/pdf-worker-healthcheck /usr/local/bin/pdf-processor-healthcheck \
    && command -v pngquant \
    && command -v unpaper \
    && test "$(command -v python3)" = "/opt/pdf-runtime/bin/python3" \
    && test "$(command -v ocrmypdf)" = "/opt/pdf-runtime/bin/ocrmypdf" \
    && test "$(head -n 1 /opt/pdf-runtime/bin/ocrmypdf)" = "#!/opt/pdf-runtime/bin/python3" \
    && ocr_languages="$(tesseract --list-langs)" \
    && printf '%s\n' "$ocr_languages" | grep -qx 'por' \
    && printf '%s\n' "$ocr_languages" | grep -qx 'eng' \
    && for package in py3-pillow py3-cryptography py3-setuptools; do \
      if apk info --exists "$package"; then \
        echo "Unexpected system Python package: $package" >&2; exit 1; \
      fi; \
    done
ARG SOURCE_REVISION=untracked
ARG BUILD_DATE=1970-01-01T00:00:00Z
ENV SOURCE_REVISION=${SOURCE_REVISION}
LABEL org.opencontainers.image.title="PerfectUtilitares PDF Worker" \
      org.opencontainers.image.description="Processador isolado de PDFs do PerfectUtilitares" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
USER 1001:1001
RUN for script in "$PDF_OFFICE_SCRIPT" /app/pdf-office/office-export-word.py /app/pdf-office/office-export-excel.py; do \
      test -r "$script" && test ! -w "$script" || { echo "Invalid PDF worker script permissions: $script" >&2; exit 1; }; \
    done
HEALTHCHECK --interval=60s --timeout=10s --start-period=45s --retries=3 CMD ["/usr/local/bin/pdf-worker-healthcheck"]
CMD ["node", "dist/pdf-worker.mjs"]

# Only the synthetic PDF→DOCX fidelity suite re-renders a generated DOCX locally.
# This target is never installed as the worker or included in Docker Compose.
FROM pdf-worker AS pdf-office-regression
USER root
RUN apk add --no-cache libreoffice-writer
USER 1001:1001

FROM runtime-base AS runner
RUN apk add --no-cache 'zlib>=1.3.2-r1'
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
COPY --from=builder --chown=1001:1001 /app/.next/standalone ./
COPY --from=builder --chown=1001:1001 /app/dist/ferias-workbook-worker.cjs ./dist/ferias-workbook-worker.cjs
COPY --from=builder --chown=1001:1001 /app/dist/unimed-workbook-worker.cjs ./dist/unimed-workbook-worker.cjs
COPY --from=builder --chown=1001:1001 /app/node_modules/@img ./node_modules/@img
COPY --from=builder --chown=1001:1001 /app/.next/static ./.next/static
COPY --from=builder --chown=1001:1001 /app/public ./public
COPY --from=builder --chown=1001:1001 /app/node_modules/pdfkit/js/data ./node_modules/pdfkit/js/data
COPY --from=builder --chown=1001:1001 /app/node_modules/pdfkit/js/data /ROOT/node_modules/pdfkit/js/data
COPY --from=builder --chown=1001:1001 /app/node_modules/pdfjs-dist/cmaps ./node_modules/pdfjs-dist/cmaps
COPY --from=builder --chown=1001:1001 /app/node_modules/pdfjs-dist/standard_fonts ./node_modules/pdfjs-dist/standard_fonts
COPY --from=builder --chown=1001:1001 /app/node_modules/pdfjs-dist/wasm ./node_modules/pdfjs-dist/wasm
COPY ops/container-health/app-readiness /usr/local/bin/app-readiness
RUN chmod 0555 /usr/local/bin/app-readiness
ARG SOURCE_REVISION=untracked
ARG BUILD_DATE=1970-01-01T00:00:00Z
ENV SOURCE_REVISION=${SOURCE_REVISION}
ENV BUILD_DATE=${BUILD_DATE}
LABEL org.opencontainers.image.title="PerfectUtilitares Web" \
      org.opencontainers.image.description="Aplicacao web do PerfectUtilitares" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
USER 1001:1001
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=5 CMD ["/usr/local/bin/app-readiness"]
CMD ["node", "server.js"]
