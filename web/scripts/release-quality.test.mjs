import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { assertReleaseQuality, qualityProfile, runReleaseQuality, sourceSnapshot } from "./release-quality.mjs";
import { releasePostgresImage } from "./release-test-postgres.mjs";

const postgresId = "c".repeat(64);
const nonce = "d".repeat(16);
const dataDir = "/var/lib/postgresql/data";
const releaseRuntime = {
  ESCALAS_RELEASE_POSTGRES_ID: postgresId,
  E2E_PDF_WORKER_IMAGE: "web-pdf-worker-e2e",
  E2E_PDF_OFFICE_SANDBOX_IMAGE: "sha256:" + "a".repeat(64),
};

function testPostgres() {
  return {
    Id: postgresId,
    Name: "/perfectutilitares-release-pg-" + nonce,
    State: { Running: true, Health: { Status: "healthy" } },
    Config: {
      Image: releasePostgresImage,
      Labels: { "com.perfectutilitares.release-test": nonce },
      Env: ["POSTGRES_DB=perfectutilitares_release_test", "POSTGRES_USER=release_quality", "POSTGRES_PASSWORD=" + "x".repeat(32)],
    },
    HostConfig: { Tmpfs: { [dataDir]: "rw" } },
    Mounts: [{ Type: "tmpfs", Destination: dataDir }],
    NetworkSettings: { Networks: { ["perfectutilitares-release-net-" + nonce]: { IPAddress: "172.30.13.2" } } },
  };
}

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "release-quality-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = path.join(root, "web");
  mkdirSync(cwd);
  mkdirSync(path.join(root, ".git"));
  const nodeVersion = path.join(cwd, ".nvmrc");
  writeFileSync(nodeVersion, process.versions.node + "\n");
  const scripts = {
    quality: "node scripts/release-quality.mjs",
    "security:containers": "node scripts/audit-container-images.mjs",
    "quality:code":
      "npm run prisma:validate && npm run contract:check && npm run typecheck && npm run format:check && npm run lint && npm run test:ops && npm run test:coverage && npm run quality:dead-code && npm run quality:module-size && npm run quality:route-tests",
    "test:e2e:isolated": "node scripts/run-isolated-e2e.mjs",
    "test:coverage": "vitest run --coverage",
  };
  const packageFile = path.join(cwd, "package.json");
  writeFileSync(packageFile, JSON.stringify({ scripts }));
  const source = path.join(cwd, "source.ts");
  writeFileSync(source, "export const value = 1;\n");
  const lock = path.join(cwd, "package-lock.json");
  writeFileSync(lock, "{}\n");
  const file = path.join(root, ".git", "release-quality.json");
  const calls = [];
  const tracked = new Set(["web/.nvmrc", "web/package.json", "web/package-lock.json", "web/source.ts"]);
  let npm = "11.19.0",
    clock = 100000,
    onStep = () => {},
    revision = "e".repeat(40),
    status = "";
  const run = (command, args, { env } = {}) => {
    calls.push([command, ...args]);
    if (command === "git") {
      if (args.includes("--absolute-git-dir")) return path.join(root, ".git");
      if (args.includes("--show-toplevel")) return root;
      if (args.includes("HEAD")) return revision;
      if (args[0] === "status") return status;
      if (args[0] === "ls-files")
        return (
          (args.includes("--others")
            ? [...readdirSync(cwd).map(file => `web/${file}`), ...[...tracked].filter(file => !file.startsWith("web/"))]
            : [...tracked]
          ).join("\0") + "\0"
        );
    }
    if (command === "npm" && args[0] === "--version") return npm;
    if (command === "npm" && args[0] === "run") {
      onStep(args[1], env);
      return "";
    }
    throw new Error("Unexpected command");
  };
  const inspectPostgres = id => {
    assert.equal(id, postgresId);
    return testPostgres();
  };
  const options = { cwd, env: { ...releaseRuntime }, run, now: () => clock, inspectPostgres };
  return {
    ...options,
    options,
    root,
    calls,
    file,
    source,
    lock,
    packageFile,
    scripts,
    nodeVersion,
    track: (...files) => files.forEach(file => tracked.add(file)),
    setRevision: value => {
      revision = value;
    },
    setStatus: value => {
      status = value;
    },
    setStep: value => {
      onStep = value;
    },
    setClock: value => {
      clock = value;
    },
    setNpm: value => {
      npm = value;
    },
  };
}

