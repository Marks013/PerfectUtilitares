import assert from "node:assert/strict";
import test from "node:test";
import { addWebhookToManagedIngress, resendIngress } from "./configure-audit-ingress.mjs";

const begin = "# PERFECT_AUDIT_INGRESS";
const end = "# END_PERFECT_AUDIT_INGRESS";
const fixture = ["# Custom line", begin, "client_max_body_size 101m;", end, "# Other setting"].join("\n");

test("adds the webhook limit to the existing managed block once", () => {
  const patched = addWebhookToManagedIngress(fixture, resendIngress);
  assert.equal(patched, fixture.replace(end, resendIngress + "\n" + end));
  assert.match(patched, /client_max_body_size 256k;/);
  assert.equal(addWebhookToManagedIngress(patched, resendIngress), patched);
});

test("rejects ambiguous or conflicting proxy configurations", () => {
  assert.throws(() => addWebhookToManagedIngress(fixture + "\n" + fixture, resendIngress));
  assert.throws(() => addWebhookToManagedIngress(fixture.replace(end, ""), resendIngress));
  assert.throws(() => addWebhookToManagedIngress(fixture + "\nlocation = /api/webhooks/resend { }", resendIngress));
});
