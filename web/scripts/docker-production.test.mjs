import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertRunningRevision, productionServices, recordRetention, releaseEmergency, releaseProduction, runStandaloneBuild, withQualityLock } from "./docker-production.mjs";

const revision = "a".repeat(40);
const imageId = "sha256:" + "d".repeat(64);
const databaseImage = "sha256:" + "f".repeat(64);
const office = "pdf-office-sandbox";
const coreServices = ["app", "pdf-worker", "escalas-solver"];
const imageVariables = {
  migrate: "RELEASE_MIGRATE_IMAGE",
  app: "RELEASE_APP_IMAGE",
  "pdf-worker": "RELEASE_PDF_WORKER_IMAGE",
  "escalas-solver": "RELEASE_SOLVER_IMAGE",
};
const imageIds = Object.fromEntries(Object.keys(imageVariables).map((service, index) =>
  [service, "sha256:" + String(index + 1).repeat(64)]));
const commitDate = "2026-12-02T12:34:56-03:00";
const env = { SOURCE_REVISION: revision };

test("the release migrator defaults to schema migrations and leaves seed opt-in", () => {
  const dockerfile = readFileSync(new URL("../Dockerfile", import.meta.url), "utf8");
  const stage = dockerfile.split(/^FROM .+ AS migrator\r?$/m)[1]?.split(/^FROM /m)[0];
  const command = stage?.match(/^CMD (.+)$/m)?.[1];
  assert.ok(command, "The migrator stage must define a default command.");
  assert.deepEqual(JSON.parse(command), ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]);
  for (const filename of ["../package.json", "../ops/migrator/package.json"]) {
    const { scripts } = JSON.parse(readFileSync(new URL(filename, import.meta.url), "utf8"));
    assert.equal(scripts["db:deploy"], "prisma migrate deploy");
    assert.equal(scripts["prisma:seed"], "tsx prisma/seed.ts");
  }
});

function resolvedCompose(environment) {
  const socket = { type: "volume", target: "/run/pdf-office", source: "pdf-office-socket", volume: { nocopy: true } };
  return {
    services: {
      db: { image: "postgres:17@sha256:" + "f".repeat(64) },
      ...Object.fromEntries(Object.entries(imageVariables).map(([service, variable]) =>
        [service, { image: environment[variable] || `web-${service}` }])),
      [office]: { image: environment.PDF_OFFICE_RUNTIME_IMAGE, network_mode: "none", read_only: true, pull_policy: "never",
        user: "1001:1001", cap_drop: ["ALL"], security_opt: ["no-new-privileges:true"], volumes: [socket] },
      "pdf-worker": { image: environment.RELEASE_PDF_WORKER_IMAGE || "web-pdf-worker",
        volumes: [{ ...socket, read_only: true }], environment: { PDF_OFFICE_SOCKET: "/run/pdf-office/convert.sock" } },
    },
    volumes: { "pdf-office-socket": { driver: "local", driver_opts: { type: "tmpfs", device: "tmpfs" } } },
  };
}

function imageInspection(reference, format, officeRevision = revision) {
  const id = reference === imageId || reference.startsWith("web-pdf-office-sandbox:")
    ? imageId
    : reference.startsWith("perfectutilitares-release/") ? "sha256:" + reference.split(":")[1]
      : imageIds[reference.slice("web-".length)];
  return format === "{{.Id}}" ? id : `${id} ${id === imageId ? officeRevision : revision}`;
}
function executor(ids, states, calls = []) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    return args[0] === "compose" ? ids : states;
  };
}

test("every built and deployed service, including Solver, must match its revision", () => {
  assert.deepEqual(productionServices, [...coreServices, office]);
  for (const service of productionServices) {
    const calls = [];
    assertRunningRevision(service, revision, env, executor("one\ntwo", `true ${revision}\ntrue ${revision}`, calls));
    assert.equal(calls[0].args.at(-1), service);
    assert.deepEqual(calls[1].args.slice(-2), ["one", "two"]);
    assert.equal(calls[0].options.env, env);
    assert.equal(calls[1].options.capture, true);
  }
});

test("rejects missing, stopped, mismatched and partially updated replicas", () => {
  for (const [ids, states] of [
    ["", ""],
    ["one", `false ${revision}`],
    ["one", "true " + "b".repeat(40)],
    ["one\ntwo", `true ${revision}`],
    ["one\ntwo", `true ${revision}\ntrue ${"b".repeat(40)}`],
  ]) {
    assert.throws(() => assertRunningRevision("escalas-solver", revision, env, executor(ids, states)));
  }
});