test("proof binds all canonical stages to the isolated target and exact commit", t => {
  const f = fixture(t);
  f.setStep((name, env) => {
    if (name === "security:containers") return;
    const target = new URL(env.DATABASE_URL);
    assert.equal(target.hostname, "172.30.13.2");
    assert.equal(target.pathname, "/perfectutilitares_release_test");
    assert.equal(env.SOURCE_REVISION, "e".repeat(40));
  });
  f.env.DATABASE_URL = "postgresql://must-not-be-used.example.test/prod";
  f.env.SOURCE_REVISION = "stale-source-revision";
  runReleaseQuality(f.options);
  assert.equal(assertReleaseQuality(f.options).revision, "e".repeat(40));
  f.setRevision("f".repeat(40));
  assert.throws(() => assertReleaseQuality(f.options), /incompatível/);
  assert.deepEqual(
    f.calls.filter(call => call[1] === "run"),
    [
      ["npm", "run", "security:containers", "--", releaseRuntime.E2E_PDF_OFFICE_SANDBOX_IMAGE],
      ["npm", "run", "quality:code"],
      ["npm", "run", "test:e2e:isolated"],
    ],
  );
  assert.equal(JSON.parse(readFileSync(f.file)).snapshot.profile.mode, "complete-isolated-development-v2");
  assert.equal(readFileSync(f.file, "utf8").includes(f.cwd), false);
  assert.equal(readFileSync(f.file, "utf8").includes(postgresId), false);
});

test("release cannot issue or consume proof without the explicit test PostgreSQL", t => {
  const f = fixture(t);
  runReleaseQuality(f.options);
  for (const [id, expected] of [
    [undefined, /ESCALAS_RELEASE_POSTGRES_ID/],
    ["web-db-1", /exact test container/],
    ["9".repeat(64), /incompatível/],
  ]) {
    assert.throws(() => assertReleaseQuality({ ...f.options, env: { ...f.env, ESCALAS_RELEASE_POSTGRES_ID: id } }), expected);
  }
  f.calls.length = 0;
  assert.throws(
    () =>
      runReleaseQuality({
        ...f.options,
        env: { ...f.env, ESCALAS_RELEASE_POSTGRES_ID: undefined },
        inspectPostgres: () => assert.fail("missing ID must not inspect a default database"),
      }),
    /ESCALAS_RELEASE_POSTGRES_ID/,
  );
  assert.equal(
    f.calls.some(call => call[0] === "npm"),
    false,
  );
  assert.equal(existsSync(f.file), false);
});

test("rejects a non-disposable PostgreSQL before any validation stage", t => {
  const f = fixture(t);
  assert.throws(
    () => runReleaseQuality({ ...f.options, inspectPostgres: () => ({ ...testPostgres(), Mounts: [{ Type: "bind" }] }) }),
    /not a verified disposable/,
  );
  assert.equal(
    f.calls.some(call => call[0] === "npm" && call[1] === "run"),
    false,
  );
  assert.equal(existsSync(f.file), false);
});

test("requires the repository-pinned Node runtime before running tests", t => {
  const f = fixture(t);
  writeFileSync(f.nodeVersion, "24.0.0\n");
  assert.throws(() => runReleaseQuality(f.options), /Quality exige Node 24\.0\.0/);
  assert.equal(
    f.calls.some(call => call[0] === "npm"),
    false,
  );
  assert.equal(existsSync(f.file), false);
});

test("absent, failed, partial, malformed and old proof never authorizes release", t => {
  const f = fixture(t);
  assert.throws(() => assertReleaseQuality(f.options));
  runReleaseQuality(f.options);
  const valid = JSON.parse(readFileSync(f.file));
  for (const changes of [{ status: "FAILED" }, { steps: valid.steps.slice(0, 1) }, { version: 0 }, { completedAt: -86400001 }, { completedAt: 100001 }]) {
    writeFileSync(f.file, JSON.stringify({ ...valid, ...changes }));
    assert.throws(() => assertReleaseQuality(f.options));
  }
  writeFileSync(f.file, "not json");
  assert.throws(() => assertReleaseQuality(f.options));
  writeFileSync(f.file, JSON.stringify(valid));
  f.setClock(100000 + 86400001);
  assert.throws(() => assertReleaseQuality(f.options));
});

