import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Testes contra um PostgreSQL descartável já migrado: `npm run test:db`.
export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
  test: {
    include: ["verification/db-*.integration.test.ts"],
    // Fuso negativo de propósito: é onde colunas `@db.Date` erram o dia.
    env: { TZ: "America/Sao_Paulo" },
    fileParallelism: false,
    testTimeout: 30_000,
    hookTimeout: 30_000,
  },
});
