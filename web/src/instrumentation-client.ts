import * as Sentry from "@sentry/nextjs";
import { beforeSendScrubber, SENTRY_TUNNEL_PATH, sentryDataCollection, sentrySampleRate, validatedSentryDsn } from "./sentry.shared";

const dsn = validatedSentryDsn(process.env.NEXT_PUBLIC_SENTRY_DSN);

Sentry.init({
  dsn,
  enabled: Boolean(dsn),
  tunnel: { path: SENTRY_TUNNEL_PATH },
  dataCollection: sentryDataCollection,
  tracesSampleRate: sentrySampleRate(process.env.SENTRY_TRACES_SAMPLE_RATE, process.env.NODE_ENV === "development" ? 1.0 : 0.1),
  replaysSessionSampleRate: sentrySampleRate(process.env.SENTRY_REPLAYS_SESSION_SAMPLE_RATE, 0),
  replaysOnErrorSampleRate: sentrySampleRate(process.env.SENTRY_REPLAYS_ON_ERROR_SAMPLE_RATE, 1.0),
  beforeSend: beforeSendScrubber,
});

// Sem DSN o Sentry fica desligado e nem baixa o código de replay e feedback.
if (dsn) {
  void import("./sentry.client-integrations").then(module => module.addSentryBrowserIntegrations()).catch(() => undefined);
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
