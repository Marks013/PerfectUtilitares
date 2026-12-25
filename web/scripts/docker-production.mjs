import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, linkSync, lstatSync, openSync, readlinkSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { assertReleaseQuality } from "./release-quality.mjs";

const officeService = "pdf-office-sandbox";
// Same image as pdf-worker, without credentials or network: it opens the files.
const processorService = "pdf-processor";
const builtApplicationServices = ["app", "pdf-worker", "escalas-solver"];
const applicationServices = ["app", processorService, "pdf-worker", "escalas-solver"];
const buildServices = ["migrate", ...builtApplicationServices];
const releaseImageVariables = {
  app: "RELEASE_APP_IMAGE",
  "pdf-worker": "RELEASE_PDF_WORKER_IMAGE",
  "escalas-solver": "RELEASE_SOLVER_IMAGE",
  migrate: "RELEASE_MIGRATE_IMAGE",
};
export const productionServices = [...applicationServices, officeService];
const revisionPattern = /^[0-9a-f]{40}$/;
const imageIdPattern = /^sha256:[0-9a-f]{64}$/;
const managedReleasesRoot = "/home/ubuntu/perfectutilitares-releases";
const retentionScript = "/usr/local/libexec/perfectutilitares-release-retention/server-release-retention.py";
const operationsLock = "/run/lock/server-operations.lock";
const operationsLockDescriptor = 9;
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
    const detail = options.capture && !options.redactOutput ? (result.stderr || result.stdout || "").trim() : "";
    throw new Error(`${command} ${args.join(" ")} falhou${detail ? `: ${detail}` : ""}`);
  }
  return options.capture ? result.stdout.trim() : "";
}

/**
 * Registra a produção saudável e seus predecessores na retenção de releases.
 * Roda depois que o deploy já está saudável, então nunca derruba o comando: toda falha
 * vira aviso visível no log com o comando para repetir o registro à mão.
 */
export function recordRetention(
  revision,
  {
    environment = process.env,
    report = console.warn,
    spawn = spawnSync,
    scriptExists = () => existsSync(retentionScript),
    readLink = readlinkSync,
    uid = () => process.getuid?.(),
  } = {},
) {
  const manual = `Repita sob o lock de operações: python3 -I -B ${retentionScript} --record-only ${revision}`;
  if (environment.PERFECTUTILITARES_RETENTION_RECORDED_BY_WRAPPER === "1") return "wrapper";
  if (!scriptExists()) {
    report(`Aviso: a retenção de releases não está instalada neste host; nada foi registrado. ${manual}`);
    return "absent";
  }
  let lock = "";
  try {
    lock = readLink(`/proc/self/fd/${operationsLockDescriptor}`);
  } catch {
    // Sem o descritor, a retenção recusaria o registro.
  }
  if (lock !== operationsLock || uid() !== 0) {
    report(
      `Aviso: o registro da retenção exige root com a trava de operações no descritor ${operationsLockDescriptor} ` +
        `(use perfectutilitares-recorded-deploy). ${manual}`,
    );
    return "unlocked";
  }
  const stdio = ["ignore", "inherit", "inherit", ...Array(operationsLockDescriptor - 3).fill("ignore"), operationsLockDescriptor];
  const result = spawn("/usr/bin/python3", ["-I", "-B", retentionScript, "--record-only", revision], { stdio, env: { PATH: "/usr/bin:/bin" } });
  if (result.error || result.status !== 0) {
    report(`Aviso: a retenção não registrou a revisão ${revision} (${result.error?.message ?? `saída ${result.status}`}). ${manual}`);
    return "failed";
  }
  return "recorded";
}

