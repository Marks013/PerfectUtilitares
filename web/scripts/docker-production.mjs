import { spawnSync } from "node:child_process";
import { posix } from "node:path";
import { pathToFileURL } from "node:url";
import { assertReleaseQuality } from "./release-quality.mjs";
import { assertReleasePostgresImage, releasePostgresImage } from "./release-test-postgres.mjs";

export const productionServices = ["app", "pdf-worker", "escalas-solver"];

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
  const ids = execute(
    "docker",
    ["compose", "ps", "--quiet", "--status", "running", service],
    { env, capture: true },
  ).split(/\r?\n/).filter(Boolean);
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

function assertRunningDatabase(imageId, env, execute, expectedContainerId) {
  const ids = execute(
    "docker", ["compose", "ps", "--quiet", "--status", "running", "db"],
    { env, capture: true },
  ).split(/\s+/).filter(Boolean);
  if (ids.length !== 1) {
    throw new Error("O deploy exige exatamente um contêiner PostgreSQL em execução.");
  }

  const [state, mountsJson] = execute(
    "docker",
    [
      "inspect", "--type", "container", "--format",
      "{{.Id}} {{.Image}} {{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{else}}unknown{{end}} {{.Config.Image}}\n{{json .Mounts}}",
      ids[0],
    ],
    { env, capture: true },
  ).split(/\r?\n/);
  const [id, image, running, health, reference] = state.split(/\s+/);
  if (!/^[a-f0-9]{64}$/.test(id) || !id.startsWith(ids[0]) ||
    image !== imageId || reference !== releasePostgresImage || running !== "true" || health !== "healthy") {
    throw new Error("O PostgreSQL em execução precisa estar saudável e usar a imagem aprovada. A troca do banco é uma operação separada.");
  }
  if (expectedContainerId && id !== expectedContainerId) {
    throw new Error("O contêiner PostgreSQL mudou durante o deploy.");
  }
  let mounts;
  try {
    mounts = JSON.parse(mountsJson);
  } catch {
    throw new Error("Não foi possível verificar a montagem de dados do PostgreSQL.");
  }
  const dataMounts = Array.isArray(mounts)
    ? mounts.filter(mount => mount?.Destination === "/var/lib/postgresql/data")
    : [];
  const [dataMount] = dataMounts;
  if (dataMounts.length !== 1 || dataMount.Type !== "bind" ||
    dataMount.RW !== true || dataMount.Source !== env.POSTGRES_DATA_DIR) {
    throw new Error("A montagem de dados do PostgreSQL deve ser do tipo bind, permitir leitura e escrita e corresponder ao caminho em POSTGRES_DATA_DIR.");
  }
  return id;
}

export function releaseProduction(mode, { execute = run, environment = process.env, quality = assertReleaseQuality } = {}) {
  if (!new Set(["build", "deploy"]).has(mode)) throw new Error("Uso: node scripts/docker-production.mjs <build|deploy>");
  const revision = execute("git", ["rev-parse", "HEAD"], { capture: true });
  function verifySource() {
    const status = execute("git", ["status", "--porcelain"], { capture: true });
    if (status || execute("git", ["rev-parse", "HEAD"], { capture: true }) !== revision) {
      throw new Error("O build de produção exige o repositório limpo e a mesma revisão durante o release.");
    }
    quality({ env: environment });
  }
  verifySource(); // No Docker command, including config, before complete quality proof.
  const env = {
    ...environment,
    BUILDKIT_PROGRESS: environment.BUILDKIT_PROGRESS ?? "plain",
    BUILD_DATE: new Date().toISOString(),
    SOURCE_REVISION: revision,
  };
  if (mode === "deploy" &&
    (typeof env.POSTGRES_DATA_DIR !== "string" || !posix.isAbsolute(env.POSTGRES_DATA_DIR))) {
    throw new Error("Defina POSTGRES_DATA_DIR com o caminho absoluto da montagem de dados do PostgreSQL antes do deploy.");
  }
  execute("docker", ["compose", "config", "--quiet"], { env });
  verifySource();
  let database;
  if (mode === "deploy") {
    const imageId = assertReleasePostgresImage(env, reference => execute(
      "docker", ["image", "inspect", "--format", "{{.Id}}", reference], { env, capture: true },
    ));
    database = { imageId, containerId: assertRunningDatabase(imageId, env, execute) };
  }
  execute("docker", ["compose", "build", "migrate", ...productionServices], { env });

  if (database) {
    verifySource();
    assertRunningDatabase(database.imageId, env, execute, database.containerId);
    execute("docker", ["compose", "run", "--rm", "--no-deps", "-T", "--pull", "never", "migrate"], { env });
    verifySource();
    assertRunningDatabase(database.imageId, env, execute, database.containerId);
    execute("docker", [
      "compose", "up", "-d", "--no-build", "--no-deps", "--pull", "never", "--wait", "--wait-timeout", "180",
      ...productionServices,
    ], { env });
    for (const service of productionServices) assertRunningRevision(service, revision, env, execute);
    assertRunningDatabase(database.imageId, env, execute, database.containerId);
    execute("docker", ["compose", "ps"], { env });
  }

  // O cache do builder pode ser compartilhado por outros projetos do servidor.
  if (environment.ENABLE_BUILDKIT_GC === "1" && environment.SKIP_BUILDKIT_GC !== "1") {
    execute("docker", ["builder", "prune", "--force", "--filter", "until=168h"]);
    execute("docker", ["builder", "prune", "--force", "--max-used-space=15gb"]);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Informe somente build ou deploy.");
    releaseProduction(process.argv[2]);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