test("propagates Docker inspection failure instead of reporting success", () => {
  assert.throws(() => assertRunningRevision("app", revision, env, () => {
    throw new Error("Docker unavailable");
  }), /Docker unavailable/);
});

function releaseFixture() {
  const events = [];
  let dirty = "", current = revision, onDocker = () => {};
  const state = { health: "healthy", officeImage: imageId, officeRevision: revision, artifactRevision: revision,
    scanError: null, runningIds: { ...imageIds }, database: "healthy " + databaseImage + " 2026-12-01T11:00:00.000Z",
    tuneConfig() {} };
  const execute = (command, args, options) => {
    events.push([command, ...args]);
    if (command === "git") return args[0] === "show" ? commitDate : args[0] === "status" ? dirty : current;
    assert.equal(options.env.BUILD_DATE, commitDate);
    if (command === "node") {
      if (state.scanError) throw state.scanError;
      return "";
    }
    onDocker(args);
    if (args[0] === "compose" && args[1] === "config") {
      const resolved = resolvedCompose(options.env);
      state.tuneConfig(resolved);
      return JSON.stringify(resolved);
    }
    if (args[0] === "image" && args[1] === "inspect") return imageInspection(args[2], args[4], state.artifactRevision);
    if (args[0] === "inspect") {
      if (args.at(-1) === "db") return state.database;
      if (args.at(-1) === office) return `true ${state.health} ${state.officeRevision} ${state.officeImage}`;
      if (args.at(-1) === "migrate") return `exited 0 ${revision} ${state.runningIds.migrate}`;
      return `true ${revision} ${state.runningIds[args.at(-1)]}`;
    }
    if (args[0] === "compose" && args[1] === "ps" && args.includes("--quiet")) return args.at(-1);
    return "";
  };
  return { events, execute, state, environment: { E2E_PDF_OFFICE_SANDBOX_IMAGE: imageId }, quality: () => events.push(["quality-proof"]),
    record: (recorded) => events.push(["record-retention", recorded]),
    setDirty: value => { dirty = value; }, setRevision: value => { current = value; },
    setDocker: value => { onDocker = value; } };
}

function standaloneBuildFixture(t) {
  const releasesRoot = realpathSync.native(mkdtempSync(join(
    process.env.PERFECTUTILITARES_TEST_TMP ?? tmpdir(), "perfectutilitares-build-",
  )));
  t.after(() => rmSync(releasesRoot, { recursive: true, force: true }));
  const directory = join(releasesRoot, "candidate.123");
  const cwd = join(directory, "source", "web");
  mkdirSync(cwd, { recursive: true });
  return { cwd, platform: "linux", releasesRoot, directory, marker: join(directory, "build.exit"), withLock: (_, action) => action() };
}

test("managed builds hold the quality lock through publication", { skip: process.platform !== "linux" }, (t) => {
  const files = standaloneBuildFixture(t);
  runStandaloneBuild({
    ...files,
    withLock: withQualityLock,
    build: () => {
      assert.throws(() => withQualityLock(files.directory, () => assert.fail("lock must be held")), /em andamento/);
      assert.equal(existsSync(files.marker), false);
    },
  });
  withQualityLock(files.directory, () => assert.equal(readFileSync(files.marker, "utf8"), "0\n"));
});

test("the standalone build removes stale success before quality and records only completed builds", (t) => {
  const files = standaloneBuildFixture(t);
  writeFileSync(files.marker, "0\n");
  const f = releaseFixture();
  runStandaloneBuild({
    ...files,
    build: () => releaseProduction("build", {
      ...f,
      quality: () => {
        assert.equal(existsSync(files.marker), false);
        f.quality();
      },
      execute: (...args) => {
        assert.equal(existsSync(files.marker), false);
        return f.execute(...args);
      },
    }),
  });
  assert.equal(readFileSync(files.marker, "utf8"), "0\n");
  assert.deepEqual(readdirSync(files.directory).sort(), ["build.exit", "source"]);
  assert.ok(f.events.some(event => event[0] === "node" && event[1] === "scripts/audit-container-images.mjs"));
});

test("a failed standalone build preserves its error and cannot leave an old success marker", (t) => {
  const files = standaloneBuildFixture(t);
  writeFileSync(files.marker, "0\n");
  const f = releaseFixture();
  const failure = new Error("scan failed");
  f.state.scanError = failure;
  assert.throws(() => runStandaloneBuild({
    ...files, build: () => releaseProduction("build", f),
  }), error => error === failure);
  assert.deepEqual(readdirSync(files.directory), ["source"]);
});

