import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const source = readFileSync(new URL("./perfectutilitares-backup-verify", import.meta.url), "utf8");
const restore = readFileSync(new URL("./perfectutilitares-restore", import.meta.url), "utf8");
const shell = process.env.AUDIT_POSIX_SHELL ?? "/bin/sh";
const shellAvailable = existsSync(shell);

function section(start, end) {
  const from = source.indexOf(start);
  const to = source.indexOf(end, from);
  assert.ok(from >= 0 && to > from, `Missing script section ${start}`);
  return source.slice(from, to);
}

function runShell(script) {
  return spawnSync(shell, ["-s"], {
    input: `set -eu\nexec 3>&1\n${script}\n`,
    encoding: "utf8",
    timeout: 5000,
  });
}

const cleanup = section("cleanup_database() {", "\nassert_fresh()");
const archive = section('  archive_paths=$(tar -tzf "$backup/host-files.tar.gz")', "\nfi\n");
const lockConfig = section("GUARD_LOCK_FILE=", '\nif [ "$mode" = stage ]; then');
const lockAdmission = section('flock --wait "$LOCK_WAIT_SECONDS" 8', "\nrequested=");
const snapshotSelection = section('  newest=$(find', "\nelse\n");
const freshness = section("assert_fresh() {", '\nif [ "$mode" = remote ]; then');
const candidateCheck = restore.slice(
  restore.indexOf("read_applied_migrations() {"),
  restore.indexOf("\nfinish() {"),
);

test("the operations lock is acquired before selecting or reading a snapshot", () => {
  const lock = source.indexOf('flock --wait "$LOCK_WAIT_SECONDS" 8');
  for (const read of ['newest=$(find ', 'backup=$(realpath ', "sha256sum --check", "pg_restore --list"]) {
    assert.ok(lock >= 0 && lock < source.indexOf(read), `${read} must follow the lock`);
  }
});

test("the verifier and restore remain valid shell", { skip: !shellAvailable }, () => {
  for (const script of [source, restore]) {
    const result = spawnSync(shell, ["-n"], { input: script, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  }
});

test("lock timeout and unsafe lock paths are rejected before opening a lock", { skip: !shellAvailable }, () => {
  for (const config of [
    "BACKUP_LOCK_WAIT_SECONDS=invalid",
    "BACKUP_LOCK_WAIT_SECONDS=3601",
    "SERVER_OPERATIONS_LOCK_FILE=/tmp/unrelated.lock",
    "SERVER_OPERATIONS_LOCK_FILE=/run/lock/../../unrelated.lock",
  ]) {
    const result = runShell(`${config}\n${lockConfig}\necho accepted`);
    assert.equal(result.status, 2, result.stderr);
    assert.doesNotMatch(result.stdout, /accepted/);
  }
});

test("lock admission uses the bounded wait and precedes snapshot selection", { skip: !shellAvailable }, () => {
  const result = runShell(`
LOCK_WAIT_SECONDS=12
BACKUP_ROOT=/unused
requested=latest
snapshot_pattern='^20[0-9]{6}T[0-9]{6}Z$'
flock() { printf 'lock %s\\n' "$*" >&3; }
find() { echo selected >&3; printf '20261201T120000Z\\nnotes\\n20261202T120000Z\\n'; }
assert_fresh() { printf 'freshness=%s\\n' "$1"; }
${lockAdmission}
${snapshotSelection}
printf 'snapshot=%s\\n' "$backup"
`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /lock --wait 12 8\nlock --wait 12 9\nselected\nfreshness=20261202T120000Z\nsnapshot=\/unused\/20261202T120000Z/);
});

test("freshness uses the UTC snapshot name and reports old or future snapshots", { skip: !shellAvailable }, () => {
  for (const [snapshot, passed] of [
    ["20261202T110000Z", true], ["20261130T110000Z", false], ["20261202T130000Z", false],
  ]) {
    const result = runShell(`
FRESHNESS_HOURS=32
snapshot_pattern='^20[0-9]{6}T[0-9]{6}Z$'
date() { case "$*" in '-u +%s') command date -u -d "2026-12-02 12:00:00 UTC" +%s ;; *) command date "$@" ;; esac; }
logger() { echo alerted >&3; }
${freshness}
assert_fresh '${snapshot}'
echo accepted
`);
    assert.equal(result.status, passed ? 0 : 1, result.stderr);
    assert.match(result.stdout, passed ? /accepted/ : /alerted/);
  }
});

test("lock contention stops before reading a snapshot", { skip: !shellAvailable }, () => {
  const result = runShell(`
LOCK_WAIT_SECONDS=0
flock() { return 1; }
${lockAdmission}
echo selected
`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Timeout aguardando/);
  assert.doesNotMatch(result.stdout, /selected/);
});

test("archive read failure fails verification", { skip: !shellAvailable }, () => {
  const result = runShell(`backup=/unused\ntar() { return 2; }\n${archive}\necho accepted`);
  assert.equal(result.status, 2);
  assert.doesNotMatch(result.stdout, /accepted/);
});

test("unsafe archive paths fail verification", { skip: !shellAvailable }, () => {
  for (const path of ["/absolute/file", "../outside", "directory/../outside"]) {
    const result = runShell(`backup=/unused\ntar() { printf '%s\\n' '${path}'; }\n${archive}\necho accepted`);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /caminho inseguro/);
    assert.doesNotMatch(result.stdout, /accepted/);
  }
});

test("safe readable archive paths pass verification", { skip: !shellAvailable }, () => {
  const result = runShell(`backup=/unused\ntar() { printf 'directory/file\\n'; }\n${archive}\necho accepted`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /accepted/);
});

test("successful database cleanup runs once and preserves success", { skip: !shellAvailable }, () => {
  const result = runShell(`
verify_database=simulation
created=true
remote_dir=
docker() { echo cleanup >&3; }
${cleanup}
cleanup_database
created=false
trap - EXIT HUP INT TERM
echo accepted
`);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "cleanup\naccepted\n");
});

