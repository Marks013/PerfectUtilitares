# Wolfi supplies maintained glibc libraries and CPython security backports.
# Both stages share one interpreter; only the wheel environment crosses stages.
FROM cgr.dev/chainguard/wolfi-base@sha256:3a97cc2ccbb589a53d256882949da5ec51d043b5c832c8ceeea7e48c732a00ee AS python-base
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PIP_NO_CACHE_DIR=1
# Update the installed Wolfi inventory, including transitive packages, after
# selecting the reviewed CPython build and the security floors.
RUN apk add --no-cache python-3.13=3.13.18_git20261208-r0 ca-certificates-bundle \
      'glibc-2.44>=2.44-r30' 'ld-linux-2.44>=2.44-r30' \
      'glibc-2.44-locale-posix>=2.44-r30' 'libcrypt1-2.44>=2.44-r30' \
      'openssl-4.0-libcrypto>=4.0.4-r0' 'openssl-4.0-libssl>=4.0.4-r0' \
    && apk upgrade --no-cache

FROM python-base AS dependencies
RUN apk add --no-cache py3.13-pip \
    && python3.13 -m venv --without-pip /opt/solver
WORKDIR /app
COPY requirements.txt ./
RUN python3.13 -m pip --python /opt/solver install --require-hashes --only-binary=:all: -r requirements.txt \
    && python3.13 -m pip --python /opt/solver check

# Optional CI tools have their own target and never enter the runtime image.
FROM dependencies AS development
ENV PATH=/opt/solver/bin:$PATH
COPY development-requirements.txt ./
RUN /usr/bin/python3.13 -m pip --python /opt/solver install --require-hashes --only-binary=:all: -r development-requirements.txt \
    && /usr/bin/python3.13 -m pip --python /opt/solver check

FROM python-base AS runtime
ENV PATH=/opt/solver/bin:$PATH
COPY --from=dependencies /opt/solver /opt/solver
WORKDIR /app
RUN python -c 'from importlib.util import find_spec; from ortools.sat.python import cp_model; import numpy, pandas, ssl, sqlite3, zlib; from zoneinfo import ZoneInfo; assert ZoneInfo("America/Sao_Paulo"); assert ssl.create_default_context().get_ca_certs(); assert find_spec("pip") is None'
ARG SOURCE_REVISION=untracked
ARG BUILD_DATE=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="PerfectUtilitares Escalas Solver" \
      org.opencontainers.image.description="Otimizador de escalas do PerfectUtilitares" \
      org.opencontainers.image.source="https://github.com/Marks013/PerfectUtilitares" \
      org.opencontainers.image.version="0.1.0" \
      org.opencontainers.image.revision="${SOURCE_REVISION}" \
      org.opencontainers.image.created="${BUILD_DATE}"
COPY --chmod=0644 solver.py coverage_service_protection.py coverage_comparison.py hints.py optimization.py sunday_peak.py weekend_balance.py server.py control.py worker.py service_security.py service_operations.py \
     roster_records.py shift_rules.py responses.py labor_constraints.py coverage_model.py rest_goals.py cutover_rest.py \
     seed_hints.py seed_repairs.py consecutive_rests.py person_days.py person_weeks.py person_model.py \
     policy_reference.py policy-reference.json runtime_settings.py diagnostics.py leadership.py model_input.py planning_calendar.py rest_quality.py rest_configuration.py holiday_week.py absence_week.py ./
USER 1001:1001
RUN python -B -c 'import solver; from sunday_peak import build_sunday_peaks; from planning_calendar import planning_week_start; assert callable(build_sunday_peaks); assert planning_week_start("2026-12-13", {"planningWeekStartsOn": "SUNDAY"}) == "2026-12-13"'
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health',timeout=3).read()"]
CMD ["python", "server.py"]
