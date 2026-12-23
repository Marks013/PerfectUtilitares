import { beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  getClient: vi.fn(),
  replayIntegration: vi.fn((options: object) => ({ name: "Replay", options })),
  feedbackIntegration: vi.fn((options: object) => ({ name: "Feedback", options })),
}));
vi.mock("@sentry/nextjs", () => sentry);

import { addSentryBrowserIntegrations } from "./sentry.client-integrations";

function fakeClient(installed: string[] = []) {
  return { getIntegrationByName: vi.fn((name: string) => (installed.includes(name) ? {} : undefined)), addIntegration: vi.fn() };
}

describe("addSentryBrowserIntegrations", () => {
  beforeEach(() => vi.clearAllMocks());

  it("adds replay with masking and feedback to the initialized client", () => {
    const client = fakeClient();
    sentry.getClient.mockReturnValue(client);
    addSentryBrowserIntegrations();
    expect(sentry.replayIntegration).toHaveBeenCalledWith({ maskAllText: true, maskAllInputs: true, blockAllMedia: true });
    expect(sentry.feedbackIntegration).toHaveBeenCalledWith({ colorScheme: "system" });
    expect(client.addIntegration).toHaveBeenCalledTimes(2);
  });

  it("does not add integrations twice", () => {
    const client = fakeClient(["Replay", "Feedback"]);
    sentry.getClient.mockReturnValue(client);
    addSentryBrowserIntegrations();
    expect(client.addIntegration).not.toHaveBeenCalled();
  });

  it("does nothing without a client", () => {
    sentry.getClient.mockReturnValue(undefined);
    expect(() => addSentryBrowserIntegrations()).not.toThrow();
    expect(sentry.replayIntegration).not.toHaveBeenCalled();
  });
});
