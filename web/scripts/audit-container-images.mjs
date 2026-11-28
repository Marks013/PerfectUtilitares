import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertReleasePostgresImage, releasePostgresImage, releasePostgresVersion } from "./release-test-postgres.mjs";

const scanner =
  "aquasec/trivy:0.74.0@sha256:62b1e65e8869bc4b4c6aa4fa2b21595256c7c2f6018a9d9ad61caf87187c1969";
const defaultImages = ["web-app", "web-pdf-worker", "web-migrate", "web-escalas-solver", releasePostgresImage];

// A component-only release may retain other images at an explicit Git revision.
// Omitted revisions still require HEAD; never infer trust from an image's label.
export function parseImageTargets(args, revision) {
  return (args.length ? args : defaultImages).map((arg) => {
    if (arg === releasePostgresImage) return { image: arg, revision };
    const parts = arg.split("=");
    const [image, explicitRevision] = parts;
    if (parts.length > 2 || !image || image === releasePostgresImage || image.startsWith("-") || /\s/.test(image) ||
      (parts.length === 2 && !/^[a-f0-9]{40}$/.test(explicitRevision))) {
      throw new Error("Use imagem ou imagem=<hash Git completo de 40 caracteres>.");
    }
    return { image, revision: explicitRevision ?? revision };
  });
}

export function trivyArchiveArgs(archive, cacheDir) {
  return [
    "run", "--rm", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
    ...(process.getuid && process.getgid ? ["--user", `${process.getuid()}:${process.getgid()}`] : []),
    "--volume", archive + ":/image.tar:ro",
    "--volume", cacheDir + ":/trivy-cache",
    scanner,
    "image", "--cache-dir", "/trivy-cache", "--input", "/image.tar", "--scanners", "vuln",
    "--severity", "HIGH,CRITICAL", "--exit-code", "1",
  ];
}

function scanImage(image, cacheDir) {
  const directory = mkdtempSync(join(tmpdir(), "perfect-image-audit-"));
  try {
    const archive = join(directory, "image.tar");
    const save = spawnSync("docker", ["image", "save", "--output", archive, image], { stdio: "inherit" });
    if (save.error) throw save.error;
    if (save.status !== 0) return false;
    const scan = spawnSync("docker", trivyArchiveArgs(archive, cacheDir), { stdio: "inherit" });
    if (scan.error) throw scan.error;
    return scan.status === 0;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

export function validImageMetadata(labels, version, revision) {
  const required = ["title", "description", "source", "version", "revision", "created"];
  if (!labels || required.some((key) => {
    const value = labels["org.opencontainers.image." + key];
    return typeof value !== "string" || value.trim() === "";
  })) return false;
  return labels["org.opencontainers.image.source"] === "https://github.com/Marks013/PerfectUtilitares" &&
    labels["org.opencontainers.image.version"] === version &&
    labels["org.opencontainers.image.revision"] === revision &&
    Number.isFinite(Date.parse(labels["org.opencontainers.image.created"]));
}

function main() {

  const packageVersion = JSON.parse(readFileSync("package.json", "utf8")).version;
  const revisionResult = spawnSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
  });
  if (revisionResult.error) throw revisionResult.error;
  if (revisionResult.status !== 0) {
    throw new Error(revisionResult.stderr.trim() || "Git revision unavailable.");
  }
  const expectedRevision = revisionResult.stdout.trim();
  const targets = parseImageTargets(process.argv.slice(2), expectedRevision);
  for (const target of targets) {
    const commit = spawnSync("git", ["cat-file", "-e", target.revision + "^{commit}"], { encoding: "utf8" });
    if (commit.error) throw commit.error;
    if (commit.status !== 0) {
      throw new Error("A revisão esperada da imagem não existe no repositório.");
    }
  }

  const cacheDir = resolve(
    process.env.TRIVY_CACHE_DIR ?? "../storage/trivy-cache",
  );
  mkdirSync(cacheDir, { recursive: true });

  let failed = false;
  for (const { image, revision } of targets) {
    const inspect = spawnSync(
      "docker",
      ["image", "inspect", image, "--format", '{"id":{{json .Id}},"labels":{{json .Config.Labels}}}'],
      { encoding: "utf8" },
    );
    if (inspect.error) throw inspect.error;
    if (inspect.status !== 0) {
      console.error(`Imagem indisponivel para auditoria OCI: ${image}`);
      failed = true;
      continue;
    }
    const { id, labels } = JSON.parse(inspect.stdout.trim() || "{}");
    if (typeof id !== "string" || !/^sha256:[a-f0-9]{64}$/.test(id)) {
      throw new Error(`Identidade da imagem indisponível: ${image}`);
    }
    if (image === releasePostgresImage) {
      try {
        assertReleasePostgresImage(process.env, () => id);
      } catch (error) {
        console.error(error.message);
        failed = true;
      }
    }
    const version = image === releasePostgresImage ? releasePostgresVersion : packageVersion;
    if (!validImageMetadata(labels, version, revision)) {
      console.error(`Rastreabilidade OCI invalida em ${image}.`);
      failed = true;
    } else {
      console.log(
        `OCI: ${image} -> ${revision.slice(0, 12)} @ ${labels["org.opencontainers.image.created"]}`,
      );
    }

    console.log(`\nAuditoria de vulnerabilidades: ${image}`);
    if (!scanImage(id, cacheDir)) failed = true;
  }

  process.exit(failed ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Falha na auditoria de imagens.");
    process.exitCode = 1;
  }
}