test("failed database cleanup cannot announce success", { skip: !shellAvailable }, () => {
  const result = runShell(`
verify_database=simulation
created=true
remote_dir=
docker() { return 2; }
${cleanup}
cleanup_database
trap - EXIT HUP INT TERM
echo accepted
`);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Falha ao remover o banco temporario/);
  assert.doesNotMatch(result.stdout, /accepted/);
});

test("cleanup failure preserves an earlier verification error", { skip: !shellAvailable }, () => {
  const result = runShell(`verify_database=simulation\ncreated=true\nremote_dir=\ndocker() { return 2; }\n${cleanup}\nexit 7`);
  assert.equal(result.status, 7);
  assert.match(result.stderr, /Falha ao remover o banco temporario/);
});

test("cleanup failure turns a successful exit into a failure", { skip: !shellAvailable }, () => {
  const result = runShell(`verify_database=simulation\ncreated=true\nremote_dir=\ndocker() { return 2; }\n${cleanup}\nexit 0`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Falha ao remover o banco temporario/);
});

test("signals stop verification and clean up exactly once", { skip: !shellAvailable }, () => {
  for (const [signal, status] of [["HUP", 129], ["INT", 130], ["TERM", 143]]) {
    const result = runShell(`
verify_database=simulation
created=true
remote_dir=
docker() { echo cleanup >&3; }
${cleanup}
kill -${signal} $$
echo continued
`);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, "cleanup\n");
  }
});

test("restore stages while locked and awaits healthy services before reporting success", () => {
  const boundaries = [
    'flock --wait "$LOCK_WAIT_SECONDS" 9',
    '"$VERIFY_COMMAND" --stage',
    "candidate_exists=true\ncheck_candidate_schema",
    'stopped=true\ndocker compose stop',
    'rename_pair "$candidate" "$previous" false',
    "start_services\ncheck_application_role\nready=true",
    "Restauração concluída",
  ].map(line => restore.indexOf(line));
  assert.ok(boundaries.every((offset, i) => offset >= 0 && (i === 0 || offset > boundaries[i - 1])));
  assert.match(restore, /--single-transaction/);
  assert.match(restore, /rename_pair "\$candidate" "\$previous" true/);
  assert.doesNotMatch(restore, /dropdb[^\n]*POSTGRES_DB/);
});

test("restore admits matching migrations and critical reads, rejecting incompatible candidates before cutover", { skip: !shellAvailable }, () => {
  for (const [name, history, reads, accepted] of [
    ["same revision", "example_1|checksum_a\nexample_2|checksum_b", "0", true],
    ["older revision", "example_1|checksum_a", "0", false],
    ["changed migration", "example_1|checksum_a\nexample_2|checksum_changed", "0", false],
    ["missing or incomplete history", "", "0", false],
    ["missing critical column", "example_1|checksum_a\nexample_2|checksum_b", "1", false],
  ]) {
    const result = runShell(`
candidate=perfectutil_restore_fixture
active_history='example_1|checksum_a
example_2|checksum_b'
candidate_history='${history}'
docker() {
  sql=$(cat)
  case "$*" in
    *--tuples-only*)
      case "$sql" in
        *"finished_at IS NOT NULL"*"rolled_back_at IS NULL"*"finished_at IS NULL"*) ;;
        *) return 88 ;;
      esac
      case "$5" in
        CANDIDATE=perfectutil_restore_fixture) printf '%s\\n' "$candidate_history" ;;
        CANDIDATE=) printf '%s\\n' "$active_history" ;;
        *) return 89 ;;
      esac
      ;;
    *CANDIDATE=perfectutil_restore_fixture*)
      case "$sql" in
        *"BEGIN READ ONLY"*"SET LOCAL ROLE perfect_runtime"*"PdfFileDeletion"*"EscalaRevision"*"snapshotScope"*"recipientOutcomes"*) ;;
        *) return 90 ;;
      esac
      echo critical-reads >&3
      return ${reads}
      ;;
    *) return 91 ;;
  esac
}
${candidateCheck}
check_candidate_schema
echo cutover-eligible
`);
    assert.equal(result.status, accepted ? 0 : 1, `${name}: ${result.stderr}`);
    assert.equal(result.stdout.includes("cutover-eligible"), accepted, name);
    if (accepted || reads === "1") assert.match(result.stdout, /critical-reads/, name);
    if (!accepted) assert.match(result.stderr, reads === "1" ? /contratos de leitura/ : /Histórico de migrações incompatível/, name);
  }
});
