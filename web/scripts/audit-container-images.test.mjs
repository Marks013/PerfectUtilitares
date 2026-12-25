import assert from "node:assert/strict";
import test from "node:test";
import { classifyFindings, imageScanArgs, parseImageTargets, summarizeImageScan, validImageMetadata } from "./audit-container-images.mjs";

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

test("audits all five production images including the Office sandbox and Solver by default", () => {
  assert.deepEqual(parseImageTargets([], current), [
    { image: "web-app", revision: current },
    { image: "web-pdf-worker", revision: current },
    { image: "web-pdf-office-sandbox", revision: current },
    { image: "web-migrate", revision: current },
    { image: "web-escalas-solver", revision: current },
  ]);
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
  assert.equal(validImageMetadata(null, "0.1.0", current), false);
});

const coveredOffice = {
  Metadata: { OS: { Family: "wolfi", Name: "2023", EOSL: false } },
  Results: [
    {
      Class: "os-pkgs",
      Type: "wolfi",
      Packages: [{ Name: "libreoffice-26.8" }, { Name: "nodejs-24" }],
    },
  ],
};

test("accepts an empty findings list only with a supported OS and Office package inventory", () => {
  assert.deepEqual(summarizeImageScan(coveredOffice, true), { family: "wolfi", packages: 2, findings: [] });
  assert.throws(() => summarizeImageScan({ ...coveredOffice, Results: [] }, true), /não inventariou os pacotes/);
  const missingOffice = { ...coveredOffice, Results: [{ ...coveredOffice.Results[0], Packages: [{ Name: "nodejs-24" }] }] };
  assert.throws(() => summarizeImageScan(missingOffice, true), /não inventariou o pacote/);
});

test("rejects unsupported, EOL or unidentified OS even when the report has no findings", () => {
  for (const OS of [undefined, { Family: "fedora", Name: "45" }, { Family: "debian", Name: "10", EOSL: true }, { Family: "wolfi" }]) {
    assert.throws(() => summarizeImageScan({ ...coveredOffice, Metadata: { OS } }), /sistema operacional suportado/);
  }
});

test("does not lose high or critical findings outside of the operating-system result", () => {
  const vulnerability = { VulnerabilityID: "CVE-synthetic", Severity: "HIGH", PkgName: "synthetic" };
  const report = { ...coveredOffice, Results: [...coveredOffice.Results, { Class: "lang-pkgs", Vulnerabilities: [vulnerability] }] };
  assert.deepEqual(summarizeImageScan(report).findings, [vulnerability]);
});

test("runs Trivy without severity filtering or suppression of unfixed vulnerabilities", () => {
  const id = "sha256:" + "a".repeat(64);
  const args = imageScanArgs("/isolated/trivy", id);
  for (const filter of ["--severity", "-s", "--ignore-unfixed"]) assert.ok(!args.includes(filter));
  assert.equal(args[args.indexOf("--exit-code") + 1], "0");
  assert.equal(args[args.indexOf("--exit-on-eol") + 1], "1");
  assert.equal(args.at(-1), id);
});

test("reports every severity without changing the blocking threshold", () => {
  const findings = ["LOW", "MEDIUM", "UNKNOWN", "MEDIUM"].map(Severity => ({ Severity }));
  const nonBlocking = classifyFindings(findings);
  assert.deepEqual(
    [...nonBlocking.groups].map(([severity, items]) => [severity, items.length]),
    [
      ["CRITICAL", 0],
      ["HIGH", 0],
      ["MEDIUM", 2],
      ["LOW", 1],
      ["UNKNOWN", 1],
    ],
  );
  assert.equal(nonBlocking.blocking, 0);
  const blocking = classifyFindings([...findings, { Severity: "HIGH" }, { Severity: "CRITICAL" }]);
  assert.equal(blocking.blocking, 2);
  assert.throws(() => classifyFindings([{ Severity: "UNRECOGNIZED" }]), /severidade desconhecida/);
});
