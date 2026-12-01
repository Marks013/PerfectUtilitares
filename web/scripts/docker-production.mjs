import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { assertReleaseQuality } from "./release-quality.mjs";

export const productionServices = ["app", "pdf-worker", "escalas-solver"];
const revisionPattern = /^[0-9a-f]{40}$/;
const usage = "Uso: node scripts/docker-production.mjs <build|deploy> ou deploy-emergency <sha> <motivo>.";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    encoding: "utf8",
    stdio: options.capture ? ["ignore", "pipe", "pipe"] : "inherit",
    env: options.env ?? process.env,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    const detail = options.capture ? (result.stderr || result.stdout || "").trim() : "";
    throw new Error(`${command} ${args.join(" ")} falhou${detail ? `: ${detail}` : ""}`);
  }
  return options.capture ? result.stdout.trim() : "";
}

export function assertRunningRevision(service, revision, env, execute = run) {
  const ids = runningContainers(service, env, execute);
  if (!ids.length) {
    throw new Error(`Nenhum contêiner de ${service} está em execução após o deploy.`);
  }

  const states = execute(
    "docker",
    [
      "inspect",
      "--type", "container",
      "--format", '{{.State.Running}} {{index .Config.Labels "org.opencontainers.image.revision"}}',
      ...ids,
    ],
    { env, capture: true },
  ).split(/\r?\n/);
  if (states.length !== ids.length || states.some((state) => state !== `true ${revision}`)) {
    throw new Error(
      `Nem todos os contêineres de ${service} estão ativos na revisão ${revision}.`,
    );
  }
}

function assertCleanRevision(revision, execute) {
  const status = execute("git", ["status", "--porcelain"], { capture: true });
  if (status || execute("git", ["rev-parse", "HEAD"], { capture: true }) !== revision) {
    throw new Error("O build de produção exige o repositório limpo e a mesma revisão durante o release.");
  }
}

function releaseEnvironment(environment, revision) {
  return {
    ...environment,
    BUILDKIT_PROGRESS: environment.BUILDKIT_PROGRESS ?? "plain",
    BUILD_DATE: new Date().toISOString(),
    SOURCE_REVISION: revision,
  };
}

export function releaseProduction(mode, { execute = run, environment = process.env, quality = assertReleaseQuality } = {}) {
  if (mode !== "build" && mode !== "deploy") throw new Error(usage);
  const revision = execute("git", ["rev-parse", "HEAD"], { capture: true });
  function verifySource() {
    assertCleanRevision(revision, execute);
    quality({ env: environment });
  }
  verifySource(); // No Docker command, including config, before complete quality proof.
  const env = releaseEnvironment(environment, revision);
  execute("docker", ["compose", "config", "--quiet"], { env });
  verifySource();
  execute("docker", ["compose", "build", "migrate", ...productionServices], { env });

  if (mode === "deploy") {
    verifySource();
    execute("docker", ["compose", "up", "-d", "--no-build", "--wait", "--wait-timeout", "180", ...productionServices], { env });
    for (const service of productionServices) assertRunningRevision(service, revision, env, execute);
    execute("docker", ["compose", "ps"], { env });
  }

  // O cache do builder pode ser compartilhado por outros projetos do servidor.
  if (environment.ENABLE_BUILDKIT_GC === "1" && environment.SKIP_BUILDKIT_GC !== "1") {
    execute("docker", ["builder", "prune", "--force", "--filter", "until=168h"]);
    execute("docker", ["builder", "prune", "--force", "--max-used-space=15gb"]);
  }
}

function runningContainers(service, env, execute) {
  return execute("docker", ["compose", "ps", "--quiet", "--status", "running", service], { env, capture: true })
    .split(/\r?\n/).filter(Boolean);
}

function runningAppRevision(env, execute) {
  const ids = runningContainers("app", env, execute);
  if (!ids.length) throw new Error("A implantação emergencial exige o app de produção em execução.");
  const revisions = execute("docker", [
    "inspect", "--type", "container", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', ...ids,
  ], { env, capture: true }).split(/\r?\n/);
  if (revisions.length !== ids.length || !revisionPattern.test(revisions[0]) || revisions.some(sha => sha !== revisions[0])) {
    throw new Error("A implantação emergencial exige uma revisão inequívoca do app em execução.");
  }
  return revisions[0];
}

function healthyDatabase(env, execute) {
  const ids = runningContainers("db", env, execute);
  if (ids.length !== 1 || execute("docker", [
    "inspect", "--type", "container", "--format", "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", ids[0],
  ], { env, capture: true }) !== "true healthy") {
    throw new Error("A implantação emergencial exige exatamente um banco de produção saudável.");
  }
  return ids[0];
}

export function releaseEmergency(revision, reason, { execute = run, environment = process.env, report = console.info } = {}) {
  if (typeof revision !== "string" || !revisionPattern.test(revision)) {
    throw new Error("Informe o SHA completo (40 caracteres) da revisão emergencial.");
  }
  if (typeof reason !== "string" || !reason.trim() || reason.length > 240 || /[\p{C}\p{Zl}\p{Zp}]/u.test(reason)) {
    throw new Error("Informe o motivo da emergência em uma linha de até 240 caracteres, sem dados sensíveis.");
  }
  assertCleanRevision(revision, execute);
  const env = releaseEnvironment(environment, revision);
  execute("docker", ["compose", "config", "--quiet"], { env });
  const database = healthyDatabase(env, execute);
  const deployed = runningAppRevision(env, execute);
  try {
    execute("git", ["merge-base", "--is-ancestor", deployed, revision]);
  } catch (cause) {
    throw new Error("A revisão em execução deve existir no checkout e ser ancestral da revisão emergencial.", { cause });
  }
  const databaseChanges = execute("git", [
    "diff", "--name-only", "--no-ext-diff", deployed, revision, "--", ":(top)web/prisma", ":(top)web/prisma.config.ts",
  ], { capture: true });
  if (databaseChanges) throw new Error("A implantação emergencial não aceita mudanças em Prisma; use o fluxo normal de migração.");
  assertCleanRevision(revision, execute);
  report(`Implantação emergencial: revisão=${revision}, anterior=${deployed}, motivo=${JSON.stringify(reason.trim())}. Sem suíte nem emissão de comprovante.`);
  execute("docker", ["compose", "build", ...productionServices], { env });
  if (healthyDatabase(env, execute) !== database || runningAppRevision(env, execute) !== deployed) {
    throw new Error("O banco ou a revisão de origem mudou durante o build emergencial.");
  }
  assertCleanRevision(revision, execute);
  execute("docker", ["compose", "up", "-d", "--no-build", "--no-deps", "--wait", "--wait-timeout", "180", ...productionServices], { env });
  for (const service of productionServices) assertRunningRevision(service, revision, env, execute);
  if (healthyDatabase(env, execute) !== database) throw new Error("O contêiner do banco mudou durante a implantação emergencial.");
  execute("docker", ["compose", "ps"], { env });
  report(`Implantação emergencial concluída: revisão=${revision}.`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [mode, revision, reason, ...extra] = process.argv.slice(2);
    if (mode === "deploy-emergency") {
      if (!revision || !reason || extra.length) throw new Error(usage);
      releaseEmergency(revision, reason);
    } else {
      if (process.argv.length !== 3) throw new Error(usage);
      releaseProduction(mode);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
