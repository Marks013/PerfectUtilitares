FROM postgres:17.12-trixie@sha256:97fb53376be3e4fb1a8a61421daa69dcc3bf2fa39bda3259f5245f9a455af1a9 AS upstream-entrypoint
FROM cgr.dev/chainguard/wolfi-base@sha256:771146c2dfc880902a185f060c3db5571473c46b267edd98c3119c83068dfb61 AS base
RUN apk upgrade --no-cache
FROM base AS build
RUN apk add --no-cache build-base binutils bison flex perl pkgconf curl ca-certificates-bundle bzip2 tzdata \
    openssl-dev icu-dev libxml2-dev readline-dev zlib-dev lz4-dev zstd-dev
WORKDIR /build
RUN curl --fail --silent --show-error --location --retry 2 --proto '=https' \
    https://ftp.postgresql.org/pub/source/v17.12/postgresql-17.12.tar.bz2 -o postgresql-17.12.tar.bz2 \
    && echo '9cf136a703d8ee2f83465c43be4e9e8e7930c82b0bfba13be7e2537be769ac55  postgresql-17.12.tar.bz2' | sha256sum -c - \
    && tar -xjf postgresql-17.12.tar.bz2
WORKDIR /build/postgresql-17.12
RUN ./configure --prefix=/opt/postgresql --with-openssl --with-icu --with-libxml --with-lz4 --with-zstd --with-system-tzdata=/usr/share/zoneinfo \
    && make -j2 \
    && make install-strip \
    && install -D -m 0644 COPYRIGHT /opt/postgresql/share/licenses/postgresql/COPYRIGHT \
    && make -j2 -C contrib/pg_trgm \
    && make -C contrib/pg_trgm install \
    && make -j2 -C contrib/btree_gist \
    && make -C contrib/btree_gist install

FROM base AS runtime
RUN apk add --no-cache bash coreutils findutils gzip xz zstd libssl3 libcrypto3 so:libxml2.so.16 libicu79 readline zlib so:liblz4.so.1 so:libzstd.so.1 su-exec tzdata glibc-locale-en \
    && addgroup -g 999 postgres \
    && adduser -D -H -s /bin/bash -u 999 -G postgres postgres \
    && install -d -o postgres -g postgres -m 1777 /var/lib/postgresql /run/postgresql \
    && mkdir -p /docker-entrypoint-initdb.d /usr/local/bin \
    && ln -s "$(command -v su-exec)" /usr/local/bin/gosu
COPY --from=build /opt/postgresql /opt/postgresql
COPY --from=upstream-entrypoint /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
ENV PATH=/opt/postgresql/bin:/usr/local/bin:/usr/bin:/bin:/sbin LANG=en_US.utf8 PGDATA=/var/lib/postgresql/data
# The database speaks TCP on its Compose network; no host port is published.
RUN config="$(pg_config --sharedir)/postgresql.conf.sample" \
    && sed -Ei "s/^#(listen_addresses)[[:space:]]*=.*/\1 = '*'/" "$config" \
    && grep -Fx "listen_addresses = '*'" "$config" \
    && postgres --version && pg_dump --version && test "$(gosu postgres id -u)" = 999
ARG SOURCE_REVISION
ARG BUILD_DATE
LABEL org.opencontainers.image.title="PerfectUtilitares PostgreSQL" \
      org.opencontainers.image.description="PostgreSQL 17 com extensões de busca e escalas" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="17.12" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
STOPSIGNAL SIGINT
ENTRYPOINT ["/usr/local/bin/docker-entrypoint.sh"]
CMD ["postgres"]
