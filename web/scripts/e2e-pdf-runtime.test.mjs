import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  assertE2ePdfRuntimeProfile,
  assertPdfWorkerImageRevision,
  createOfficeSandboxVolume,
  createPdfProcessorVolume,
  linkPdfWorkerHeartbeat,
  officeSandboxContainerArguments,
  pdfProcessorContainerArguments,
  pdfWorkerContainerArguments,
  pdfWorkerPreflightArguments,
  removeOfficeSandboxVolume,
  resolveE2ePdfRuntimeImage,
  unlinkPdfWorkerHeartbeat,
  withoutCredentials,
} from "./e2e-pdf-runtime.mjs";

const run = "perfectutilitares_e2e_general_unique";
const officeVolume = run + "-office-socket";
const processorVolume = run + "-processor-socket";

test("the E2E PDF worker mounts temporary storage, heartbeat and a read-only processor socket", () => {
  const args = pdfWorkerContainerArguments({
    image: "e2e-pdf-worker",
    name: "e2e-unique",
    storageDirectory: "/tmp/task/storage",
    recoverySecretPath: "/tmp/task/recovery.secret",
    heartbeatDirectory: "/tmp/task/worker/data/pdf-jobs",
    processorVolume,
    uid: 1001,
    gid: 1001,
  });
  const values = flag => args.flatMap((item, index) => (item === flag ? [args[index + 1]] : []));
  assert.deepEqual(values("--volume"), [
    "/tmp/task/storage:/tmp/task/storage",
    "/tmp/task/worker/data/pdf-jobs:/app/data/pdf-jobs",
    "/tmp/task/recovery.secret:/run/secrets/password_recovery_secret:ro",
  ]);
  assert.deepEqual(values("--network"), ["host"]);
  assert.deepEqual(values("--user"), ["1001:1001"]);
  assert.deepEqual(values("--memory"), ["1536m"]);
  assert.deepEqual(values("--pids-limit"), ["256"]);
  assert.ok(args.includes("--read-only"));
  assert.ok(values("--env").includes("DATABASE_URL"));
  assert.ok(values("--env").includes("PASSWORD_RECOVERY_SECRET_FILE"));
  assert.ok(values("--env").includes("RESEND_API_BASE_URL"));
  assert.deepEqual(
    values("--env").filter(name => name.startsWith("STORAGE_")),
    ["STORAGE_BLOCK_USED_PERCENT", "STORAGE_MIN_FREE_BYTES"],
  );
  assert.ok(!values("--env").includes("AUTH_SECRET"));
  assert.deepEqual(
    values("--env").filter(value => value.includes("=")),
    ["PDF_PROCESSOR_SOCKET=/run/pdf-processor/process.sock"],
  );
  assert.deepEqual(values("--mount"), [`type=volume,src=${processorVolume},dst=/run/pdf-processor,volume-nocopy,readonly`]);
  assert.deepEqual(args.slice(-3), ["e2e-pdf-worker", "node", "/app/dist/pdf-worker.mjs"]);
  assert.throws(
    () =>
      pdfWorkerContainerArguments({
        image: "e2e",
        name: "test",
        storageDirectory: "relative",
        heartbeatDirectory: "/tmp/task",
        uid: 1001,
        gid: 1001,
        recoverySecretPath: "/tmp/task/recovery.secret",
      }),
    /absolute/,
  );
  assert.throws(
    () =>
      pdfWorkerContainerArguments({
        image: "e2e",
        name: "test",
        storageDirectory: "/tmp/storage",
        heartbeatDirectory: "/tmp/task",
        uid: 0,
        gid: 0,
        recoverySecretPath: "/tmp/task/recovery.secret",
      }),
    /non-root/,
  );
});

