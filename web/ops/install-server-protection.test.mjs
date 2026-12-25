import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ops = dirname(fileURLToPath(import.meta.url));
const installer = join(ops, 'install-server-protection.sh');
const skip = process.platform !== 'linux';
const BACKUPS = 'var/backups/perfectutilitares-server-protection';
const SYSCTL = 'etc/sysctl.d/99-server-resource-protection.conf';
const GUARD = 'usr/local/sbin/server-resource-guard';
const UNIT = 'etc/systemd/system/perfectutilitares-backup.service';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'install-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const host = join(root, 'host');
  mkdirSync(bin);
  mkdirSync(join(host, 'etc'), { recursive: true });
  const put = (name, body) => writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  put('id', 'echo 0');
  put('swapon', 'echo /swapfile');
  for (const name of ['node', 'jq', 'curl', 'flock', 'python3', 'sysctl', 'systemctl']) put(name, 'exit 0');
  const path = (name) => join(host, name);
  return {
    host,
    read: (name) => readFileSync(path(name), 'utf8'),
    exists: (name) => existsSync(path(name)),
    write(name, content) {
      mkdirSync(dirname(path(name)), { recursive: true });
      writeFileSync(path(name), content);
    },
    run(...args) {
      return spawnSync('/bin/sh', [installer, ...args], {
        env: { PATH: `${bin}:/usr/bin:/bin`, INSTALL_ROOT: host }, encoding: 'utf8', timeout: 20000,
      });
    },
  };
}

test('--check lists what would change and writes nothing', { skip }, (t) => {
  const f = fixture(t);
  f.write(GUARD, 'edited on the server\n');
  const result = f.run('--check');
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stdout, new RegExp(`DIFERENTE: /${GUARD}\n`));
  assert.match(result.stdout, new RegExp(`NOVO: /${UNIT}\n`));
  assert.equal(f.read(GUARD), 'edited on the server\n');
  assert.equal(f.exists(UNIT), false);
  assert.equal(f.exists(BACKUPS), false);
});

test('installing reports and keeps a copy of every file it replaces', { skip }, (t) => {
  const f = fixture(t);
  f.write(GUARD, 'edited on the server\n');
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, new RegExp(`DIFERENTE: /${GUARD}\n`));
  assert.equal(f.read(GUARD), readFileSync(join(ops, 'server-resource-guard'), 'utf8'));
  const [stamp] = readdirSync(join(f.host, BACKUPS));
  assert.equal(f.read(`${BACKUPS}/${stamp}/${GUARD}`), 'edited on the server\n');
  const after = f.run('--check');
  assert.equal(after.status, 0, after.stdout + after.stderr);
  assert.doesNotMatch(after.stdout, /DIFERENTE|NOVO/);
});

test('host files owned elsewhere or edited by the operator are kept', { skip }, (t) => {
  const f = fixture(t);
  const kept = {
    [SYSCTL]: 'vm.overcommit_memory=1\n',
    'etc/server-resource-guard.conf': 'ALERT_IMPORTANT_ONLY=true\n',
    'etc/perfectutilitares-backup.conf': 'BACKUP_MAX_AGE_DAYS=14\n',
  };
  for (const [name, content] of Object.entries(kept)) f.write(name, content);
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  for (const [name, content] of Object.entries(kept)) assert.equal(f.read(name), content);
});

test('an unknown option installs nothing', { skip }, (t) => {
  const f = fixture(t);
  const result = f.run('--dry-run');
  assert.equal(result.status, 2);
  assert.equal(f.exists(GUARD), false);
  assert.equal(f.exists(SYSCTL), false);
});

const CONF = 'etc/perfectutilitares-backup.conf';
const DROPIN = 'etc/systemd/system/perfectutilitares-backup.service.d/paths.conf';

test('a backup configuration the unit cannot write is reported and refused', { skip }, (t) => {
  for (const [line, key] of [
    ['BACKUP_ROOT=/srv/backups', 'BACKUP_ROOT'],
    ['BACKUP_ROOT="/home/ubuntu/perfectutilitares-backups-2"', 'BACKUP_ROOT'],
    ['BACKUP_ROOT=backups', 'BACKUP_ROOT'],
    ['BACKUP_RCLONE_REMOTE=/mnt/offsite', 'BACKUP_RCLONE_REMOTE'],
    ["BACKUP_RCLONE_REMOTE=':local:/mnt/offsite'", 'BACKUP_RCLONE_REMOTE'],
    ['BACKUP_RCLONE_REMOTE=offsite', 'BACKUP_RCLONE_REMOTE'],
    ['BACKUP_RCLONE_REMOTE=offsite:backups\nRCLONE_CONFIG=/etc/rclone/rclone.conf', 'RCLONE_CONFIG'],
  ]) {
    const f = fixture(t);
    f.write(CONF, `${line}\n`);
    const check = f.run('--check');
    assert.equal(check.status, 1, line);
    assert.match(check.stdout, new RegExp(`CONF: ${key}`), line);
    const install = f.run();
    assert.equal(install.status, 1, line);
    assert.match(install.stderr, /recusada/, line);
    assert.equal(f.exists(GUARD), false, line);
    assert.equal(f.exists(SYSCTL), false, line);
  }
});

test('covered paths, named rclone remotes and drop-in paths are accepted', { skip }, (t) => {
  for (const [conf, dropin] of [
    ['BACKUP_ROOT=/home/ubuntu/perfectutilitares-backups/daily\nBACKUP_RCLONE_REMOTE=offsite:backups\n'],
    ['# BACKUP_ROOT=/srv/commented\nBACKUP_RCLONE_REMOTE=\nRCLONE_CONFIG=/root/.config/rclone/rclone.conf\n'],
    ['BACKUP_ROOT=/srv/backups\nBACKUP_RCLONE_REMOTE=/mnt/offsite/pu\n', '[Service]\nReadWritePaths=/srv/backups -/mnt/offsite\n'],
  ]) {
    const f = fixture(t);
    f.write(CONF, conf);
    if (dropin) f.write(DROPIN, dropin);
    const result = f.run();
    assert.equal(result.status, 0, conf + result.stdout + result.stderr);
    assert.equal(f.run('--check').status, 0, conf);
  }
});

test('a drop-in that resets the writable paths is honoured', { skip }, (t) => {
  const f = fixture(t);
  f.write(CONF, 'BACKUP_ROOT=/home/ubuntu/perfectutilitares-backups\n');
  f.write(DROPIN, '[Service]\nReadWritePaths=\nReadWritePaths=/run/lock\n');
  assert.match(f.run('--check').stdout, /CONF: BACKUP_ROOT/);
});

test('a configuration that cannot be read is never taken as valid', { skip }, (t) => {
  const f = fixture(t);
  mkdirSync(join(f.host, CONF), { recursive: true });
  const result = f.run('--check');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /CONF: não foi possível ler/);
});

test('the backup unit lets rclone rewrite its OAuth token', () => {
  const unit = readFileSync(join(ops, 'perfectutilitares-backup.service'), 'utf8');
  assert.match(unit, /^ReadWritePaths=.* -\/root\/\.config\/rclone( |$)/m);
});
