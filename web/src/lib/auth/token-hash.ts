import { createHash } from "node:crypto";

/** Forma em que os tokens de convite ficam guardados no banco. */
export function hashToken(token: string) {
  return createHash("sha256").update(token).digest("hex");
}
