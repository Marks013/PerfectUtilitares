import { mkdir, readlink, symlink, unlink } from "node:fs/promises";
import path from "node:path";

// Pass only the E2E processor's inputs: no database, e-mail or recovery secret,
// matching the production service.
const processorEnvironment = ["NODE_ENV", "SOURCE_REVISION", "PDF_STORAGE_DIR", "PDF_COMPRESSION_FILE_CONCURRENCY", "PDF_COMPRESSION_RASTER_CONCURRENCY"];
const processorSocketDirectory = "/run/pdf-processor";
export const pdfProcessorContainerSocket = processorSocketDirectory + "/process.sock";
const credentialName = /DATABASE|POSTGRES|RESEND|SMTP|SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY/;

/** The environment of a processor started as a local process. */
export function withoutCredentials(environment) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !credentialName.test(name)));
}

// Pass only the E2E worker's inputs. Values stay in the child environment, not
// Docker arguments or diagnostic output; production credentials are not mounted.
const workerEnvironment = [
  "NODE_ENV",
  "DATABASE_URL",
  "SOURCE_REVISION",
  "APP_URL",
  "PDF_STORAGE_DIR",
  "PDF_WORKER_HEARTBEAT_PATH",
  "STORAGE_BLOCK_USED_PERCENT",
  "STORAGE_MIN_FREE_BYTES",
  "PDF_WORKER_CONCURRENCY",
  "PDF_WORKER_AUTHENTICATED_GROUP_CONCURRENCY",
  "NEXT_PUBLIC_SENTRY_DSN",
  "SENTRY_DSN",
  "SENTRY_AUTH_TOKEN",
  "PASSWORD_RECOVERY_SECRET_FILE",
  "RESEND_API_KEY",
  "RESEND_FROM_EMAIL",
  "RESEND_API_BASE_URL",
];
const officeSocketDirectory = "/run/pdf-office";
const officeSocketPath = officeSocketDirectory + "/convert.sock";

export function assertE2ePdfRuntimeProfile(pdfWorkerImage, officeSandboxImage, platform) {
  if (Boolean(pdfWorkerImage) !== Boolean(officeSandboxImage)) {
    throw new Error("Set E2E_PDF_WORKER_IMAGE and E2E_PDF_OFFICE_SANDBOX_IMAGE together; the container worker cannot use local LibreOffice.");
  }
  if (pdfWorkerImage && platform !== "linux") {
    throw new Error("The container PDF E2E worker requires Linux host networking and a Unix socket.");
  }
}