test("standalone builds outside the exact managed Linux layout leave files alone", (t) => {
  const files = standaloneBuildFixture(t);
  writeFileSync(files.marker, "existing\n");
  let builds = 0;
  const build = () => { builds++; };
  runStandaloneBuild({ ...files, platform: "win32", build });
  runStandaloneBuild({ ...files, cwd: join(files.directory, "copy", "source", "web"), build });
  runStandaloneBuild({ ...files, cwd: join(files.releasesRoot, "..", "copy", "source", "web"), build });
  assert.equal(builds, 3);
  assert.equal(readFileSync(files.marker, "utf8"), "existing\n");
});

test("standalone builds refuse a directory or symbolic link at the marker path", (t) => {
  const files = standaloneBuildFixture(t);
  const build = () => assert.fail("unsafe marker must be detected before build");
  mkdirSync(files.marker);
  assert.throws(() => runStandaloneBuild({ ...files, build }), /arquivo regular/);
  rmdirSync(files.marker);
  const source = join(files.directory, "source");
  symlinkSync(source, files.marker, "junction");
  assert.throws(() => runStandaloneBuild({ ...files, build }), /arquivo regular/);
  assert.equal(realpathSync.native(files.marker), source);
  assert.ok(existsSync(files.cwd));
});

test("standalone builds refuse a symbolic release path and never replace a newly created marker", (t) => {
  const files = standaloneBuildFixture(t);
  const alias = join(files.releasesRoot, "alias");
  symlinkSync(files.directory, alias, "junction");
  assert.throws(() => runStandaloneBuild({
    ...files,
    cwd: join(alias, "source", "web"),
    build: () => assert.fail("symbolic release path must be detected before build"),
  }), /canônico/);
  assert.equal(existsSync(files.marker), false);

  assert.throws(() => runStandaloneBuild({
    ...files,
    build: () => mkdirSync(files.marker),
  }), { code: "EEXIST" });
  assert.deepEqual(readdirSync(files.directory).sort(), ["build.exit", "source"]);
  assert.deepEqual(readdirSync(files.marker), []);
});

test("a completed build cannot mark a different release directory at the same path", (t) => {
  const files = standaloneBuildFixture(t);
  const original = join(files.releasesRoot, "original");
  assert.throws(() => runStandaloneBuild({
    ...files,
    build: () => {
      renameSync(files.directory, original);
      mkdirSync(files.cwd, { recursive: true });
    },
  }), /mudou durante a execução/);
  assert.equal(existsSync(files.marker), false);
  assert.equal(existsSync(join(original, "build.exit")), false);
});

test("absent, failed, partial, stale and changed proof denies before ANY Docker command", () => {
  for (const reason of ["absent", "failed", "partial", "stale", "content-change"]) {
    const f = releaseFixture();
    assert.throws(() => releaseProduction("deploy", { ...f, quality: () => { throw new Error(reason); } }), new RegExp(reason));
    assert.equal(f.events.some(event => event[0] === "docker"), false);
  }
});

test("one deploy consumes proof before config/build/up and preserves service revision checks", () => {
  const f = releaseFixture(); releaseProduction("deploy", f);
  const operations = f.events.filter(event => event[0] !== "git");
  assert.deepEqual(operations.slice(0, 5).map(event => event.slice(0, 3)), [
    ["quality-proof"], ["docker", "compose", "config"], ["docker", "image", "inspect"], ["quality-proof"],
    ["docker", "compose", "build"],
  ]);
  const scan = operations.findIndex(event => event[0] === "node");
  assert.deepEqual(operations[scan], ["node", "scripts/audit-container-images.mjs", imageId, ...Object.values(imageIds)]);
  assert.ok(scan < operations.findIndex(event => event[2] === "up"));
  assert.deepEqual(f.events.filter(event => event[2] === "build"), [["docker", "compose", "build", "migrate", ...coreServices]]);
  assert.deepEqual(f.events.filter(event => event[2] === "up").map(event => event.at(-1)), [office, "escalas-solver"]);
  assert.ok(f.events.some(event => event.at(-1) === "/app/pdf-office-healthcheck.mjs"));
  assert.equal(f.events.some(event => event[0] === "npm"), false);
});

test("a healthy deploy records the release in retention only after the final health checks", () => {
  const f = releaseFixture(); releaseProduction("deploy", f);
  const last = f.events.at(-1);
  assert.deepEqual(last, ["record-retention", revision]);
  assert.deepEqual(f.events.at(-2).slice(0, 3), ["docker", "compose", "ps"]);
  assert.equal(f.events.filter(event => event[0] === "record-retention").length, 1);
});

