import type { Locator } from "@playwright/test";
import { expect } from "./fixtures";

/**
 * Wait until React has attached to the element (hydration finished for it).
 *
 * Controlled fields filled or selected before hydration look fine, then React
 * resets them to the initial state and the handlers never saw the change.
 */
export async function waitForHydration(...targets: Locator[]) {
  for (const target of targets) {
    await expect
      .poll(() => target.evaluate(element => Object.keys(element).some(key => key.startsWith("__reactProps$"))), {
        message: "O campo ainda não foi hidratado pelo React",
        timeout: 30_000,
      })
      .toBe(true);
  }
}