export function assertRunningRevision(service, revision, env, execute = run, imageId) {
  const ids = runningContainers(service, env, execute);
  if (!ids.length) {
    throw new Error(`Nenhum contêiner de ${service} está em execução após o deploy.`);
  }

  const states = execute(
    "docker",
    [
      "inspect",
      "--type",
      "container",
      "--format",
      '{{.State.Running}} {{index .Config.Labels "org.opencontainers.image.revision"}}' + (imageId ? " {{.Image}}" : ""),
      ...ids,
    ],
    { env, capture: true },
  ).split(/\r?\n/);
  const expected = `true ${revision}${imageId ? ` ${imageId}` : ""}`;
  if (states.length !== ids.length || states.some(state => state !== expected)) {
    throw new Error(`Nem todos os contêineres de ${service} estão ativos na revisão ${revision}.`);
  }
}

function assertCleanRevision(revision, execute) {
  const status = execute("git", ["status", "--porcelain"], { capture: true });
  if (status || execute("git", ["rev-parse", "HEAD"], { capture: true }) !== revision) {
    throw new Error("O build de produção exige o repositório limpo e a mesma revisão durante o release.");
  }
}

function releaseEnvironment(environment, revision, execute) {
  const buildDate = execute("git", ["show", "-s", "--format=%cI", revision], { capture: true });
  if (!Number.isFinite(Date.parse(buildDate))) throw new Error("Não foi possível determinar a data do commit.");
  return {
    ...environment,
    ...Object.fromEntries(Object.values(releaseImageVariables).map(variable => [variable, ""])),
    BUILDKIT_PROGRESS: environment.BUILDKIT_PROGRESS ?? "plain",
    BUILD_DATE: buildDate,
    SOURCE_REVISION: revision,
  };
}

function composeConfiguration(env, execute) {
  const json = execute("docker", ["compose", "config", "--no-env-resolution", "--format", "json"], { env, capture: true, redactOutput: true });
  try {
    return JSON.parse(json);
  } catch {
    throw new Error("Não foi possível validar a configuração do Docker Compose.");
  }
}

const empty = value => !value || Object.keys(value).length === 0;
const credentialName = /DATABASE|POSTGRES|RESEND|SMTP|SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY/;

function validateProcessorComposition(config) {
  const service = config.services?.[processorService];
  const worker = config.services?.["pdf-worker"];
  const socket = service?.volumes?.find(volume => volume.target === "/run/pdf-processor");
  const workerSocket = worker?.volumes?.find(volume => volume.target === "/run/pdf-processor");
  const socketVolume = config.volumes?.["pdf-processor-socket"];
  if (
    !service ||
    service.network_mode !== "none" ||
    service.read_only !== true ||
    service.privileged ||
    !service.cap_drop?.includes("ALL") ||
    !empty(service.cap_add) ||
    !service.security_opt?.includes("no-new-privileges:true") ||
    !empty(service.env_file) ||
    !empty(service.secrets) ||
    !empty(service.ports) ||
    !empty(service.volumes_from) ||
    !empty(service.configs) ||
    !empty(service.devices) ||
    Object.keys(service.environment ?? {}).some(name => credentialName.test(name)) ||
    service.image !== worker?.image ||
    socket?.type !== "volume" ||
    socket.source !== "pdf-processor-socket" ||
    !socket.volume?.nocopy ||
    socketVolume?.external ||
    socketVolume?.driver !== "local" ||
    socketVolume.driver_opts?.type !== "tmpfs" ||
    socketVolume.driver_opts?.device !== "tmpfs" ||
    workerSocket?.source !== socket.source ||
    workerSocket.read_only !== true ||
    service.environment?.PDF_PROCESSOR_SOCKET !== "/run/pdf-processor/process.sock" ||
    worker.environment?.PDF_PROCESSOR_SOCKET !== service.environment.PDF_PROCESSOR_SOCKET
  ) {
    throw new Error("Composição do processador de PDF insegura ou incompleta: ele não pode receber credenciais nem rede.");
  }
}