test("a failed deploy or a standalone build never records a release", () => {
  const failing = releaseFixture();
  failing.state.health = "unhealthy";
  assert.throws(() => releaseProduction("deploy", failing));
  assert.equal(failing.events.some(event => event[0] === "record-retention"), false);
  const build = releaseFixture(); releaseProduction("build", build);
  assert.equal(build.events.some(event => event[0] === "record-retention"), false);
});

const retentionLock = "/run/lock/server-operations.lock";
function retentionFixture(overrides = {}) {
  const reports = [], spawned = [];
  return {
    reports, spawned,
    options: {
      environment: {}, report: message => reports.push(message), scriptExists: () => true,
      readLink: () => retentionLock, uid: () => 0,
      spawn: (command, args, options) => { spawned.push([command, args, options]); return { status: 0 }; },
      ...overrides,
    },
  };
}

test("retention recording runs the installed script with the operations lock descriptor", () => {
  const f = retentionFixture();
  assert.equal(recordRetention(revision, f.options), "recorded");
  assert.equal(f.spawned.length, 1);
  const [command, args, options] = f.spawned[0];
  assert.equal(command, "/usr/bin/python3");
  assert.deepEqual(args, ["-I", "-B", "/usr/local/libexec/perfectutilitares-release-retention/server-release-retention.py", "--record-only", revision]);
  assert.equal(options.stdio.length, 10);
  assert.equal(options.stdio[9], 9);
  assert.deepEqual(options.env, { PATH: "/usr/bin:/bin" });
  assert.deepEqual(f.reports, []);
});

test("the recorded-deploy wrapper owns the recording and the script does not repeat it", () => {
  const f = retentionFixture({ environment: { PERFECTUTILITARES_RETENTION_RECORDED_BY_WRAPPER: "1" } });
  assert.equal(recordRetention(revision, f.options), "wrapper");
  assert.deepEqual(f.spawned, []);
});

test("retention recording failures warn with the manual command and never throw", () => {
  for (const [name, overrides, outcome] of [
    ["script missing", { scriptExists: () => false }, "absent"],
    ["lock not inherited", { readLink: () => { throw new Error("ENOENT"); } }, "unlocked"],
    ["another descriptor", { readLink: () => "/tmp/other" }, "unlocked"],
    ["not root", { uid: () => 1000 }, "unlocked"],
    ["deferred", { spawn: () => ({ status: 75 }) }, "failed"],
    ["spawn error", { spawn: () => ({ error: new Error("EPERM") }) }, "failed"],
  ]) {
    const f = retentionFixture(overrides);
    assert.equal(recordRetention(revision, f.options), outcome, name);
    assert.equal(f.reports.length, 1, name);
    assert.match(f.reports[0], /^Aviso: /, name);
    assert.match(f.reports[0], new RegExp(`--record-only ${revision}`), name);
    if (outcome !== "failed") assert.deepEqual(f.spawned, [], name);
  }
});

test("first payroll registry release requires cutover pause before building, even with a valid receipt", () => {
  const f = releaseFixture();
  const oldRevision = "e".repeat(40);
  f.state.tuneConfig = config => { config.services.app.environment = { ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED: "0" }; };
  const execute = (command, args, options) => {
    if (command === "docker" && args[0] === "inspect" && args.at(-1) === "app" && args[args.indexOf("--format") + 1].startsWith("{{index")) return oldRevision;
    if (command === "git" && args[0] === "ls-tree") return args[2] === revision ? args.at(-1) : "";
    return f.execute(command, args, options);
  };
  assert.throws(() => releaseProduction("deploy", { ...f, execute }), /ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED=1/);
  assert.ok(f.events.every(event => event[2] !== "build" && event[2] !== "up"));
  f.state.tuneConfig = config => { config.services.app.environment = { ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED: "1" }; };
  assert.doesNotThrow(() => releaseProduction("deploy", { ...f, execute }));
});

test("local PostgreSQL release applies the pinned migrator without pulling or recreating the database", () => {
  const f = releaseFixture();
  f.state.tuneConfig = config => { config.services.db.image = databaseImage; };
  releaseProduction("deploy", f);
  const updates = f.events.filter(event => event[2] === "up");
  assert.deepEqual(updates.map(event => event.at(-1)), ["migrate", office, "escalas-solver"]);
  assert.ok(updates.every(event => event.includes("--no-deps")));
  assert.deepEqual(updates[0].slice(-3), ["--exit-code-from", "migrate", "migrate"]);
  assert.ok(f.events.filter(event => event[1] === "inspect" && event.at(-1) === "db").length >= 3);
  assert.ok(f.events.every(event => event[2] !== "pull"));
});

