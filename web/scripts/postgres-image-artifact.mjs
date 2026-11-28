import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { releasePostgresImage as tag, releasePostgresVersion as version } from "./release-test-postgres.mjs";

const checkout = fileURLToPath(new URL("../..", import.meta.url));
const source = "https://github.com/Marks013/PerfectUtilitares";
const fullSha = /^[0-9a-f]{40}$/;
const sha256 = /^[0-9a-f]{64}$/;
const imageSha = /^sha256:[0-9a-f]{64}$/;

function run(command, args) {
  const result = spawnSync(command, args, {
    cwd: checkout,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(command + " " + args[0] + " failed");
  return result.stdout?.trim() ?? "";
}

function requireImage(revision) {
  const [image] = JSON.parse(run("docker", ["image", "inspect", tag]));
  const labels = image.Config?.Labels;
  if (!imageSha.test(image.Id) || image.Architecture !== "arm64" || image.Os !== "linux" ||
      labels?.["org.opencontainers.image.revision"] !== revision ||
      labels["org.opencontainers.image.source"] !== source ||
      labels["org.opencontainers.image.version"] !== version) {
    throw Error("PostgreSQL image does not match the exact source revision and runtime platform");
  }
  return image.Id;
}

async function checksum(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size === 0) throw Error("Invalid PostgreSQL image archive");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(file)) hash.update(bytes);
  return hash.digest("hex");
}

async function main() {
  const [mode, directory, ...extra] = process.argv.slice(2);
  if (!["build", "export", "load"].includes(mode) || !directory || extra.length) {
    throw Error("Usage: postgres-image-artifact.mjs build|export|load <artifact-directory>");
  }
  const revision = run("git", ["rev-parse", "HEAD"]);
  if (!fullSha.test(revision)) throw Error("Cannot identify the source checkout");
  if (run("git", ["status", "--porcelain"])) throw Error("PostgreSQL image requires a clean source checkout");
  const folder = resolve(directory);
  const archive = join(folder, "postgres-image.tar");
  const manifest = join(folder, "postgres-image.json");

  if (mode === "load") {
    const stat = lstatSync(manifest);
    if (!stat.isFile() || stat.size > 16 * 1024) throw Error("Invalid PostgreSQL image manifest");
    const record = JSON.parse(readFileSync(manifest, "utf8"));
    if (record.version !== 1 || record.revision !== revision || record.tag !== tag ||
        !imageSha.test(record.imageId) || !sha256.test(record.sha256) ||
        await checksum(archive) !== record.sha256) {
      throw Error("PostgreSQL image manifest does not match the archive or source");
    }
    run("docker", ["load", "--input", archive]);
    if (requireImage(revision) !== record.imageId) throw Error("Docker loaded a different PostgreSQL image ID");
    console.log(record.imageId);
    return;
  }

  mkdirSync(folder, { recursive: true });
  if (existsSync(manifest) || existsSync(archive)) throw Error("Artifact files already exist");
  if (mode === "build") {
    const date = run("git", ["show", "-s", "--format=%cI", revision]);
    if (Number.isNaN(Date.parse(date))) throw Error("Cannot identify the source build date");
    const result = spawnSync("docker", [
      "build", "--platform", "linux/arm64", "--tag", tag,
      "--build-arg", "SOURCE_REVISION=" + revision, "--build-arg", "BUILD_DATE=" + date,
      "web/ops/postgres",
    ], { cwd: checkout, stdio: ["ignore", process.stderr, process.stderr] });
    if (result.error) throw result.error;
    if (result.status !== 0) throw Error("PostgreSQL image build failed");
  }
  const imageId = requireImage(revision);
  run("docker", ["save", "--output", archive, tag]);
  // The archive must carry the immutable image *and* the local Compose tag.
  // Saving the verified tag includes its tag mapping. Fail on any concurrent retag.
  if (requireImage(revision) !== imageId) throw Error("PostgreSQL image changed during export");
  const record = { version: 1, revision, tag, imageId, sha256: await checksum(archive) };
  writeFileSync(manifest, JSON.stringify(record) + "\n", { flag: "wx" });
  console.log(imageId);
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
