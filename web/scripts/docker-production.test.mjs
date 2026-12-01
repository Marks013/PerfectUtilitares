import assert from "node:assert/strict";
import test from "node:test";
import { assertRunningRevision, productionServices, releaseEmergency, releaseProduction } from "./docker-production.mjs";

const revision = "a".repeat(40);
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
  const execute = (command, args) => {
    events.push([command, ...args]);
    if (command === "git") return args[0] === "status" ? dirty : current;
    onDocker(args);
    if (args[0] === "inspect") return `true ${revision}`;
    if (args[0] === "compose" && args[1] === "ps" && args.includes("--quiet")) return "container";
    return "";
  };
  return { events, execute, environment: {}, quality: () => events.push(["quality-proof"]),
    setDirty: value => { dirty = value; }, setRevision: value => { current = value; },
    setDocker: value => { onDocker = value; } };
}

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
  assert.deepEqual(operations.slice(0, 6).map(event => event.slice(0, 3)), [
    ["quality-proof"], ["docker", "compose", "config"], ["quality-proof"],
    ["docker", "compose", "build"], ["quality-proof"], ["docker", "compose", "up"],
  ]);
  assert.equal(f.events.filter(event => event[0] === "docker" && event[2] === "build").length, 1);
  assert.equal(f.events.filter(event => event[0] === "docker" && event[1] === "inspect").length, productionServices.length);
  assert.equal(f.events.some(event => event[0] === "npm"), false);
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
    beforeDocker() {}, afterBuild() {}, afterUp() {},
  };
  return {
    calls, messages, state, environment: { ENABLE_BUILDKIT_GC: "1" }, report: message => messages.push(message),
    execute(command, args, options) {
      calls.push([command, ...args]);
      if (command === "git") {
        if (args[0] === "rev-parse") return state.head;
        if (args[0] === "status") return state.dirty;
        if (args[0] === "diff") return state.prismaDiff;
        if (!state.ancestor) throw new Error("incompatible base");
        return "";
      }
      assert.equal(options.env.SOURCE_REVISION, revision);
      state.beforeDocker(args);
      if (args[0] === "inspect") {
        if (args.includes(state.database)) return state.health;
        if (!args[4].startsWith("{{.State.Running}}")) return state.deployed;
        return args.includes(state.runtimeService) ? state.runtimeState : `true ${revision}`;
      }
      if (args[1] === "ps" && args.includes("--quiet")) return args.at(-1) === "db" ? state.database : args.at(-1);
      if (args[1] === "build") state.afterBuild();
      if (args[1] === "up") state.afterUp();
      return "";
    },
  };
}

test("emergency release deploys only app, PDF and solver, without dependencies or cache cleanup", () => {
  const f = emergencyFixture();
  releaseEmergency(revision, "Falha de Escalas", f);
  assert.deepEqual(f.calls.filter(call => call[2] === "build"), [["docker", "compose", "build", ...productionServices]]);
  assert.deepEqual(f.calls.filter(call => call[2] === "up"), [[
    "docker", "compose", "up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "180", ...productionServices,
  ]]);
  assert.equal(f.calls.filter(call => call[1] === "inspect" && call[5].startsWith("{{.State.Running}} {{index")).length, 3);
  assert.equal(f.calls.filter(call => call[1] === "inspect" && call.at(-1) === "db-1").length, 3);
  assert.equal(f.calls.some(call => call[1] === "builder" || call.includes("migrate")), false);
  assert.match(f.messages[0], /Falha de Escalas.*Sem suíte nem emissão de comprovante/);
  assert.match(f.messages[1], /concluída/);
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