test("local PostgreSQL release refuses a migration-status override, wrong image or a database restart", () => {
  const override = releaseFixture();
  override.state.tuneConfig = config => {
    config.services.db.image = databaseImage;
    config.services.migrate.command = ["prisma", "migrate", "status"];
  };
  assert.throws(() => releaseProduction("deploy", override), /migrador foi substituído/);
  const mismatch = releaseFixture();
  mismatch.state.tuneConfig = config => { config.services.db.image = imageId; };
  assert.throws(() => releaseProduction("deploy", mismatch), /imagem local saudável/);
  assert.ok(mismatch.events.every(event => event[2] !== "up"));
  const restart = releaseFixture();
  restart.state.tuneConfig = config => { config.services.db.image = databaseImage; };
  restart.setDocker(args => {
    if (args[1] === "up" && args.at(-1) === "migrate") {
      restart.state.database = "healthy " + databaseImage + " 2026-12-02T11:00:00.000Z";
    }
  });
  assert.throws(() => releaseProduction("deploy", restart), /PostgreSQL mudou/);
  assert.deepEqual(restart.events.filter(event => event[2] === "up").map(event => event.at(-1)), ["migrate"]);
});

test("a failed scan prevents all promotion and labels alone cannot authorize a running image", () => {
  const failedScan = releaseFixture();
  failedScan.state.scanError = new Error("scan failed");
  assert.throws(() => releaseProduction("deploy", failedScan), /scan failed/);
  assert.equal(failedScan.events.some(event => event[2] === "up" || event[2] === "tag"), false);

  for (const service of ["app", "migrate"]) {
    const fixture = releaseFixture();
    fixture.state.runningIds[service] = "sha256:" + "e".repeat(64);
    assert.throws(() => releaseProduction("deploy", fixture), /contêiner.*(revisão|imagem)/);
  }
});

test("normal deploy refuses unsafe Office topology before doing a build", () => {
  for (const tune of [
    config => { config.services[office].network_mode = "bridge"; },
    config => { config.services[office].env_file = ["private.env"]; },
    config => { config.services[office].pull_policy = "always"; },
    config => { config.services[office].volumes.push({ type: "bind", source: "/private", target: "/data" }); },
    config => { config.services["pdf-worker"].volumes[0].read_only = false; },
    config => { config.volumes["pdf-office-socket"].external = true; },
  ]) {
    const f = releaseFixture(); f.state.tuneConfig = tune;
    assert.throws(() => releaseProduction("deploy", f), /Composição Office/);
    assert.equal(f.events.some(event => event[2] === "build" || event[2] === "up"), false);
  }
});

test("a stale artifact or an unhealthy or mismatched sandbox never allows promotion of app and worker", () => {
  for (const changes of [{ artifactRevision: "b".repeat(40) }, { health: "unhealthy" },
    { officeImage: "sha256:" + "b".repeat(64) }, { officeRevision: "b".repeat(40) }]) {
    const f = releaseFixture(); Object.assign(f.state, changes);
    assert.throws(() => releaseProduction("deploy", f), /imagem|saudável/);
    assert.ok(f.events.filter(event => event[2] === "up").every(event => event.at(-1) === office));
  }
});

test("dirty or changed checkout is refused initially and after Compose validation", () => {
  const dirty = releaseFixture(); dirty.setDirty(" M web/source.ts");
  assert.throws(() => releaseProduction("build", dirty), /limpo/);
  assert.equal(dirty.events.some(event => event[0] === "docker"), false);
  for (const change of ["dirty", "revision"]) {
    const f = releaseFixture();
    f.setDocker(args => { if (args[1] === "config") change === "dirty" ? f.setDirty(" M web/source.ts") : f.setRevision("b".repeat(40)); });
    assert.throws(() => releaseProduction("deploy", f), /limpo/);
    assert.equal(f.events.some(event => event[2] === "build"), false);
  }
});

test("source proof is revalidated before build and before up, without rerunning quality", () => {
  for (const failAt of [2, 3]) {
    const f = releaseFixture(); let checks = 0;
    assert.throws(() => releaseProduction("deploy", { ...f, quality: () => {
      if (++checks === failAt) throw new Error("source changed");
    } }), /source changed/);
    assert.equal(f.events.some(event => event[2] === "up"), false);
    assert.equal(f.events.some(event => event[2] === "build"), failAt === 3);
  }
  const f = releaseFixture(); let checks = 0;
  assert.throws(() => releaseProduction("deploy", { ...f, quality: () => {
    if (++checks === 4) throw new Error("source changed after sandbox startup");
  } }), /source changed after sandbox startup/);
  assert.deepEqual(f.events.filter(event => event[2] === "up").map(event => event.at(-1)), [office]);
});

