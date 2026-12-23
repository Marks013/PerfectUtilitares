import { createHash } from "node:crypto";

// Opaque storage namespace, never a credential or a permission check.
export function recoveryScope(channel: "USERNAME" | "ACCOUNT", tenantId: string, id: string) {
  return createHash("sha256")
    .update(JSON.stringify(["escala-draft-v1", channel, tenantId, id]))
    .digest("hex");
}
