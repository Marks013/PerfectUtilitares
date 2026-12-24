import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  test: {
    include: ["verification/**/*.test.ts"],
    // Os `db-*` exigem um banco descartável próprio: rodam por `npm run test:db`.
    exclude: ["verification/db-*.test.ts"],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    environment: "node",
  },
});
