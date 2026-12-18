import { feedbackIntegration, getClient, replayIntegration } from "@sentry/nextjs";

/** Replay and feedback only matter when a DSN exists, so they load after the first paint. */
export function addSentryBrowserIntegrations() {
  const client = getClient();
  if (!client) return;
  if (!client.getIntegrationByName("Replay")) {
    client.addIntegration(replayIntegration({ maskAllText: true, maskAllInputs: true, blockAllMedia: true }));
  }
  if (!client.getIntegrationByName("Feedback")) {
    client.addIntegration(feedbackIntegration({ colorScheme: "system" }));
  }
}