function validateOfficeComposition(config, env) {
  const service = config.services?.[officeService];
  const processor = config.services?.[processorService];
  const socket = service?.volumes?.[0];
  const processorSocket = processor?.volumes?.find(volume => volume.target === "/run/pdf-office");
  const socketVolume = config.volumes?.["pdf-office-socket"];
  if (
    !service ||
    service.network_mode !== "none" ||
    service.read_only !== true ||
    service.pull_policy !== "never" ||
    service.user !== "1001:1001" ||
    !service.cap_drop?.includes("ALL") ||
    !empty(service.cap_add) ||
    !service.security_opt?.includes("no-new-privileges:true") ||
    service.privileged ||
    !empty(service.env_file) ||
    !empty(service.environment) ||
    !empty(service.secrets) ||
    !empty(service.ports) ||
    !empty(service.volumes_from) ||
    !empty(service.configs) ||
    !empty(service.devices) ||
    service.volumes?.length !== 1 ||
    socket?.type !== "volume" ||
    socket.source !== "pdf-office-socket" ||
    socket.target !== "/run/pdf-office" ||
    socket.read_only ||
    !socket.volume?.nocopy ||
    socketVolume?.external ||
    socketVolume?.driver !== "local" ||
    socketVolume.driver_opts?.type !== "tmpfs" ||
    socketVolume.driver_opts?.device !== "tmpfs" ||
    processorSocket?.type !== "volume" ||
    processorSocket.source !== socket.source ||
    processorSocket.read_only !== true ||
    !processorSocket.volume?.nocopy ||
    processor.environment?.PDF_OFFICE_SOCKET !== "/run/pdf-office/convert.sock" ||
    (env.PDF_OFFICE_RUNTIME_IMAGE && service.image !== env.PDF_OFFICE_RUNTIME_IMAGE)
  ) {
    throw new Error("Composição Office insegura ou incompleta: o sandbox deve usar apenas o socket em volume temporário privado.");
  }
}

function builtName(service) {
  return service === processorService ? "pdf-worker" : service;
}

function builtImageIds(services, config, revision, env, execute) {
  return Object.fromEntries(
    services.map(service => {
      const image = config.services?.[service]?.image;
      if (!image) throw new Error(`A composição não identificou a imagem de ${service}.`);
      const state = execute("docker", ["image", "inspect", image, "--format", '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'], {
        env,
        capture: true,
      });
      const [id, builtRevision] = state.split(" ");
      if (!imageIdPattern.test(id) || builtRevision !== revision) {
        throw new Error(`A imagem de ${service} não corresponde à revisão ${revision}.`);
      }
      return [service, id];
    }),
  );
}

function pinReleaseImages(images, env, execute) {
  const pinned = { ...env };
  for (const [service, image] of Object.entries(images)) {
    const tag = `perfectutilitares-release/${service}:${image.slice("sha256:".length)}`;
    execute("docker", ["image", "tag", image, tag], { env });
    pinned[releaseImageVariables[service]] = tag;
  }
  const config = composeConfiguration(pinned, execute);
  for (const [service, image] of Object.entries(images)) {
    if (config.services?.[service]?.image !== pinned[releaseImageVariables[service]]) {
      throw new Error(`A composição não preservou a imagem fixada de ${service}.`);
    }
    assertImageIdentity(pinned[releaseImageVariables[service]], image, pinned, execute);
  }
  return pinned;
}

function assertMigratorImage(revision, image, env, execute) {
  const ids = execute("docker", ["compose", "ps", "--all", "--quiet", "migrate"], { env, capture: true }).split(/\r?\n/).filter(Boolean);
  if (ids.length !== 1) throw new Error("O release precisa de exatamente um contêiner de migração.");
  const state = execute(
    "docker",
    [
      "inspect",
      "--type",
      "container",
      "--format",
      '{{.State.Status}} {{.State.ExitCode}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Image}}',
      ids[0],
    ],
    { env, capture: true },
  );
  if (state !== `exited 0 ${revision} ${image}`) {
    throw new Error("O contêiner de migração não concluiu com a imagem aprovada.");
  }
}

