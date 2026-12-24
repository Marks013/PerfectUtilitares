import { withSentryConfig } from "@sentry/nextjs/config";
import type { NextConfig } from "next";
import { apelidosDoNavegador } from "./src/observability/navegador/apelidos";

type SecurityHeaderOptions = {
  xFrameOptions?: "DENY" | "SAMEORIGIN";
};

function createFaceDetectionContentSecurityPolicy() {
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'self'",
    "object-src 'none'",
    "form-action 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    "script-src 'self' 'unsafe-eval' blob:",
    "script-src-attr 'none'",
    "worker-src 'self' blob:",
    "connect-src 'self'",
  ].join("; ");
}

function createSecurityHeaders({
  xFrameOptions = "DENY",
}: SecurityHeaderOptions = {}) {
  return [
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: xFrameOptions },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Origin-Agent-Cluster", value: "?1" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "X-DNS-Prefetch-Control", value: "off" },
    { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
    {
      key: "Permissions-Policy",
      value: "camera=(), microphone=(), geolocation=()",
    },
  ];
}

const securityHeaders = createSecurityHeaders();
const faceDetectionFrameHeaders = [
  ...createSecurityHeaders({ xFrameOptions: "SAMEORIGIN" }),
  {
    key: "Content-Security-Policy",
    value: createFaceDetectionContentSecurityPolicy(),
  },
];

const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR?.trim() || ".next",
  output: "standalone",
  compiler: {
    // Deixa o código de log interno do Sentry fora dos pacotes. Voltar atrás para usar `debug: true` no SDK.
    define: { __SENTRY_DEBUG__: false },
  },
  turbopack: {
    resolveAlias: apelidosDoNavegador(process.env.NEXT_PUBLIC_SENTRY_DSN),
  },
  outputFileTracingIncludes: {
    "/api/admin/ferias/*": ["./dist/ferias-workbook-worker.cjs"],
    "/api/unimed/imports": ["./dist/unimed-workbook-worker.cjs", "./dist/processing-worker.cjs"],
    "/api/jornada/validar-lote": ["./dist/processing-worker.cjs"],
    "/api/reajuste-salarial/**": ["./dist/processing-worker.cjs"],
  },
  serverExternalPackages: [
    "@perfectutilitares/smtp",
    "pdfjs-dist",
    "pdfkit",
    "pg",
    "pg-boss",
    "read-excel-file",
  ],
  poweredByHeader: false,
  // Sem isto o `next dev` cria web/AGENTS.md e o quality do servidor recusa o checkout alterado.
  agentRules: false,
  experimental: { agentUpgrade: false },
  async headers() {
    return [
      {
        source: "/api/:path*",
        headers: [{ key: "Cache-Control", value: "no-store" }],
      },
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
      {
        source: "/mediapipe/tasks-vision/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/mediapipe/models/:path*",
        headers: [
          {
            key: "Cache-Control",
            value: "public, max-age=86400, stale-while-revalidate=604800",
          },
        ],
      },
      {
        source: "/mediapipe/face-detection-frame.html",
        headers: faceDetectionFrameHeaders,
      },
    ];
  },
};

const sentryOrg = process.env.SENTRY_ORG?.trim();
const sentryProject = process.env.SENTRY_PROJECT?.trim();
const sentryAuthToken = process.env.SENTRY_AUTH_TOKEN?.trim();
const sentryUploadEnabled = Boolean(
  sentryOrg && sentryProject && sentryAuthToken,
);

const sentryConfig = withSentryConfig(nextConfig, {
  org: sentryOrg,
  project: sentryProject,
  authToken: sentryAuthToken,
  silent: !sentryUploadEnabled,
  widenClientFileUpload: true,
});

if (sentryConfig.experimental?.clientTraceMetadata) {
  delete sentryConfig.experimental.clientTraceMetadata;
}

export default sentryConfig;
