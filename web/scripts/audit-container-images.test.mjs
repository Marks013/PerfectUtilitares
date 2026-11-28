import assert from "node:assert/strict";
import test from "node:test";
import { parseImageTargets, trivyArchiveArgs, validImageMetadata } from "./audit-container-images.mjs";
import { releasePostgresImage, releasePostgresVersion } from "./release-test-postgres.mjs";

const current = "a".repeat(40);
const previous = "b".repeat(40);
const labels = {
  "org.opencontainers.image.title": "Solver",
  "org.opencontainers.image.description": "Private optimizer",
  "org.opencontainers.image.source": "https://github.com/Marks013/PerfectUtilitares",
  "org.opencontainers.image.version": "0.1.0",
  "org.opencontainers.image.revision": current,
  "org.opencontainers.image.created": "2026-11-05T18:00:00Z",
};

test("audits all five images at the exact Git revision by default", () => {
  assert.deepEqual(parseImageTargets([], current), [
    { image: "web-app", revision: current },
    { image: "web-pdf-worker", revision: current },
    { image: "web-migrate", revision: current },
    { image: "web-escalas-solver", revision: current },
    { image: releasePostgresImage, revision: current },
  ]);
});

test("scans a read-only image archive without exposing the container daemon", () => {
  const args = trivyArchiveArgs("/tmp/audit/image.tar", "/tmp/audit-cache");
  assert.ok(args.includes("/tmp/audit/image.tar:/image.tar:ro"));
  assert.ok(args.includes("/tmp/audit-cache:/trivy-cache"));
  assert.equal(args[args.indexOf("--cache-dir") + 1], "/trivy-cache");
  if (process.getuid && process.getgid) {
    assert.equal(args[args.indexOf("--user") + 1], `${process.getuid()}:${process.getgid()}`);
  }
  assert.equal(args[args.indexOf("--input") + 1], "/image.tar");
  assert.equal(args[args.indexOf("--exit-code") + 1], "1");
  assert.ok(args.every(arg => !arg.includes("docker.sock")));
  assert.throws(() => parseImageTargets([releasePostgresImage + "=" + current], current));
});

test("component releases require explicit full revisions, never auto-trust labels", () => {
  assert.deepEqual(parseImageTargets(["web-app=" + previous, "web-escalas-solver"], current), [
    { image: "web-app", revision: previous },
    { image: "web-escalas-solver", revision: current },
  ]);
  for (const arg of ["web-app=", "web-app=HEAD", "web-app=273ac0f", "=bad", "--help", "web app", "app=" + current + "=extra"]) {
    assert.throws(() => parseImageTargets([arg], current));
  }
});

test("validates source, version, date and exact revision on every image", () => {
  assert.equal(validImageMetadata(labels, "0.1.0", current), true);
  assert.equal(validImageMetadata(labels, "0.1.0", previous), false);
  assert.equal(validImageMetadata({ ...labels, "org.opencontainers.image.revision": previous }, "0.1.0", previous), true);
  for (const key of Object.keys(labels)) {
    assert.equal(validImageMetadata({ ...labels, [key]: "" }, "0.1.0", current), false);
  }
  assert.equal(validImageMetadata({ ...labels, "org.opencontainers.image.source": "https://untrusted.example" }, "0.1.0", current), false);
  assert.equal(validImageMetadata({ ...labels, "org.opencontainers.image.created": "invalid" }, "0.1.0", current), false);
  assert.equal(validImageMetadata(labels, "0.2.0", current), false);
  const postgresLabels = { ...labels, "org.opencontainers.image.version": releasePostgresVersion };
  assert.equal(validImageMetadata(postgresLabels, releasePostgresVersion, current), true);
  assert.equal(validImageMetadata(postgresLabels, releasePostgresVersion, previous), false);
  assert.equal(validImageMetadata(postgresLabels, "0.1.0", current), false);
  assert.equal(validImageMetadata(null, "0.1.0", current), false);
});