test("Compose failure stops build and deploy; invalid mode never calls Docker", () => {
  const f = releaseFixture(); f.setDocker(() => { throw new Error("Compose invalid"); });
  assert.throws(() => releaseProduction("deploy", f), /Compose invalid/);
  assert.equal(f.events.some(event => event[2] === "build"), false);
  assert.throws(() => releaseProduction("other", f), /Uso/);
});

function emergencyFixture() {
  const calls = [], messages = [];
  const state = {
    head: revision, dirty: "", database: "db-1", health: "true healthy", deployed: "b".repeat(40),
    prismaDiff: "", ancestor: true, runtimeService: "", runtimeState: "",
    officeDiff: "", officeHealth: "healthy", officeContainer: office,
    beforeDocker() {}, afterBuild() {}, afterUp() {},
  };
  return {
    calls, messages, state, environment: { ENABLE_BUILDKIT_GC: "1" }, report: message => messages.push(message),
    record: recorded => calls.push(["record-retention", recorded]),
    execute(command, args, options) {
      calls.push([command, ...args]);
      if (command === "git") {
        if (args[0] === "rev-parse") return state.head;
        if (args[0] === "status") return state.dirty;
         if (args[0] === "show") return commitDate;
        if (args[0] === "diff") return args.includes(":(top)web/ops/pdf-office-sandbox") ? state.officeDiff : state.prismaDiff;
        if (!state.ancestor) throw new Error("incompatible base");
        return "";
      }
      assert.equal(options.env.SOURCE_REVISION, revision);
       assert.equal(options.env.BUILD_DATE, commitDate);
      state.beforeDocker(args);
      if (args[1] === "config") return JSON.stringify(resolvedCompose(options.env));
       if (args[0] === "image" && args[1] === "inspect") return imageInspection(args[2], args[4]);
      if (args[0] === "inspect") {
        if (args.includes(state.database)) return state.health;
        if (args.at(-1) === state.officeContainer) return `true ${state.officeHealth} ${"b".repeat(40)} ${imageId}`;
        if (!args[4].startsWith("{{.State.Running}}")) return state.deployed;
         return args.includes(state.runtimeService) ? state.runtimeState : `true ${revision} ${imageIds[args.at(-1)]}`;
      }
      if (args[1] === "ps" && args.includes("--quiet")) {
        if (args.at(-1) === "db") return state.database;
        if (args.at(-1) === office) return state.officeContainer;
        return args.at(-1);
      }
      if (args[1] === "build") state.afterBuild();
      if (args[1] === "up") state.afterUp();
      return "";
    },
  };
}

test("emergency release deploys only app, PDF and solver, without dependencies or cache cleanup", () => {
  const f = emergencyFixture();
  releaseEmergency(revision, "Falha de Escalas", f);
  assert.deepEqual(f.calls.filter(call => call[0] === "record-retention"), [["record-retention", revision]]);
  assert.deepEqual(f.calls.at(-1), ["record-retention", revision]);
  assert.deepEqual(f.calls.filter(call => call[2] === "build"), [["docker", "compose", "build", ...coreServices]]);
  assert.deepEqual(f.calls.filter(call => call[2] === "up"), [[
    "docker", "compose", "up", "-d", "--no-build", "--pull", "never", "--no-deps", "--wait", "--wait-timeout", "180", ...coreServices,
  ]]);
  assert.deepEqual(f.calls.find(call => call[0] === "node"),
    ["node", "scripts/audit-container-images.mjs", ...coreServices.map(service => imageIds[service])]);
  assert.equal(f.calls.filter(call => call[1] === "inspect" && call[5].startsWith("{{.State.Running}} {{index")).length, 3);
  assert.equal(f.calls.filter(call => call[1] === "inspect" && call.at(-1) === "db-1").length, 3);
  assert.equal(f.calls.some(call => call[1] === "builder" || call.includes("migrate")), false);
  assert.match(f.messages[0], /Falha de Escalas.*Sem suíte nem emissão de comprovante/);
  assert.match(f.messages[1], /concluída/);
});

test("emergency cannot introduce or modify the Office sandbox", () => {
  for (const [changes, error] of [
    [{ officeContainer: "" }, /primeira ativação/],
    [{ officeHealth: "unhealthy" }, /não está saudável/],
    [{ officeDiff: "web/ops/pdf-office-sandbox/server.mjs" }, /não pode alterar/],
  ]) {
    const f = emergencyFixture(); Object.assign(f.state, changes);
    assert.throws(() => releaseEmergency(revision, "Incidente", f), error);
    assert.equal(f.calls.some(call => call[2] === "build" || call[2] === "up"), false);
  }
});