export function resolveE2ePdfRuntimeImage(image, expectedRevision, capture, kind = "worker") {
  // Resolve the ID and revision in one inspection so later tag changes cannot
  // replace the image that actually passed the preflight.
  const output = capture("docker", ["image", "inspect", "--format", '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image]);
  const [id, actualRevision] = output.split(/\s+/);
  assertPdfWorkerImageRevision(actualRevision, expectedRevision, kind);
  if (!/^sha256:[0-9a-f]{64}$/.test(id)) throw new Error("Invalid E2E PDF runtime image ID.");
  return id;
}

export function assertPdfWorkerImageRevision(actual, expected, kind = "worker") {
  if (!expected || actual !== expected) {
    throw new Error(`Build the E2E PDF ${kind} from the current SOURCE_REVISION before running browser tests.`);
  }
}

export function pdfWorkerPreflightArguments(image) {
  return [
    "run",
    "--rm",
    "--network",
    "none",
    "--read-only",
    "--pull",
    "never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "256m",
    "--cpus",
    "1",
    "--pids-limit",
    "64",
    "--entrypoint",
    "sh",
    image,
    "-ec",
    'test "$(id -u)" != 0; ' +
      'for tool in qpdf gs pdfinfo pdfimages pdftoppm pdftotext python3 ocrmypdf tesseract jbig2 pngquant unpaper; do command -v "$tool" >/dev/null; done; ' +
      'if command -v libreoffice >/dev/null || command -v soffice >/dev/null; then echo "Unexpected local Office converter" >&2; exit 1; fi; ' +
      'test "$(command -v python3)" = /opt/pdf-runtime/bin/python3; ' +
      'test "$(command -v ocrmypdf)" = /opt/pdf-runtime/bin/ocrmypdf; ' +
      'test "$PDF_OFFICE_PYTHON" = /opt/pdf-office/bin/python3; ' +
      'test "$PDF_OFFICE_SCRIPT" = /app/pdf-office/office-export.py; ' +
      'for script in "$PDF_OFFICE_SCRIPT" /app/pdf-office/office-export-word.py /app/pdf-office/office-export-excel.py /app/jpeg-xobject-resample.py /app/mono-xobject-resample.py; do ' +
      'test -r "$script" || { printf "PDF worker cannot read %s\\n" "$script" >&2; exit 1; }; done; ' +
      'languages="$(tesseract --list-langs)"; printf "%s\\n" "$languages" | grep -qx por; printf "%s\\n" "$languages" | grep -qx eng; ' +
      'python3 -B -c "import ocrmypdf, pikepdf; from PIL import Image"; ' +
      '"$PDF_OFFICE_PYTHON" -B -c "import docx, openpyxl, pdfplumber, pypdfium2"',
  ];
}

export function pdfWorkerContainerArguments({ image, name, storageDirectory, heartbeatDirectory, recoverySecretPath, processorVolume, uid, gid }) {
  if (!path.isAbsolute(storageDirectory) || !path.isAbsolute(heartbeatDirectory) || !path.isAbsolute(recoverySecretPath)) {
    throw new Error("The E2E PDF mounts must use absolute temporary paths.");
  }
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid < 0) {
    throw new Error("The E2E PDF worker requires a non-root Linux user.");
  }
  return [
    "create",
    "--name",
    name,
    "--label",
    "perfectutilitares.e2e=" + name,
    "--pull",
    "never",
    "--network",
    "host",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "1536m",
    "--cpus",
    "2",
    "--pids-limit",
    "256",
    "--user",
    uid + ":" + gid,
    "--workdir",
    "/app",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=512m,uid=" + uid + ",gid=" + gid + ",mode=1770",
    "--volume",
    storageDirectory + ":" + storageDirectory,
    "--volume",
    heartbeatDirectory + ":/app/data/pdf-jobs",
    "--volume",
    recoverySecretPath + ":/run/secrets/password_recovery_secret:ro",
    "--mount",
    processorMount(processorVolume, true),
    "--env",
    "PDF_PROCESSOR_SOCKET=" + pdfProcessorContainerSocket,
    ...workerEnvironment.flatMap(name => ["--env", name]),
    image,
    "node",
    "/app/dist/pdf-worker.mjs",
  ];
}

export function pdfProcessorContainerArguments({ image, name, storageDirectory, officeVolume, processorVolume, uid, gid }) {
  if (!path.isAbsolute(storageDirectory)) throw new Error("The E2E PDF mounts must use absolute temporary paths.");
  if (!Number.isInteger(uid) || uid <= 0 || !Number.isInteger(gid) || gid < 0) {
    throw new Error("The E2E PDF processor requires a non-root Linux user.");
  }
  return [
    "create",
    "--name",
    name,
    "--label",
    "perfectutilitares.e2e=" + name,
    "--pull",
    "never",
    "--network",
    "none",
    "--read-only",
    "--init",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "1536m",
    "--cpus",
    "2",
    "--pids-limit",
    "256",
    "--user",
    uid + ":" + gid,
    "--workdir",
    "/app",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=512m,uid=" + uid + ",gid=" + gid + ",mode=1770",
    "--volume",
    storageDirectory + ":" + storageDirectory,
    "--mount",
    processorMount(processorVolume, false),
    "--mount",
    officeMount(officeVolume, true),
    "--env",
    "PDF_PROCESSOR_SOCKET=" + pdfProcessorContainerSocket,
    "--env",
    "PDF_OFFICE_SOCKET=" + officeSocketPath,
    ...processorEnvironment.flatMap(name => ["--env", name]),
    image,
    "node",
    "/app/dist/pdf-processor.mjs",
  ];
}

function socketMount(volume, kind, directory, readOnly) {
  if (!new RegExp(`^perfectutilitares_e2e_[a-z0-9_]+-${kind}-socket$`).test(volume || "")) {
    throw new Error(`An owned E2E ${kind} socket volume is required.`);
  }
  return `type=volume,src=${volume},dst=${directory},volume-nocopy${readOnly ? ",readonly" : ""}`;
}

function officeMount(volume, readOnly) {
  return socketMount(volume, "office", officeSocketDirectory, readOnly);
}

function processorMount(volume, readOnly) {
  return socketMount(volume, "processor", processorSocketDirectory, readOnly);
}

export function officeSandboxContainerArguments({ image, run, volume }) {
  if (volume !== run + "-office-socket") throw new Error("An owned E2E Office socket volume is required.");
  return [
    "create",
    "--name",
    run + "-office",
    "--label",
    "perfectutilitares.e2e=" + run,
    "--network",
    "none",
    "--read-only",
    "--init",
    "--pull",
    "never",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges:true",
    "--pids-limit",
    "128",
    "--cpus",
    "1.5",
    "--memory",
    "2g",
    "--user",
    "1001:1001",
    "--mount",
    officeMount(volume, false),
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,nodev,size=768m,uid=1001,gid=1001,mode=0700",
    image,
  ];
}

function createSocketVolume(capture, run, kind, mount, owner) {
  const volume = `${run}-${kind}-socket`;
  mount(volume, false);
  const existing = capture("docker", ["volume", "ls", "--format", "{{.Name}}"]).split(/\r?\n/);
  if (existing.includes(volume)) throw new Error(`E2E ${kind} socket volume already exists.`);
  const created = capture("docker", [
    "volume",
    "create",
    "--label",
    "perfectutilitares.e2e=" + run,
    "--driver",
    "local",
    "--opt",
    "type=tmpfs",
    "--opt",
    "device=tmpfs",
    "--opt",
    `o=size=1m,${owner},noexec,nosuid,nodev`,
    volume,
  ]);
  if (created !== volume) throw new Error(`Could not identify the E2E ${kind} socket volume.`);
  return volume;
}

export function createOfficeSandboxVolume(capture, run) {
  return createSocketVolume(capture, run, "office", officeMount, "uid=1001,gid=1001,mode=0755");
}

export function createPdfProcessorVolume(capture, run, uid, gid) {
  return createSocketVolume(capture, run, "processor", processorMount, `uid=${uid},gid=${gid},mode=0750`);
}

function removeSocketVolume(capture, run, volume, kind, mount) {
  mount(volume, false);
  const owner = capture("docker", ["volume", "inspect", "--format", '{{index .Labels "perfectutilitares.e2e"}}', volume]);
  if (volume !== `${run}-${kind}-socket` || owner !== run) {
    throw new Error(`E2E ${kind} socket ownership changed; refusing cleanup.`);
  }
  capture("docker", ["volume", "rm", volume]);
}

export function removeOfficeSandboxVolume(capture, run, volume) {
  removeSocketVolume(capture, run, volume, "office", officeMount);
}

export function removePdfProcessorVolume(capture, run, volume) {
  removeSocketVolume(capture, run, volume, "processor", processorMount);
}

export async function linkPdfWorkerHeartbeat(hostPath, workerDirectory) {
  const directory = path.join(workerDirectory, "data", "pdf-jobs");
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, path.basename(hostPath));
  // Do not replace an existing path. The app reads this one task-owned link;
  // the container atomically renames the heartbeat inside the temporary mount.
  await symlink(target, hostPath);
  return { directory, target };
}

export async function unlinkPdfWorkerHeartbeat(hostPath, expectedTarget) {
  let actual;
  try {
    actual = await readlink(hostPath);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  if (actual !== expectedTarget) throw new Error("The E2E PDF heartbeat link changed; refusing cleanup.");
  await unlink(hostPath);
}