test("the E2E PDF processor has no network and receives no credential", () => {
  const args = pdfProcessorContainerArguments({
    image: "e2e-pdf-worker",
    name: "e2e-unique",
    storageDirectory: "/tmp/task/storage",
    officeVolume,
    processorVolume,
    uid: 1001,
    gid: 1001,
  });
  const values = flag => args.flatMap((item, index) => (item === flag ? [args[index + 1]] : []));
  assert.deepEqual(values("--network"), ["none"]);
  assert.deepEqual(values("--volume"), ["/tmp/task/storage:/tmp/task/storage"]);
  assert.deepEqual(values("--mount"), [
    `type=volume,src=${processorVolume},dst=/run/pdf-processor,volume-nocopy`,
    `type=volume,src=${officeVolume},dst=/run/pdf-office,volume-nocopy,readonly`,
  ]);
  assert.ok(args.includes("--read-only"));
  assert.ok(!values("--env").some(name => /DATABASE|RESEND|SECRET|TOKEN|KEY/.test(name)));
  assert.deepEqual(args.slice(-3), ["e2e-pdf-worker", "node", "/app/dist/pdf-processor.mjs"]);
  assert.deepEqual(
    withoutCredentials({
      DATABASE_URL: "x",
      RESEND_API_KEY: "x",
      AUTH_SECRET: "x",
      PASSWORD_RECOVERY_SECRET_FILE: "x",
      PDF_STORAGE_DIR: "/tmp",
      PATH: "/usr/bin",
    }),
    { PDF_STORAGE_DIR: "/tmp", PATH: "/usr/bin" },
  );
  assert.throws(() => createPdfProcessorVolume(() => "", "other-run", 1001, 1001), /owned E2E/);
});

test("preflight requires both exact images, checks non-root tools, and refuses local LibreOffice", () => {
  const revision = "a".repeat(40);
  const id = "sha256:" + "f".repeat(64);
  assert.doesNotThrow(() => assertE2ePdfRuntimeProfile(undefined, undefined, "win32"));
  assert.doesNotThrow(() => assertE2ePdfRuntimeProfile("worker", "office", "linux"));
  assert.throws(() => assertE2ePdfRuntimeProfile("worker", undefined, "linux"), /together/);
  assert.throws(() => assertE2ePdfRuntimeProfile(undefined, "office", "linux"), /together/);
  assert.throws(() => assertE2ePdfRuntimeProfile("worker", "office", "win32"), /Linux/);
  assert.doesNotThrow(() => assertPdfWorkerImageRevision(revision, revision));
  assert.throws(() => assertPdfWorkerImageRevision("b".repeat(40), revision), /SOURCE_REVISION/);
  assert.equal(
    resolveE2ePdfRuntimeImage(
      "office",
      revision,
      (command, args) => {
        assert.equal(command, "docker");
        assert.deepEqual(args.slice(0, 3), ["image", "inspect", "--format"]);
        assert.equal(args.at(-1), "office");
        return `${id} ${revision}`;
      },
      "Office sandbox",
    ),
    id,
  );
  assert.throws(() => resolveE2ePdfRuntimeImage("office", revision, () => `${id} stale`, "Office sandbox"), /Office sandbox.*SOURCE_REVISION/);
  assert.throws(() => resolveE2ePdfRuntimeImage("office", revision, () => `mutable-tag ${revision}`), /image ID/);
  const preflight = pdfWorkerPreflightArguments("e2e-pdf-worker");
  assert.deepEqual(preflight.slice(0, 5), ["run", "--rm", "--network", "none", "--read-only"]);
  for (const tool of [
    "id -u",
    "qpdf",
    "gs",
    "pdfimages",
    "pdftoppm",
    "pdftotext",
    "pikepdf",
    "PIL",
    "jpeg-xobject-resample.py",
    "mono-xobject-resample.py",
    "Unexpected local Office converter",
    "tesseract --list-langs",
    "grep -qx por",
    "grep -qx eng",
    "/opt/pdf-runtime/bin/ocrmypdf",
    "/opt/pdf-office/bin/python3",
    "office-export-word.py",
    "office-export-excel.py",
    "PDF worker cannot read %s",
    "docx, openpyxl, pdfplumber, pypdfium2",
  ]) {
    assert.ok(preflight.at(-1).includes(tool), tool);
  }
});

