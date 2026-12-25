#!/bin/sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SWAP_SIZE_GIB=${SWAP_SIZE_GIB:-8}
# Prefixo dos destinos; vazio no servidor, um diretório temporário nos testes.
ROOT=${INSTALL_ROOT:-}
BACKUP_DIR="$ROOT/var/backups/perfectutilitares-server-protection/$(date -u +%Y%m%dT%H%M%SZ)-$$"
check_only=false
differences=0
conf_errors=0
CONF="$ROOT/etc/perfectutilitares-backup.conf"
BACKUP_UNIT=perfectutilitares-backup.service

case "$#:${1:-}" in
  0:) ;;
  1:--check) check_only=true ;;
  *) printf 'Uso: %s [--check]\n' "$0" >&2; exit 2 ;;
esac

# Instala um arquivo do repositório. O que já existe no host e é diferente é
# listado e copiado antes de ser substituído.
put() {
  target="$ROOT$3"
  if [ ! -e "$target" ]; then
    differences=1
    printf 'NOVO: %s\n' "$3"
  elif ! cmp -s "$SCRIPT_DIR/$2" "$target"; then
    differences=1
    printf 'DIFERENTE: %s\n' "$3"
    if [ "$check_only" = false ]; then
      mkdir -p -m 0700 "$BACKUP_DIR"
      mkdir -p "$BACKUP_DIR$(dirname -- "$3")"
      cp -p -- "$target" "$BACKUP_DIR$3"
    fi
  fi
  [ "$check_only" = true ] || install -D -m "$1" "$SCRIPT_DIR/$2" "$target"
}

put_all() {
  put 0755 server-resource-guard /usr/local/sbin/server-resource-guard
  put 0644 server-resource-guard.service /etc/systemd/system/server-resource-guard.service
  put 0644 server-resource-guard.timer /etc/systemd/system/server-resource-guard.timer
  put 0755 perfectutilitares-maintenance /usr/local/sbin/perfectutilitares-maintenance
  put 0644 perfectutilitares-maintenance.service /etc/systemd/system/perfectutilitares-maintenance.service
  put 0644 perfectutilitares-maintenance.timer /etc/systemd/system/perfectutilitares-maintenance.timer
  put 0755 perfectutilitares-backup /usr/local/sbin/perfectutilitares-backup
  put 0755 perfectutilitares-backup-verify /usr/local/sbin/perfectutilitares-backup-verify
  put 0755 perfectutilitares-restore /usr/local/sbin/perfectutilitares-restore
  put 0644 perfectutilitares-backup-host-files.py /usr/local/sbin/perfectutilitares-backup-host-files.py
  put 0644 perfectutilitares-restore-runtime-grants.sql /usr/local/sbin/perfectutilitares-restore-runtime-grants.sql
  put 0755 validate-observability-env.mjs /usr/local/sbin/validate-perfectutilitares-observability
  put 0644 perfectutilitares-backup.service /etc/systemd/system/perfectutilitares-backup.service
  put 0644 perfectutilitares-backup.timer /etc/systemd/system/perfectutilitares-backup.timer
  put 0644 perfectutilitares-backup-verify.service /etc/systemd/system/perfectutilitares-backup-verify.service
  put 0644 perfectutilitares-backup-verify.timer /etc/systemd/system/perfectutilitares-backup-verify.timer
  put 0644 perfectutilitares-backup-freshness.service /etc/systemd/system/perfectutilitares-backup-freshness.service
  put 0644 perfectutilitares-backup-freshness.timer /etc/systemd/system/perfectutilitares-backup-freshness.timer
}

# Valor de uma chave do .conf como o EnvironmentFile o entrega (última vence).
conf_value() {
  sed -n "s/^[[:space:]]*$1=//p" "$CONF" | tail -n 1 |
    sed -e 's/[[:space:]]*$//' -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'\$/\1/"
}

# ReadWritePaths da unidade do repositório somado ao dos drop-ins do host.
writable_paths() {
  set -- "$SCRIPT_DIR/$BACKUP_UNIT"
  for dropin in "$ROOT/etc/systemd/system/$BACKUP_UNIT.d/"*.conf; do
    [ ! -f "$dropin" ] || set -- "$@" "$dropin"
  done
  awk '/^ReadWritePaths=/ { sub(/^[^=]*=/, ""); list = $0 == "" ? "" : list " " $0 } END { print list }' "$@"
}

