import { mkdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const scanner =
  "ghcr.io/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36";
const defaultImages = ["web-app", "web-pdf-worker", "web-pdf-office-sandbox", "web-migrate", "web-escalas-solver"];
// The families in use or under qualification for this project's pinned Trivy.
const supportedFamilies = new Set(["alpine", "debian", "ubuntu", "wolfi", "chainguard"]);
const officeTitle = "PerfectUtilitares PDF Office Sandbox";
const severities = ["CRITICAL", "HIGH", "MEDIUM", "LOW", "UNKNOWN"];

// A component-only release may retain other images at an explicit Git revision.
// Omitted revisions still require HEAD; never infer trust from an image's label.
export function parseImageTargets(args, revision) {
  return (args.length ? args : defaultImages).map((arg) => {
    const parts = arg.split("=");
    const [image, explicitRevision] = parts;
    if (parts.length > 2 || !image || image.startsWith("-") || /\s/.test(image) ||
      (parts.length === 2 && !/^[a-f0-9]{40}$/.test(explicitRevision))) {
      throw new Error("Use imagem ou imagem=<hash Git completo de 40 caracteres>.");
    }
    return { image, revision: explicitRevision ?? revision };
  });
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

export function summarizeImageScan(report, requireOffice = false) {
  const os = report?.Metadata?.OS;
  if (!supportedFamilies.has(os?.Family) || typeof os.Name !== "string" || !os.Name.trim() || os.EOSL || !Array.isArray(report?.Results)) {
    throw new Error("Trivy não comprovou cobertura de um sistema operacional suportado e em manutenção.");
  }
  const inventory = report.Results.find(result => result.Class === "os-pkgs" && result.Type === os.Family)?.Packages;
  if (!Array.isArray(inventory) || inventory.length === 0) {
    throw new Error("Trivy não inventariou os pacotes do sistema operacional.");
  }
  if (requireOffice && !inventory.some(pkg => /^(libreoffice-core|libreoffice-26\.8)$/.test(pkg.Name ?? ""))) {
    throw new Error("Trivy não inventariou o pacote do conversor LibreOffice.");
  }
  const findings = report.Results.flatMap(result => result.Vulnerabilities ?? []);
  return { family: os.Family, packages: inventory.length, findings };
}

export function imageScanArgs(cacheDir, id) {
  return [
    "run", "--rm",
    "--volume", "/var/run/docker.sock:/var/run/docker.sock:ro",
    "--volume", `${cacheDir}:/root/.cache/trivy`,
    scanner, "image",
    "--image-src", "docker",
    "--scanners", "vuln",
    // Return detections at every severity. The release policy is applied to the JSON.
    "--exit-code", "0",
    "--exit-on-eol", "1",
    "--list-all-pkgs",
    "--format", "json",
    "--no-progress",
    id,
  ];
}

export function classifyFindings(findings) {
  const groups = new Map(severities.map(severity => [severity, []]));
  for (const finding of findings) {
    const group = groups.get(finding?.Severity);
    if (!group) throw new Error("Trivy retornou uma severidade desconhecida no formato do relatório.");
    group.push(finding);
  }
  const blocking = groups.get("CRITICAL").length + groups.get("HIGH").length;
  return { groups, blocking };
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
      ["image", "inspect", image, "--format", "{{.Id}}\n{{json .Config.Labels}}"],
      { encoding: "utf8" },
    );
    if (inspect.error) throw inspect.error;
    if (inspect.status !== 0) {
      console.error(`Imagem indisponivel para auditoria OCI: ${image}`);
      failed = true;
      continue;
    }
    const [id, labelsJson] = inspect.stdout.trim().split(/\r?\n/);
    const labels = JSON.parse(labelsJson || "{}");
    if (!/^sha256:[a-f0-9]{64}$/.test(id) || !validImageMetadata(labels, packageVersion, revision)) {
      console.error(`Rastreabilidade OCI invalida em ${image}.`);
      failed = true;
      continue;
    }
    console.log(`OCI: ${image} -> ${revision.slice(0, 12)} @ ${labels["org.opencontainers.image.created"]}`);

    console.log(`\nAuditoria de vulnerabilidades: ${image} (${id})`);
    const result = spawnSync(
      "docker",
      imageScanArgs(cacheDir, id),
      { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    if (result.error) throw result.error;
    if (result.status !== 0) failed = true;
    try {
      const report = JSON.parse(result.stdout);
      if (report.ArtifactName !== id) throw new Error("Trivy retornou um artefato diferente do ID congelado.");
      const { family, packages, findings } = summarizeImageScan(report, labels["org.opencontainers.image.title"] === officeTitle);
      const { groups, blocking } = classifyFindings(findings);
      const counts = [...groups].map(([severity, items]) => `${severity}=${items.length}`).join(", ");
      console.log(`Trivy: ${family}, ${packages} pacotes do sistema, ${counts}.`);
      if (blocking) failed = true;
      for (const [severity, items] of groups) {
        for (const item of items.slice(0, 25)) {
          console.log(`${severity} ${item.VulnerabilityID} ${item.PkgName} ${item.InstalledVersion} → ${item.FixedVersion || "sem versão corrigida"}`);
        }
        if (items.length > 25) console.log(`Mais ${items.length - 25} ocorrências ${severity} na leitura integral do Trivy.`);
      }
    } catch (error) {
      console.error(`Relatório de scan rejeitado para ${image}: ${error instanceof SyntaxError ? "JSON ausente ou inválido." : error.message}`);
      failed = true;
    }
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