test("the Office sandbox is networkless and mounts only the socket volume and private tmpfs", () => {
  const args = officeSandboxContainerArguments({ image: "sha256:owned-image", run, volume: officeVolume });
  const values = flag => args.flatMap((item, index) => (item === flag ? [args[index + 1]] : []));
  assert.deepEqual(values("--network"), ["none"]);
  assert.deepEqual(values("--user"), ["1001:1001"]);
  assert.deepEqual(values("--cap-drop"), ["ALL"]);
  assert.deepEqual(values("--security-opt"), ["no-new-privileges:true"]);
  assert.deepEqual(values("--pull"), ["never"]);
  assert.ok(args.includes("--read-only"));
  assert.deepEqual(values("--publish"), []);
  assert.deepEqual(values("--volume"), []);
  assert.deepEqual(values("--env"), []);
  assert.deepEqual(values("--mount"), [`type=volume,src=${officeVolume},dst=/run/pdf-office,volume-nocopy`]);
  assert.deepEqual(values("--tmpfs"), ["/tmp:rw,noexec,nosuid,nodev,size=768m,uid=1001,gid=1001,mode=0700"]);
  assert.throws(() => officeSandboxContainerArguments({ image: "image", run, volume: "web-db" }), /owned E2E/);
});

test("Office socket ownership is mandatory on creation and cleanup", () => {
  const unexpected = () => {
    throw new Error("unexpected Docker mutation");
  };
  assert.throws(() => createOfficeSandboxVolume((_command, args) => (args[1] === "ls" ? officeVolume : unexpected()), run), /already exists/);
  assert.throws(
    () => removeOfficeSandboxVolume((_command, args) => (args[1] === "inspect" ? "other-owner" : unexpected()), run, officeVolume),
    /refusing cleanup/,
  );
  const calls = [];
  assert.equal(
    createOfficeSandboxVolume((_command, args) => {
      calls.push(args);
      return args[1] === "ls" ? "unrelated-volume" : officeVolume;
    }, run),
    officeVolume,
  );
  assert.deepEqual(calls[1].slice(0, 4), ["volume", "create", "--label", `perfectutilitares.e2e=${run}`]);
  assert.ok(calls[1].includes("type=tmpfs"));
  assert.equal(calls[1].at(-1), officeVolume);
  removeOfficeSandboxVolume(
    (_command, args) => {
      calls.push(args);
      return args[1] === "inspect" ? run : officeVolume;
    },
    run,
    officeVolume,
  );
  assert.deepEqual(calls.at(-1), ["volume", "rm", officeVolume]);
});

test("the host reads atomic worker heartbeats through a unique link and cleanup preserves other paths", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "e2e-pdf-heartbeat-test-"));
  const hostDirectory = path.join(directory, "host", "data", "pdf-jobs");
  const workerDirectory = path.join(directory, "worker");
  await mkdir(hostDirectory, { recursive: true });
  const hostPath = path.join(hostDirectory, "heartbeat-owned");
  try {
    const link = await linkPdfWorkerHeartbeat(hostPath, workerDirectory);
    await assert.rejects(linkPdfWorkerHeartbeat(hostPath, workerDirectory), { code: "EEXIST" });
    await writeFile(link.target + ".tmp", JSON.stringify({ revision: "current", updatedAt: "now" }));
    await rename(link.target + ".tmp", link.target);
    assert.deepEqual(JSON.parse(await readFile(hostPath, "utf8")), { revision: "current", updatedAt: "now" });
    await assert.rejects(unlinkPdfWorkerHeartbeat(hostPath, "different-target"), /refusing cleanup/);
    assert.ok(await readFile(hostPath, "utf8"));
    await unlinkPdfWorkerHeartbeat(hostPath, link.target);
    await assert.rejects(readFile(hostPath), { code: "ENOENT" });
    await writeFile(hostPath, "preserve");
    await assert.rejects(linkPdfWorkerHeartbeat(hostPath, workerDirectory), { code: "EEXIST" });
    assert.equal(await readFile(hostPath, "utf8"), "preserve");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