test("emergency release refuses incomplete SHA, unsafe reason, dirty or mismatched HEAD before touching Docker", () => {
  for (const [sha, reason, changes, error] of [
    ["abcd", "Incidente", {}, /SHA completo/],
    [revision, " ", {}, /motivo/],
    [revision, "Incidente\nfalso", {}, /motivo/],
    [revision, "Incidente", { dirty: " M tracked" }, /limpo/],
    [revision, "Incidente", { head: "b".repeat(40) }, /mesma revisão/],
  ]) {
    const f = emergencyFixture();
    Object.assign(f.state, changes);
    assert.throws(() => releaseEmergency(sha, reason, f), error);
    assert.equal(f.calls.some(call => call[0] === "docker"), false);
  }
});

test("emergency release refuses incompatible origins, Prisma changes and an unhealthy database before build", () => {
  for (const [changes, error] of [
    [{ deployed: "unlabeled" }, /revisão inequívoca/],
    [{ ancestor: false }, /ancestral/],
    [{ prismaDiff: "web/prisma/migrations/new/migration.sql" }, /mudanças em Prisma/],
    [{ health: "true starting" }, /banco de produção saudável/],
  ]) {
    const f = emergencyFixture();
    Object.assign(f.state, changes);
    assert.throws(() => releaseEmergency(revision, "Incidente", f), error);
    assert.equal(f.calls.some(call => call[2] === "build"), false);
  }

  const migration = emergencyFixture();
  migration.state.prismaDiff = "web/prisma/migrations/new/migration.sql";
  assert.throws(() => releaseEmergency(revision, "Incidente", migration), /mudanças em Prisma/);
  const paths = [":(top)web/prisma", ":(top)web/prisma.config.ts"];
  const diff = migration.calls.find(call => call[0] === "git" && call[1] === "diff");
  assert.deepEqual(diff?.slice(-5), [migration.state.deployed, revision, "--", ...paths]);
});

test("emergency release stops after build if source, deployed app or database changes", () => {
  for (const [changes, error] of [
    [{ head: "c".repeat(40) }, /mesma revisão/],
    [{ dirty: " M tracked" }, /limpo/],
    [{ deployed: "c".repeat(40) }, /origem mudou/],
    [{ database: "db-2" }, /banco ou a revisão/],
    [{ health: "true unhealthy" }, /banco de produção saudável/],
    [{ officeContainer: "other-office" }, /conversor Office mudou/],
  ]) {
    const f = emergencyFixture();
    f.state.afterBuild = () => Object.assign(f.state, changes);
    assert.throws(() => releaseEmergency(revision, "Incidente", f), error);
    assert.equal(f.calls.some(call => call[2] === "up"), false);
    assert.equal(f.messages.some(message => message.includes("concluída")), false);
  }
});

test("the emergency path never satisfies a later normal deploy's receipt gate", () => {
  const f = emergencyFixture();
  let gateChecks = 0;
  const options = { ...f, quality() {
    gateChecks++;
    throw new Error("receipt required");
  } };
  releaseEmergency(revision, "Incidente", options);
  assert.equal(gateChecks, 0);
  f.calls.length = 0;
  assert.throws(() => releaseProduction("deploy", options), /receipt required/);
  assert.equal(gateChecks, 1);
  assert.equal(f.calls.some(call => call[0] === "docker"), false);
  assert.throws(() => releaseProduction("deploy-emergency", options), /Uso/);
});

test("Compose, build and runtime failures never report emergency success", () => {
  for (const [operation, buildCount, upCount] of [["config", 0, 0], ["build", 1, 0], ["up", 1, 1]]) {
    const f = emergencyFixture();
    f.state.beforeDocker = args => { if (args[1] === operation) throw new Error(`${operation} failed`); };
    assert.throws(() => releaseEmergency(revision, "Incidente", f), new RegExp(`${operation} failed`));
    assert.equal(f.calls.filter(call => call[2] === "build").length, buildCount);
    assert.equal(f.calls.filter(call => call[2] === "up").length, upCount);
    assert.equal(f.messages.some(message => message.includes("concluída")), false);
  }
});

test("emergency completion requires all target revisions and the same healthy database after up", () => {
  for (const [changes, error] of [
    [{ runtimeService: "escalas-solver", runtimeState: `true ${"b".repeat(40)}` }, /escalas-solver.*revisão/],
    [{ database: "db-2" }, /contêiner do banco mudou/],
    [{ health: "true unhealthy" }, /banco de produção saudável/],
  ]) {
    const f = emergencyFixture();
    f.state.afterUp = () => Object.assign(f.state, changes);
    assert.throws(() => releaseEmergency(revision, "Incidente", f), error);
    assert.equal(f.calls.filter(call => call[2] === "up").length, 1);
    assert.equal(f.messages.some(message => message.includes("concluída")), false);
  }
});