for (const failed of ["security:containers", "quality:code", "test:e2e:isolated"]) {
  test(`failure of ${failed} removes prior proof and cannot produce partial approval`, t => {
    const f = fixture(t);
    runReleaseQuality(f.options);
    f.setStep(name => {
      if (name === failed) throw new Error("simulated failure");
    });
    assert.throws(() => runReleaseQuality(f.options), /simulated failure/);
    assert.equal(existsSync(f.file), false);
  });
}

test("changed source, lockfile and runtime invalidate proof, including edits during quality", t => {
  const f = fixture(t);
  runReleaseQuality(f.options);
  writeFileSync(f.source, "export const value = 2;\n");
  assert.throws(() => assertReleaseQuality(f.options));
  runReleaseQuality(f.options);
  writeFileSync(f.lock, '{"lockfileVersion":3}\n');
  assert.throws(() => assertReleaseQuality(f.options));
  runReleaseQuality(f.options);
  f.setNpm("11.20.0");
  assert.throws(() => assertReleaseQuality(f.options));
  f.setStep(name => {
    if (name === "test:e2e:isolated") writeFileSync(f.source, "changed during E2E");
  });
  assert.throws(() => runReleaseQuality(f.options), /mudou/);
  assert.equal(existsSync(f.file), false);
});

test("a dirty checkout cannot produce or consume a release proof", t => {
  const f = fixture(t);
  runReleaseQuality(f.options);
  f.setStatus("?? web/new-source.ts");
  assert.throws(() => assertReleaseQuality(f.options), /checkout limpo/);
  f.calls.length = 0;
  assert.throws(() => runReleaseQuality(f.options), /checkout limpo/);
  assert.equal(
    f.calls.some(call => call[0] === "npm"),
    false,
  );
  assert.equal(existsSync(f.file), false);
  f.setStatus("");
  runReleaseQuality(f.options);
  f.setStep(name => {
    if (name === "test:e2e:isolated") f.setStatus(" M web/source.ts");
  });
  assert.throws(() => runReleaseQuality(f.options), /checkout limpo/);
  assert.equal(existsSync(f.file), false);
});

test("ignored environment payloads are never fingerprinted", t => {
  const f = fixture(t);
  runReleaseQuality(f.options);
  writeFileSync(path.join(f.cwd, ".env"), "SYNTHETIC_TEST_VALUE=one");
  const before = assertReleaseQuality(f.options);
  writeFileSync(path.join(f.cwd, ".env"), "SYNTHETIC_TEST_VALUE=two");
  assert.deepEqual(assertReleaseQuality(f.options), before);
});

test("extra arguments and scope-reducing environment reject and invalidate old proof", t => {
  const f = fixture(t);
  for (const env of [
    { VITEST_GREP: "one" },
    { PW_TEST_GREP: "one" },
    { PLAYWRIGHT_TEST_LIST: "one" },
    { npm_config_ignore_scripts: "true" },
    { npm_config_dry_run: "true" },
    { npm_config_workspace: "one" },
    { E2E_PRODUCTION: "1" },
    { E2E_EXTERNAL_URL: "https://example.test" },
    { NODE_OPTIONS: "--import=other" },
  ]) {
    runReleaseQuality(f.options);
    assert.throws(() => runReleaseQuality({ ...f.options, env: { ...f.env, ...env } }), /Perfil de quality limitado ou externo/);
    assert.equal(existsSync(f.file), false);
  }
  runReleaseQuality(f.options);
  assert.throws(() => runReleaseQuality({ ...f.options, args: ["--grep", "one"] }));
  assert.equal(existsSync(f.file), false);
});

test("the gate accepts the scripts of the real package.json", t => {
  const f = fixture(t);
  // Guards against package.json changing without the gate: CI runs quality:code directly and would not notice.
  writeFileSync(f.packageFile, readFileSync(new URL("../package.json", import.meta.url)));
  assert.doesNotThrow(() => sourceSnapshot(f.cwd, f.env, f.run));
});

