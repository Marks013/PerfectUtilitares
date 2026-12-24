import { describe, expect, it } from "vitest";

import nextConfig from "../next.config";

describe("next.config", () => {
  // O quality do servidor roda o E2E em `next dev` e exige o checkout igual antes e depois.
  it("impede o next dev de escrever arquivos para agentes no checkout", () => {
    expect(nextConfig.agentRules).toBe(false);
    expect(nextConfig.experimental?.agentUpgrade).toBe(false);
  });
});
