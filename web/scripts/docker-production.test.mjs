import assert from "node:assert/strict";
import test from "node:test";
import { assertRunningRevision, productionServices, releaseProduction } from "./docker-production.mjs";
import { releasePostgresImage } from "./release-test-postgres.mjs";

const revision = "a".repeat(40);
const databaseImage = "sha256:" + "b".repeat(64);
const databaseContainer = "c".repeat(64);
const databasePath = "/srv/perfectutilitares/postgres new";
const dataMount = {
  Type: "bind", Source: databasePath, Destination: "/var/lib/postgresql/data", RW: true,
};
const env = { SOURCE_REVISION: revision };
function executor(ids, states, calls = []) {
  return (command, args, options) => {
    calls.push({ command, args, options });
    return args[0] === "compose" ? ids : states;
  };
}

test("every built and deployed service, including Solver, must match its revision", () => {
  assert.deepEqual(productionServices, ["app", "pdf-worker", "escalas-solver"]);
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
  let localImage = databaseImage;
  let database = {
    id: databaseContainer, image: databaseImage, reference: releasePostgresImage, running: true, health: "healthy",
    mounts: [dataMount],
  };
  const execute = (command, args) => {
    events.push([command, ...args]);
    if (command === "git") return args[0] === "status" ? dirty : current;
    onDocker(args);
    if (args[0] === "image" && args[1] === "inspect") return localImage;
    if (args[0] === "inspect") {
      if (args.at(-1) === database.id) {
        const state = [database.id, database.image, database.running, database.health, database.reference].join(" ");
        assert.ok(args[args.indexOf("--format") + 1].endsWith("{{json .Mounts}}"));
        return state + "\n" + JSON.stringify(database.mounts);
      }
      return "true " + revision;
    }
    if (args[0] === "compose" && args[1] === "ps" && args.includes("--quiet")) {
      return args.at(-1) === "db" ? database.list ?? database.id : "container";
    }
    return "";
  };
  return {
    events, execute, environment: { PERFECTUTILITARES_POSTGRES_IMAGE_ID: databaseImage, POSTGRES_DATA_DIR: databasePath },
    quality: () => events.push(["quality-proof"]),
    setDirty: value => { dirty = value; }, setRevision: value => { current = value; },
    setDocker: value => { onDocker = value; }, setImage: value => { localImage = value; },
    setDatabase: values => { database = { ...database, ...values }; },
  };
}

test("absent, failed, partial, stale and changed proof denies before ANY Docker command", () => {
  for (const reason of ["absent", "failed", "partial", "stale", "content-change"]) {
    const f = releaseFixture();
    assert.throws(() => releaseProduction("deploy", { ...f, quality: () => { throw new Error(reason); } }), new RegExp(reason));
    assert.equal(f.events.some(event => event[0] === "docker"), false);
  }
});

test("deploy builds once, migrates explicitly and updates services without touching dependencies", () => {
  const f = releaseFixture();
  releaseProduction("deploy", f);
  const operations = f.events.filter(event => event[0] !== "git");
  assert.deepEqual(operations[0], ["quality-proof"]);
  const compose = operations.filter(event => event[0] === "docker" && event[1] === "compose");
  assert.deepEqual(compose.filter(event => event[2] !== "ps"), [
    ["docker", "compose", "config", "--quiet"],
    ["docker", "compose", "build", "migrate", ...productionServices],
    ["docker", "compose", "run", "--rm", "--no-deps", "-T", "--pull", "never", "migrate"],
    ["docker", "compose", "up", "-d", "--no-build", "--no-deps", "--pull", "never",
      "--wait", "--wait-timeout", "180", ...productionServices],
  ]);
  assert.ok(f.events.some(event =>
    event[0] === "docker" && event[1] === "image" && event[2] === "inspect" && event.at(-1) === releasePostgresImage
  ));
  const dbChecks = compose.filter(event => event[2] === "ps" && event.at(-1) === "db");
  assert.equal(dbChecks.length, 4);
  assert.ok(f.events.indexOf(dbChecks[0]) < f.events.indexOf(compose.find(event => event[2] === "build")));
  assert.ok(f.events.indexOf(dbChecks[3]) > f.events.indexOf(compose.find(event => event[2] === "up")));
  assert.equal(f.events.filter(event => event[0] === "docker" && event[1] === "inspect").length,
    dbChecks.length + productionServices.length);
  assert.equal(f.events.some(event => event[0] === "npm"), false);
});

test("build-only keeps the database out of scope", () => {
  const f = releaseFixture();
  releaseProduction("build", { ...f, environment: {} });
  assert.deepEqual(f.events.filter(event => event[0] === "docker"), [
    ["docker", "compose", "config", "--quiet"],
    ["docker", "compose", "build", "migrate", ...productionServices],
  ]);
});

test("an invalid database or image denies deployment before the build", () => {
  const cases = [
    f => { delete f.environment.PERFECTUTILITARES_POSTGRES_IMAGE_ID; },
    f => { f.environment.PERFECTUTILITARES_POSTGRES_IMAGE_ID = "latest"; },
    f => f.setImage("sha256:" + "d".repeat(64)),
    f => f.setDatabase({ list: "" }),
    f => f.setDatabase({ list: "one\ntwo" }),
    f => f.setDatabase({ image: "sha256:" + "d".repeat(64) }),
    f => f.setDatabase({ reference: "postgres:17" }),
    f => f.setDatabase({ running: false }),
    f => f.setDatabase({ health: "unhealthy" }),
    f => f.setDatabase({ health: "unknown" }),
  ];
  for (const setup of cases) {
    const f = releaseFixture();
    setup(f);
    assert.throws(() => releaseProduction("deploy", f));
    assert.equal(f.events.some(event => ["build", "run", "up"].includes(event[2])), false);
  }
});

test("deploy requires an explicit absolute database path and its exact writable bind mount", () => {
  for (const requestedPath of [undefined, "", "storage/postgres"]) {
    const f = releaseFixture();
    f.environment.POSTGRES_DATA_DIR = requestedPath;
    assert.throws(() => releaseProduction("deploy", f), /POSTGRES_DATA_DIR/);
    assert.equal(f.events.some(event => event[0] === "docker"), false);
  }

  for (const mounts of [
    [],
    [{ ...dataMount, Source: "/srv/perfectutilitares/postgres-old" }],
    [{ ...dataMount, Type: "volume" }],
    [{ ...dataMount, RW: false }],
    [dataMount, dataMount],
  ]) {
    const f = releaseFixture();
    f.setDatabase({ mounts });
    assert.throws(() => releaseProduction("deploy", f), /montagem de dados.*POSTGRES_DATA_DIR/);
    assert.equal(f.events.some(event => ["build", "run", "up"].includes(event[2])), false);
  }
});

test("migration failure prevents application services from changing", () => {
  const f = releaseFixture();
  f.setDocker(args => {
    if (args[1] === "run") throw new Error("migration failed");
  });
  assert.throws(() => releaseProduction("deploy", f), /migration failed/);
  assert.equal(f.events.some(event => event[2] === "up"), false);
});

test("database replacement or an unhealthy database stops the release at the next check", () => {
  for (const operation of ["build", "run", "up"]) {
    for (const databaseChange of [
      { id: "d".repeat(64) }, { health: "unhealthy" }, { mounts: [{ ...dataMount, RW: false }] },
    ]) {
      const f = releaseFixture();
      f.setDocker(args => {
        if (args[0] === "compose" && args[1] === operation) f.setDatabase(databaseChange);
      });
      assert.throws(() => releaseProduction("deploy", f), /PostgreSQL/);
      assert.equal(f.events.some(event => event[2] === "run"), operation !== "build");
      assert.equal(f.events.some(event => event[2] === "up"), operation === "up");
      assert.equal(f.events.some(event => event.join(" ") === "docker compose ps"), false);
    }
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

test("source proof is revalidated before build, migration and start, without rerunning quality", () => {
  for (const failAt of [2, 3, 4]) {
    const f = releaseFixture(); let checks = 0;
    assert.throws(() => releaseProduction("deploy", { ...f, quality: () => {
      if (++checks === failAt) throw new Error("source changed");
    } }), /source changed/);
    assert.equal(f.events.some(event => event[2] === "up"), false);
    assert.equal(f.events.some(event => event[2] === "build"), failAt >= 3);
    assert.equal(f.events.some(event => event[2] === "run"), failAt === 4);
  }
});

test("Compose failure stops build and deploy; invalid mode never calls Docker", () => {
  const f = releaseFixture(); f.setDocker(() => { throw new Error("Compose invalid"); });
  assert.throws(() => releaseProduction("deploy", f), /Compose invalid/);
  assert.equal(f.events.some(event => event[2] === "build"), false);
  assert.throws(() => releaseProduction("other", f), /Uso/);
});