const extendedWrites = "ESCALAS_EXTENDED_SNAPSHOT_WRITES";

function extendedRolloutFixture(mode) {
  const f = mode === "deploy" ? releaseFixture() : emergencyFixture();
  const state = { flag: "1", app: "snapshot-app", appRevision: revision, running: "true", health: "healthy",
    image: imageIds.app, imageRevision: revision, retained: true, afterBuild() {} };
  if (mode === "emergency") f.state.deployed = revision;
  const calls = [];
  const execute = (command, args, options) => {
    calls.push([command, ...args]);
    if (command === "docker") {
      if (args[0] === "compose" && args[1] === "config") {
        const config = JSON.parse(f.execute(command, args, options));
        if (state.flag !== undefined) config.services.app.environment = { ...config.services.app.environment, [extendedWrites]: state.flag };
        return JSON.stringify(config);
      }
      if (args[0] === "compose" && args[1] === "ps" && args.includes("--all") && args.at(-1) === "app") return state.app;
      if (args[0] === "inspect" && args.at(-1) === state.app && state.app) {
        return args[4].startsWith("{{index") ? state.appRevision : `${state.running} ${state.health} ${state.image}`;
      }
      if (args[0] === "image" && args[1] === "inspect" && args[2] === `perfectutilitares-release/app:${state.image.slice(7)}`
        && args[4].includes("org.opencontainers.image.revision")) {
        if (!state.retained) throw new Error("Imagem de retorno não encontrada");
        return `${state.image} ${state.imageRevision}`;
      }
      if (args[0] === "compose" && args[1] === "build") state.afterBuild();
    }
    return f.execute(command, args, options);
  };
  const release = () => mode === "deploy" ? releaseProduction("deploy", { ...f, execute })
    : releaseEmergency(revision, "Ativação deliberada", { ...f, execute });
  return { calls, release, state };
}

for (const mode of ["deploy", "emergency"]) {
  test(`${mode}: snapshot writes are off on a first promotion; invalid values fail closed`, () => {
    for (const flag of [undefined, "0"]) {
      const f = extendedRolloutFixture(mode);
      Object.assign(f.state, { flag, appRevision: "b".repeat(40) });
      assert.doesNotThrow(f.release);
      assert.ok(!f.calls.some(call => call.at(-1) === "snapshot-app"));
    }
    for (const flag of ["", "true", " 1", 1, null]) {
      const f = extendedRolloutFixture(mode);
      f.state.flag = flag;
      assert.throws(f.release, /ESCALAS_EXTENDED_SNAPSHOT_WRITES/);
      assert.ok(f.calls.every(call => call[2] !== "build" && call[2] !== "up"));
    }
  });

  test(`${mode}: snapshot writes require the same active healthy revision and its retained image before build`, () => {
    for (const changes of [
      { appRevision: "b".repeat(40) }, { app: "" }, { app: "snapshot-app\nother-app" },
      { running: "false" }, { health: "unhealthy" }, { image: "tag-movível" },
      { imageRevision: "b".repeat(40) }, { retained: false },
    ]) {
      const f = extendedRolloutFixture(mode);
      Object.assign(f.state, changes);
      assert.throws(f.release, /ESCALAS_EXTENDED_SNAPSHOT_WRITES/);
      assert.ok(f.calls.every(call => call[2] !== "build" && call[2] !== "up"));
    }
    const alreadyPromoted = extendedRolloutFixture(mode);
    assert.doesNotThrow(alreadyPromoted.release);
    assert.ok(alreadyPromoted.calls.some(call => call[2] === "up" && call.includes("app")));
  });

  test(`${mode}: refuses snapshot flag or active image drift before replacing the app`, () => {
    for (const [first, next] of [
      [{ flag: "0" }, { flag: "1" }],
      [{ flag: "1" }, { app: "new-snapshot-app" }],
      [{ flag: "1" }, { image: "sha256:" + "9".repeat(64) }],
    ]) {
      const f = extendedRolloutFixture(mode);
      Object.assign(f.state, first);
      f.state.afterBuild = () => Object.assign(f.state, next);
      assert.throws(f.release, /ESCALAS_EXTENDED_SNAPSHOT_WRITES/);
      assert.equal(f.calls.some(call => call[2] === "up" && call.includes("app")), false);
    }
  });
}