function healthyOffice(env, execute) {
  const ids = runningContainers(officeService, env, execute);
  if (ids.length !== 1) throw new Error("O conversor Office precisa estar ativo; a primeira ativação exige o fluxo normal.");
  const [running, health, revision, image] = execute(
    "docker",
    [
      "inspect",
      "--type",
      "container",
      "--format",
      '{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}} {{index .Config.Labels "org.opencontainers.image.revision"}} {{.Image}}',
      ids[0],
    ],
    { env, capture: true },
  ).split(" ");
  if (running !== "true" || health !== "healthy" || !revisionPattern.test(revision) || !imageIdPattern.test(image)) {
    throw new Error("O conversor Office não está saudável ou não tem imagem e revisão verificáveis.");
  }
  return { id: ids[0], revision, image };
}

function assertImageIdentity(reference, expected, env, execute) {
  const actual = execute("docker", ["image", "inspect", reference, "--format", "{{.Id}}"], { env, capture: true });
  if (actual !== expected) throw new Error("Uma imagem de produção não tem o ID aprovado.");
}

function verifiedLocalDatabase(image, env, execute) {
  const ids = runningContainers("db", env, execute);
  if (ids.length !== 1) {
    throw new Error("A imagem local do PostgreSQL exige exatamente um banco existente em execução.");
  }
  const state = execute("docker", ["inspect", "--type", "container", "--format", "{{.State.Health.Status}} {{.Image}} {{.State.StartedAt}}", ids[0]], {
    env,
    capture: true,
  });
  const [health, runningImage, startedAt] = state.split(" ");
  if (health !== "healthy" || runningImage !== image || !startedAt || !Number.isFinite(Date.parse(startedAt))) {
    throw new Error("O PostgreSQL em execução não corresponde à imagem local saudável da composição.");
  }
  return ids[0] + " " + startedAt;
}

function assertPayrollCutoverWindow(config, revision, env, execute) {
  const flag = config.services?.app?.environment?.ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED;
  if (flag === "1") return;
  const migration = "web/prisma/migrations/20261208130000_escalas_payroll_shift_reference/migration.sql";
  const containsMigration = sha => execute("git", ["ls-tree", "--name-only", sha, "--", migration], { capture: true }) === migration;
  if (!containsMigration(revision)) return;
  const ids = execute("docker", ["compose", "ps", "--all", "--quiet", "app"], { env, capture: true }).split(/\r?\n/).filter(Boolean);
  if (ids.length === 0) return; // Fresh installation has no legacy registry to reconcile.
  const active = runningAppRevision(env, execute, ids);
  if (!containsMigration(active)) {
    throw new Error("A primeira troca do catálogo da folha exige ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED=1 antes de implantar.");
  }
}

