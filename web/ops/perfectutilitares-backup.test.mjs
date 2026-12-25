import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = join(dirname(fileURLToPath(import.meta.url)), 'perfectutilitares-backup');
const skip = !(process.platform === 'linux' && existsSync('/run/lock') && existsSync('/usr/bin/flock'));
const ID = '20261225T031500Z';
const OLD = '20200101T000000Z';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'backup-test-'));
  const lock = (name) => `/run/lock/${basename(root)}-${name}.lock`;
  t.after(() => {
    for (const path of [root, lock('ops'), lock('backup')]) rmSync(path, { recursive: true, force: true });
  });
  const bin = join(root, 'bin');
  const backups = join(root, 'backups');
  const repository = join(root, 'repository');
  for (const dir of [bin, repository, backups]) mkdirSync(dir);
  chmodSync(backups, 0o700);
  const put = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  put('date', `case "$*" in *+%Y%m%dT%H%M%SZ*) echo ${ID} ;; *) exec /usr/bin/date "$@" ;; esac`);
  put('logger', 'exit 0');
  put('git', 'exit 128');
  put('sleep', 'exit 0');
  put('docker', `printf '%s\\n' "$*" >> "$SIM_ROOT/docker"
case "$*" in
  "compose ps --status running -q db")
    count=$(($(cat "$SIM_ROOT/polls" 2>/dev/null || echo 0) + 1)); echo "$count" > "$SIM_ROOT/polls"
    [ "$count" -le "\${SIM_DB_DOWN:-0}" ] || echo fixture-db ;;
  inspect*) echo healthy ;;
  *pg_dump*) printf dump ;;
  *pg_restore*) cat >/dev/null ;;
esac`);
  put('python3', `printf '{}' > "$3/host-files.json"; printf files > "$3/host-files.tar.gz"`);
  put('retention', 'printf "%s\\n" "$*" >> "$SIM_ROOT/retention"; [ -e /proc/$$/fd/8 ]');
  const script = join(bin, 'perfectutilitares-backup');
  copyFileSync(source, script);
  chmodSync(script, 0o755);
  writeFileSync(join(bin, 'perfectutilitares-backup-host-files.py'), '');
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    SIM_ROOT: root,
    REPOSITORY: repository,
    BACKUP_ROOT: backups,
    SERVER_OPERATIONS_LOCK_FILE: lock('ops'),
    BACKUP_LOCK_FILE: lock('backup'),
    SERVER_RETENTION_COMMAND: join(root, 'absent'),
  };
  return {
    root,
    backups,
    bin,
    put,
    env,
    run(values = {}) {
      return spawnSync('/bin/sh', [script], { env: { ...env, ...values }, encoding: 'utf8', timeout: 20000 });
    },
    lines(name) {
      return existsSync(join(root, name)) ? readFileSync(join(root, name), 'utf8').trim().split('\n') : [];
    },
    old() {
      mkdirSync(join(backups, OLD));
    },
  };
}

test('publishes a verified snapshot with host files and ACLs', { skip }, (t) => {
  const f = fixture(t);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  const snapshot = join(f.backups, ID);
  assert.deepEqual(readdirSync(snapshot).sort(), ['SHA256SUMS', 'database.dump', 'host-files.json', 'host-files.tar.gz', 'metadata.txt']);
  assert.match(readFileSync(join(snapshot, 'metadata.txt'), 'utf8'), /database_format=postgres-custom-with-acls/);
});

test('waits for the server operations lock and gives up without writing', { skip }, async (t) => {
  const f = fixture(t);
  const holder = spawn('/usr/bin/flock', [f.env.SERVER_OPERATIONS_LOCK_FILE, '/bin/sh', '-c', 'printf ready; exec /usr/bin/sleep 8'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  t.after(() => { try { process.kill(-holder.pid); } catch { /* already finished */ } });
  await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); });
  const result = f.run({ BACKUP_LOCK_WAIT_SECONDS: '1' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /lock global/);
  assert.deepEqual(readdirSync(f.backups), []);
});

test('rejects an operations lock outside /run/lock', { skip }, (t) => {
  const f = fixture(t);
  const result = f.run({ SERVER_OPERATIONS_LOCK_FILE: join(f.root, 'ops.lock') });
  assert.equal(result.status, 2, result.stderr);
  assert.deepEqual(readdirSync(f.backups), []);
});

test('waits for the database to come up before dumping it', { skip }, (t) => {
  const f = fixture(t);
  const result = f.run({ SIM_DB_DOWN: '2' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.lines('polls')[0], '3');
});

test('fails without a snapshot when the database never comes up', { skip }, (t) => {
  const f = fixture(t);
  const result = f.run({ SIM_DB_DOWN: '99', BACKUP_DB_READY_ATTEMPTS: '3' });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /banco/);
  assert.equal(f.lines('polls')[0], '3');
  assert.deepEqual(readdirSync(f.backups), []);
});

test('the server retention policy, when installed, replaces the local rotation', { skip }, (t) => {
  const f = fixture(t);
  f.old();
  const result = f.run({ SERVER_RETENTION_COMMAND: join(f.bin, 'retention'), SERVER_RETENTION_ROOT: f.backups });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(f.lines('retention'), ['--apply --only perfect-daily --lock-fd 8 --completed-by-producer']);
  assert.equal(existsSync(join(f.backups, OLD)), true);
});

test('without the server policy, or on another root, the local rotation applies', { skip }, (t) => {
  for (const values of [{}, { SERVER_RETENTION_COMMAND: 'retention' }]) {
    const f = fixture(t);
    f.old();
    const command = values.SERVER_RETENTION_COMMAND ? { SERVER_RETENTION_COMMAND: join(f.bin, 'retention') } : {};
    const result = f.run(command);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(f.backups, OLD)), false);
    assert.deepEqual(f.lines('retention'), []);
  }
});

test('does not chmod a root that is already private (the unit has no CAP_FOWNER)', { skip }, (t) => {
  const f = fixture(t);
  f.put('chmod', 'exit 1');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
});

test('never overwrites or nests inside an existing snapshot', { skip }, (t) => {
  const f = fixture(t);
  mkdirSync(join(f.backups, ID));
  writeFileSync(join(f.backups, ID, 'keep'), 'previous');
  const result = f.run();
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(readdirSync(join(f.backups, ID)), ['keep']);
  assert.deepEqual(readdirSync(f.backups), [ID]);
});

test('a failing server retention does not hold back the off-site copy, and is reported', { skip }, (t) => {
  const f = fixture(t);
  f.put('retention', 'exit 3');
  f.put('rclone', 'printf "%s\\n" "$1" >> "$SIM_ROOT/rclone"');
  const result = f.run({ SERVER_RETENTION_COMMAND: join(f.bin, 'retention'), SERVER_RETENTION_ROOT: f.backups, BACKUP_RCLONE_REMOTE: 'offsite:backups' });
  assert.equal(result.status, 1, result.stderr);
  assert.deepEqual(f.lines('rclone'), ['copy', 'check']);
  assert.match(result.stderr, /retenção do servidor falhou \(código 3\)/);
  assert.equal(existsSync(join(f.backups, ID, 'SHA256SUMS')), true);
});
