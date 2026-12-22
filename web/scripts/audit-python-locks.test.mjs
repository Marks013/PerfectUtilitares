import assert from "node:assert/strict";
import test from "node:test";
import { auditPythonPins, readPythonPins, splitAcceptedIssues } from "./audit-python-locks.mjs";

test("reads exact pins and hashes without accepting unpinned requirements", () => {
  assert.deepEqual(readPythonPins("# runtime\nPillow==13.0.0 --hash=sha256:" + "a".repeat(64)), [{ name: "Pillow", version: "13.0.0" }]);
  assert.throws(() => readPythonPins("Pillow>=12"));
  assert.throws(() => readPythonPins("# empty"));
});
test("fails closed on unavailable and incomplete advisory responses", async () => {
  const pins = [{ name: "Pillow", version: "13.0.0" }];
  await assert.rejects(auditPythonPins(pins, async () => new Response("", { status: 503 })));
  await assert.rejects(auditPythonPins(pins, async () => Response.json({ results: [] })));
  assert.deepEqual(await auditPythonPins(pins, async () => Response.json({ results: [{}] })), []);
  assert.deepEqual(await auditPythonPins(pins, async () => Response.json({ results: [{ vulns: [{ id: "GHSA-test" }] }] })), [{ ...pins[0], id: "GHSA-test" }]);
});
test("accepts only the listed advisory, in the exact version, until it expires", () => {
  const pillow = { id: "GHSA-rr9w-vmjp-9cg9", name: "pillow", version: "13.0.0" };
  const others = [
    { ...pillow, id: "GHSA-outro" },
    { ...pillow, version: "12.0.0" },
    { ...pillow, name: "pikepdf" },
  ];
  assert.deepEqual(splitAcceptedIssues([pillow, ...others], new Date("2027-01-20T23:59:59Z")), {
    accepted: [pillow],
    blocking: others,
  });
  assert.deepEqual(splitAcceptedIssues([pillow], new Date("2027-01-21T00:00:00Z")).blocking, [pillow]);
});