test("filtered or reduced package scripts cannot issue canonical proof", t => {
  const f = fixture(t);
  for (const [name, value] of [
    ["security:containers", "echo skipped"],
    ["quality:code", "npm run typecheck"],
    ["test:e2e:isolated", "node scripts/run-isolated-e2e.mjs --grep one"],
    ["test:coverage", "vitest run --coverage one.test.ts"],
    ["quality", "echo skipped"],
  ]) {
    writeFileSync(f.packageFile, JSON.stringify({ scripts: { ...f.scripts, [name]: value } }));
    assert.throws(() => runReleaseQuality(f.options), /canônica/);
    assert.equal(existsSync(f.file), false);
  }
});

test("native conditional fixtures are recorded as presence only, never as private values", () => {
  const profile = qualityProfile({ ...releaseRuntime, E2E_REAL_CSV_PATH: "/private/team.csv", E2E_REAL_ABSENCES_PATH: "/private/absence.csv" });
  assert.equal(profile.privateCsv, true);
  assert.equal(profile.privateAbsences, true);
  assert.equal(JSON.stringify(profile).includes("/private"), false);
});

test("requires the Office runtime and invalidates approval when its image identity changes", t => {
  const f = fixture(t);
  runReleaseQuality(f.options);
  for (const officeImage of [undefined, "web-pdf-office-sandbox:latest", "sha256:" + "b".repeat(64)]) {
    assert.throws(
      () =>
        assertReleaseQuality({
          ...f.options,
          env: { ...releaseRuntime, E2E_PDF_OFFICE_SANDBOX_IMAGE: officeImage },
        }),
      /imagem|incompatível/,
    );
  }
  assert.throws(() => runReleaseQuality({ ...f.options, env: {} }), /E2E_PDF_WORKER_IMAGE/);
  assert.equal(existsSync(f.file), false);
});

test("tracked symlink to an internal tracked file is admissible and target edits invalidate proof", t => {
  const f = fixture(t);
  symlinkSync("web/source.ts", path.join(f.root, "CLAUDE.md"));
  f.track("CLAUDE.md");
  runReleaseQuality(f.options);
  assertReleaseQuality(f.options);
  writeFileSync(f.source, "target changed");
  assert.throws(() => assertReleaseQuality(f.options));
});

test("tracked symlink identity changes even when the new internal target has identical bytes", t => {
  const f = fixture(t);
  writeFileSync(path.join(f.cwd, "same.ts"), readFileSync(f.source));
  f.track("web/link.md", "web/same.ts");
  const link = path.join(f.cwd, "link.md");
  symlinkSync("source.ts", link);
  runReleaseQuality(f.options);
  unlinkSync(link);
  symlinkSync("same.ts", link);
  assert.throws(() => assertReleaseQuality(f.options));
});

test("tracked symlink chains remain bound to each internal tracked link and final content", t => {
  const f = fixture(t);
  symlinkSync("second.md", path.join(f.cwd, "first.md"));
  symlinkSync("source.ts", path.join(f.cwd, "second.md"));
  f.track("web/first.md", "web/second.md");
  assert.ok(sourceSnapshot(f.cwd, f.env, f.run).contentHash);
});

for (const kind of ["external", "broken", "cycle", "protected", "untracked-target", "untracked-link", "parent-symlink"]) {
  test(`tracked symlink rejects ${kind} without reading an unsafe target`, t => {
    const f = fixture(t);
    const link = path.join(f.cwd, "link.md");
    if (kind !== "untracked-link") f.track("web/link.md");
    let target = "source.ts";
    if (kind === "external") target = "/etc/hosts";
    if (kind === "broken") {
      target = "missing.ts";
      f.track("web/missing.ts");
    }
    if (kind === "cycle") {
      target = "second.md";
      symlinkSync("link.md", path.join(f.cwd, "second.md"));
      f.track("web/second.md");
    }
    if (kind === "protected") {
      target = ".env";
      writeFileSync(path.join(f.cwd, ".env"), "SYNTHETIC_TEST_ONLY=unused");
      f.track("web/.env");
    }
    if (kind === "untracked-target") {
      target = "new.ts";
      writeFileSync(path.join(f.cwd, target), "not tracked");
    }
    if (kind === "parent-symlink") {
      symlinkSync("/tmp", path.join(f.cwd, "intermediate"));
      target = "intermediate/not-read.ts";
      f.track("web/intermediate/not-read.ts");
    }
    symlinkSync(target, link);
    assert.throws(() => sourceSnapshot(f.cwd, f.env, f.run));
  });
}