require_writable() {
  case "$2" in
    /*)
      resolved=$(realpath -m -- "$2")
      for allowed in $(writable_paths); do
        allowed=${allowed#[-+]}
        case "$resolved/" in "${allowed%/}"/*) return 0 ;; esac
      done
      ;;
  esac
  printf 'CONF: %s=%s fica fora das pastas graváveis da unidade de backup\n' "$1" "$2"
  conf_errors=1
}

# A unidade deixa o sistema somente leitura: um caminho do .conf fora do que ela
# libera faria o backup falhar toda noite.
check_conf() {
  [ -e "$CONF" ] || return 0
  if [ ! -f "$CONF" ] || [ ! -r "$CONF" ]; then
    printf 'CONF: não foi possível ler %s (rode como root)\n' "$CONF"
    conf_errors=1
    return 0
  fi
  value=$(conf_value BACKUP_ROOT)
  [ -z "$value" ] || require_writable BACKUP_ROOT "$value"
  value=$(conf_value BACKUP_LOCK_FILE)
  [ -z "$value" ] || require_writable BACKUP_LOCK_FILE "$value"
  remote=$(conf_value BACKUP_RCLONE_REMOTE)
  [ -n "$remote" ] || return 0
  case "$remote" in
    :local:*) require_writable BACKUP_RCLONE_REMOTE "${remote#:local:}" ;;
    /*) require_writable BACKUP_RCLONE_REMOTE "$remote" ;;
    *)
      # "nome:caminho" é um remote do rclone; sem ":" é uma pasta relativa.
      case "${remote%%/*}" in
        *:*) ;;
        *) require_writable BACKUP_RCLONE_REMOTE "$remote" ;;
      esac
      ;;
  esac
  value=$(conf_value RCLONE_CONFIG)
  # O rclone grava o token num arquivo novo ao lado do .conf dele.
  [ -z "$value" ] || require_writable RCLONE_CONFIG "$(dirname -- "$value")"
}

if [ "$check_only" = true ]; then
  put_all
  check_conf
  [ "$conf_errors" -eq 0 ] || differences=1
  exit "$differences"
fi

if [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' "Execute este instalador como root." >&2
  exit 1
fi

check_conf
if [ "$conf_errors" -ne 0 ]; then
  printf '%s\n' "Instalação recusada, nada foi alterado. Ajuste $CONF ou libere o caminho com ReadWritePaths= em /etc/systemd/system/$BACKUP_UNIT.d/." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1 ||
  ! command -v curl >/dev/null 2>&1 || ! command -v flock >/dev/null 2>&1 ||
  ! command -v python3 >/dev/null 2>&1; then
  apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends nodejs jq curl util-linux python3
fi

if ! swapon --show=NAME --noheadings | grep -Fxq /swapfile; then
  if [ ! -f /swapfile ]; then
    fallocate -l "${SWAP_SIZE_GIB}G" /swapfile ||
      dd if=/dev/zero of=/swapfile bs=1M count=$((SWAP_SIZE_GIB * 1024)) status=progress
  fi
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
fi

if ! grep -qs '^[[:space:]]*/swapfile[[:space:]]' "$ROOT/etc/fstab"; then
  printf '%s\n' '/swapfile none swap sw 0 0' >> "$ROOT/etc/fstab"
fi

# O sysctl é do host e a fonte é o repositório ServerOps: só cria se faltar.
if [ ! -f "$ROOT/etc/sysctl.d/99-server-resource-protection.conf" ]; then
  mkdir -p "$ROOT/etc/sysctl.d"
  cat > "$ROOT/etc/sysctl.d/99-server-resource-protection.conf" <<'SYSCTL'
vm.swappiness=10
vm.vfs_cache_pressure=50
SYSCTL
fi
sysctl --system >/dev/null

put_all
[ "$differences" -eq 0 ] || [ ! -d "$BACKUP_DIR" ] ||
  printf 'Versões substituídas guardadas em %s\n' "$BACKUP_DIR"
if [ ! -f "$ROOT/etc/server-resource-guard.conf" ]; then
  install -D -m 0644 "$SCRIPT_DIR/server-resource-guard.conf.example" "$ROOT/etc/server-resource-guard.conf"
fi
if [ ! -f "$ROOT/etc/perfectutilitares-backup.conf" ]; then
  install -D -m 0600 "$SCRIPT_DIR/perfectutilitares-backup.conf.example" "$ROOT/etc/perfectutilitares-backup.conf"
fi

mkdir -p "$ROOT/var/lib/server-resource-guard"
chmod 755 "$ROOT/var/lib/server-resource-guard"
mkdir -p "$ROOT/home/ubuntu/perfectutilitares-backups"
chmod 700 "$ROOT/home/ubuntu/perfectutilitares-backups"
systemctl daemon-reload
systemctl enable --now \
  server-resource-guard.timer \
  perfectutilitares-maintenance.timer \
  perfectutilitares-backup.timer \
  perfectutilitares-backup-freshness.timer \
  perfectutilitares-backup-verify.timer
systemctl start server-resource-guard.service

printf '%s\n' "Protecao de recursos instalada."