export function releaseProduction(mode, { execute = run, environment = process.env, quality = assertReleaseQuality, record = recordRetention } = {}) {
  if (mode !== "build" && mode !== "deploy") throw new Error(usage);
  const revision = execute("git", ["rev-parse", "HEAD"], { capture: true });
  function verifySource() {
    assertCleanRevision(revision, execute);
    quality({ env: environment });
  }
  verifySource(); // No Docker command, including config, before complete quality proof.
  const imageId = environment.E2E_PDF_OFFICE_SANDBOX_IMAGE;
  if (!imageIdPattern.test(imageId)) throw new Error("A imagem Office aprovada deve ser identificada pelo seu ID imutável.");
  const image = `web-pdf-office-sandbox:${imageId.slice("sha256:".length)}`;
  const env = { ...releaseEnvironment(environment, revision, execute), PDF_OFFICE_RUNTIME_IMAGE: image };
  const config = composeConfiguration(env, execute);
  validateProcessorComposition(config);
  validateOfficeComposition(config, env);
  const dbImage = config.services?.db?.image ?? "";
  const localDatabase = imageIdPattern.test(dbImage);
  let databaseIdentity;
  if (mode === "deploy") {
    assertPayrollCutoverWindow(config, revision, env, execute);
    if (localDatabase) {
      if (config.services.migrate?.command != null || config.services.migrate?.entrypoint != null) {
        throw new Error("Use a composição de migração do release. O comando ou entrypoint do migrador foi substituído.");
      }
      databaseIdentity = verifiedLocalDatabase(dbImage, env, execute);
    } else if (!/@sha256:[0-9a-f]{64}$/.test(dbImage)) {
      throw new Error("A composição exige uma imagem PostgreSQL fixada por digest ou o ID local do banco em execução.");
    }
  }
  const office = execute("docker", ["image", "inspect", imageId, "--format", '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'], {
    env,
    capture: true,
  });
  if (office !== `${imageId} ${revision}`) throw new Error("A imagem Office aprovada não pertence à revisão do release.");
  verifySource();
  execute("docker", ["compose", "build", ...buildServices], { env });
  const images = builtImageIds(buildServices, config, revision, env, execute);
  execute("node", ["scripts/audit-container-images.mjs", ...new Set([imageId, ...Object.values(images)])], { env });

  if (mode === "deploy") {
    verifySource();
    const pinned = pinReleaseImages(images, env, execute);
    function assertSameDatabase() {
      if (verifiedLocalDatabase(dbImage, pinned, execute) !== databaseIdentity) {
        throw new Error("O contêiner PostgreSQL mudou durante a implantação.");
      }
    }
    if (localDatabase) {
      assertSameDatabase();
      execute("docker", ["compose", "up", "--no-deps", "--no-build", "--pull", "never", "--force-recreate", "--exit-code-from", "migrate", "migrate"], {
        env: pinned,
      });
      assertMigratorImage(revision, images.migrate, pinned, execute);
      assertSameDatabase();
      verifySource();
    } else {
      execute("docker", ["compose", "pull", "--policy", "missing", "db"], { env: pinned });
    }
    execute("docker", ["image", "tag", imageId, image], { env: pinned });
    assertImageIdentity(image, imageId, pinned, execute);
    execute("docker", ["compose", "up", "-d", "--no-build", "--pull", "never", "--no-deps", "--wait", "--wait-timeout", "60", officeService], { env: pinned });
    const checkOffice = () => {
      const office = healthyOffice(pinned, execute);
      if (office.revision !== revision || office.image !== imageId) {
        throw new Error("O conversor Office em execução não corresponde à imagem testada e aprovada.");
      }
    };
    checkOffice();
    verifySource();
    execute(
      "docker",
      [
        "compose",
        "up",
        "-d",
        ...(localDatabase ? ["--no-deps"] : []),
        "--no-build",
        "--pull",
        "never",
        "--wait",
        "--wait-timeout",
        "180",
        ...applicationServices,
      ],
      { env: pinned },
    );
    for (const service of applicationServices) assertRunningRevision(service, revision, pinned, execute, images[builtName(service)]);
    assertMigratorImage(revision, images.migrate, pinned, execute);
    if (localDatabase) assertSameDatabase();
    checkOffice();
    execute("docker", ["compose", "exec", "-T", processorService, "node", "/app/pdf-office-healthcheck.mjs"], { env: pinned });
    execute("docker", ["compose", "ps"], { env: pinned });
    record(revision, { environment });
  }

  // O cache do builder pode ser compartilhado por outros projetos do servidor.
  if (environment.ENABLE_BUILDKIT_GC === "1" && environment.SKIP_BUILDKIT_GC !== "1") {
    execute("docker", ["builder", "prune", "--force", "--filter", "until=168h"]);
    execute("docker", ["builder", "prune", "--force", "--max-used-space=15gb"]);
  }
}

export function withQualityLock(directory, action) {
  const marker = join(directory, "quality.lock");
  const fd = openSync(marker, constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
  try {
    const info = fstatSync(fd, { bigint: true });
    if (!info.isFile() || info.nlink !== 1n) throw new Error("A trava de validação deve ser um arquivo regular.");
    const lock = spawnSync("/usr/bin/flock", ["-n", "3"], { stdio: ["ignore", "ignore", "inherit", fd] });
    const current = lstatSync(marker, { bigint: true });
    if (lock.error) throw lock.error;
    if (lock.status !== 0 || current.dev !== info.dev || current.ino !== info.ino) {
      throw new Error("A validação ou a limpeza deste release está em andamento. Tente o build após a conclusão.");
    }
    return action();
  } finally {
    closeSync(fd);
  }
}

export function runStandaloneBuild({
  cwd = process.cwd(),
  platform = process.platform,
  releasesRoot = managedReleasesRoot,
  build = () => releaseProduction("build"),
  withLock = withQualityLock,
} = {}) {
  const [name, source, web, ...extra] = relative(releasesRoot, cwd).split(sep);
  if (platform !== "linux" || !/^[A-Za-z0-9_.-]+$/.test(name) || name === ".." || source !== "source" || web !== "web" || extra.length) {
    build();
    return;
  }
  const directory = join(releasesRoot, name);
  const marker = join(directory, "build.exit");
  function releaseDirectoryIdentity() {
    const info = lstatSync(directory, { bigint: true });
    if (!info.isDirectory() || realpathSync.native(cwd) !== cwd) {
      throw new Error("O diretório do build gerenciado deve ser canônico e não pode usar links simbólicos.");
    }
    return `${info.dev}:${info.ino}`;
  }
  const identity = releaseDirectoryIdentity();
  withLock(directory, () => {
    const previous = lstatSync(marker, { throwIfNoEntry: false });
    if (previous) {
      if (!previous.isFile()) throw new Error("O marcador build.exit existente deve ser um arquivo regular.");
      unlinkSync(marker);
    }

    build();

    if (releaseDirectoryIdentity() !== identity) throw new Error("O diretório do build gerenciado mudou durante a execução.");
    const temporary = `${marker}.${randomUUID()}.tmp`;
    writeFileSync(temporary, "0\n", { flag: "wx", mode: 0o644 });
    try {
      // Publish atomically without replacing a destination created during the build.
      linkSync(temporary, marker);
    } finally {
      unlinkSync(temporary);
    }
  });
}

function runningContainers(service, env, execute) {
  return execute("docker", ["compose", "ps", "--quiet", "--status", "running", service], { env, capture: true }).split(/\r?\n/).filter(Boolean);
}

function runningAppRevision(env, execute, ids = runningContainers("app", env, execute)) {
  if (!ids.length) throw new Error("A implantação emergencial exige o app de produção em execução.");
  const revisions = execute("docker", ["inspect", "--type", "container", "--format", '{{index .Config.Labels "org.opencontainers.image.revision"}}', ...ids], {
    env,
    capture: true,
  }).split(/\r?\n/);
  if (revisions.length !== ids.length || !revisionPattern.test(revisions[0]) || revisions.some(sha => sha !== revisions[0])) {
    throw new Error("A implantação emergencial exige uma revisão inequívoca do app em execução.");
  }
  return revisions[0];
}

function healthyDatabase(env, execute) {
  const ids = runningContainers("db", env, execute);
  if (
    ids.length !== 1 ||
    execute("docker", ["inspect", "--type", "container", "--format", "{{.State.Running}} {{if .State.Health}}{{.State.Health.Status}}{{end}}", ids[0]], {
      env,
      capture: true,
    }) !== "true healthy"
  ) {
    throw new Error("A implantação emergencial exige exatamente um banco de produção saudável.");
  }
  return ids[0];
}

export function releaseEmergency(revision, reason, { execute = run, environment = process.env, report = console.info, record = recordRetention } = {}) {
  if (typeof revision !== "string" || !revisionPattern.test(revision)) {
    throw new Error("Informe o SHA completo (40 caracteres) da revisão emergencial.");
  }
  if (typeof reason !== "string" || !reason.trim() || reason.length > 240 || /[\p{C}\p{Zl}\p{Zp}]/u.test(reason)) {
    throw new Error("Informe o motivo da emergência em uma linha de até 240 caracteres, sem dados sensíveis.");
  }
  assertCleanRevision(revision, execute);
  const env = releaseEnvironment(environment, revision, execute);
  const config = composeConfiguration(env, execute);
  validateProcessorComposition(config);
  validateOfficeComposition(config, env);
  const database = healthyDatabase(env, execute);
  const deployed = runningAppRevision(env, execute);
  try {
    execute("git", ["merge-base", "--is-ancestor", deployed, revision]);
  } catch (cause) {
    throw new Error("A revisão em execução deve existir no checkout e ser ancestral da revisão emergencial.", { cause });
  }
  const databaseChanges = execute(
    "git",
    ["diff", "--name-only", "--no-ext-diff", deployed, revision, "--", ":(top)web/prisma", ":(top)web/prisma7.config.ts"],
    { capture: true },
  );
  if (databaseChanges) throw new Error("A implantação emergencial não aceita mudanças em Prisma; use o fluxo normal de migração.");
  const office = healthyOffice(env, execute);
  try {
    execute("git", ["merge-base", "--is-ancestor", office.revision, revision]);
  } catch (cause) {
    throw new Error("A revisão do conversor Office precisa ser ancestral da candidata emergencial.", { cause });
  }
  const officeChanges = execute(
    "git",
    [
      "diff",
      "--name-only",
      "--no-ext-diff",
      office.revision,
      revision,
      "--",
      ":(top)web/ops/pdf-office-sandbox",
      ":(top)web/docker-compose.yml",
      ":(top)web/src/lib/pdf/office-sandbox-client.ts",
    ],
    { capture: true },
  );
  if (officeChanges) throw new Error("A implantação emergencial não pode alterar o conversor isolado ou sua composição; use o fluxo normal.");
  const verifyOffice = () => {
    const current = healthyOffice(env, execute);
    if (current.id !== office.id || current.revision !== office.revision || current.image !== office.image) {
      throw new Error("O conversor Office mudou durante a implantação emergencial.");
    }
  };
  assertCleanRevision(revision, execute);
  report(`Implantação emergencial: revisão=${revision}, anterior=${deployed}, motivo=${JSON.stringify(reason.trim())}. Sem suíte nem emissão de comprovante.`);
  execute("docker", ["compose", "build", ...builtApplicationServices], { env });
  const images = builtImageIds(builtApplicationServices, config, revision, env, execute);
  execute("node", ["scripts/audit-container-images.mjs", ...new Set(Object.values(images))], { env });
  const pinned = pinReleaseImages(images, env, execute);
  if (healthyDatabase(env, execute) !== database || runningAppRevision(env, execute) !== deployed) {
    throw new Error("O banco ou a revisão de origem mudou durante o build emergencial.");
  }
  verifyOffice();
  assertCleanRevision(revision, execute);
  execute("docker", ["compose", "up", "-d", "--no-build", "--pull", "never", "--no-deps", "--wait", "--wait-timeout", "180", ...applicationServices], {
    env: pinned,
  });
  for (const service of applicationServices) assertRunningRevision(service, revision, pinned, execute, images[builtName(service)]);
  if (healthyDatabase(pinned, execute) !== database) throw new Error("O contêiner do banco mudou durante a implantação emergencial.");
  verifyOffice();
  execute("docker", ["compose", "exec", "-T", processorService, "node", "/app/pdf-office-healthcheck.mjs"], { env: pinned });
  execute("docker", ["compose", "ps"], { env: pinned });
  record(revision, { environment });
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
      if (mode === "build") runStandaloneBuild();
      else releaseProduction(mode);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
