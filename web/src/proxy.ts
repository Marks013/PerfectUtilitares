import { NextResponse, type NextRequest } from "next/server";
import { isEventsEnabled, isEventsPath } from "@/lib/presence/feature";
import { isReajusteSalarialPath, reajusteDisabledResponse } from "@/lib/reajuste-salarial/feature";

const REQUEST_ID_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

// Somente rotas que respondem sempre em JSON (nunca arquivo). O Next grava o Content-Type das rotas como lista,
// e o filtro de compressão dele ignora listas: um planejamento saía com 1,5 MB sem gzip. Definido aqui, chega como texto.
const COMPRESSIBLE_JSON_PATHS = new Set([
  "/api/escalas",
  "/api/escalas/approved-policy",
  "/api/escalas/criacao",
  "/api/escalas/equipe",
  "/api/escalas/feriados",
  "/api/escalas/fixed-rest-changes",
  "/api/escalas/folgas-feriado",
  "/api/escalas/geracao",
  "/api/escalas/holiday-work-hours",
  "/api/escalas/publicacao",
  "/api/escalas/rascunho",
  "/api/escalas/revisoes",
  "/api/escalas/sincronizacao",
  "/api/escalas/turnos",
  "/api/escalas/turnos/opcoes",
  "/api/escalas/workforce",
  "/api/escalas/workforce/training-preview",
  "/api/unimed/beneficiaries",
  "/api/unimed/calculation",
  "/api/unimed/configuration",
  "/api/unimed/email/reconciliacao",
]);

// O Next copia os cabeçalhos definidos aqui também para o pedido: só define quando isso não muda o que a rota lê,
// senão um envio de planilha (multipart) chegaria como JSON.
function keepsRequestType(request: NextRequest) {
  if (request.method === "GET") return true;
  return request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "application/json";
}

function requestIdFor(request: NextRequest) {
  const received = request.headers.get("x-request-id")?.trim();
  return received && REQUEST_ID_PATTERN.test(received) ? received : crypto.randomUUID();
}

function nonce() {
  const bytes = crypto.getRandomValues(new Uint8Array(18));
  return btoa(String.fromCharCode(...bytes));
}

function contentSecurityPolicy(value: string) {
  const developmentEval = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";

  return [
    "default-src 'self'",
    "base-uri 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "style-src 'self' 'unsafe-inline'",
    `script-src 'self' 'nonce-${value}' 'strict-dynamic' blob:${developmentEval}`,
    "script-src-attr 'none'",
    "worker-src 'self' blob:",
    "frame-src 'self' blob:",
    "connect-src 'self' https://*.ingest.sentry.io https://*.ingest.us.sentry.io",
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const requestId = requestIdFor(request);
  const requestNonce = nonce();
  const policy = contentSecurityPolicy(requestNonce);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("Content-Security-Policy", policy);
  requestHeaders.set("x-nonce", requestNonce);
  requestHeaders.set("x-request-id", requestId);

  const pathname = request.nextUrl.pathname;
  const disabled =
    !isEventsEnabled() && isEventsPath(pathname)
      ? NextResponse.json(
          { error: "O módulo Eventos está temporariamente desativado.", code: "EVENTS_DISABLED" },
          { status: 503, headers: { "Cache-Control": "no-store" } },
        )
      : isReajusteSalarialPath(pathname)
        ? reajusteDisabledResponse()
        : null;
  const response = disabled ?? NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  response.headers.set("x-request-id", requestId);
  if (COMPRESSIBLE_JSON_PATHS.has(pathname) && keepsRequestType(request)) response.headers.set("Content-Type", "application/json");
  response.headers.delete("Server");
  response.headers.delete("X-Powered-By");
  return response;
}

export const config = {
  matcher: [
    "/admin/presencas/:path*",
    "/api/admin/presencas/:path*",
    "/presenca/:path*",
    "/api/presenca/:path*",
    "/p/:path*",
    "/api/webhooks/resend/:path*",
    "/reajuste-salarial/:path*",
    "/api/reajuste-salarial/access/:path*",
    // Envios de arquivo ficam fora: o proxy só repassa os primeiros 10 MB do corpo. Cada rota limita o tamanho.
    "/((?!api/(?:pdf/jobs/[^/]+/(?:files|images|documents)|unimed/imports|fotos/lote|reajuste-salarial/(?:gerar|eventos|reajuste))(?:/|$)|_next/static|_next/image|favicon.ico|robots.txt|sitemap.xml|mediapipe/face-detection-frame.html|.*\\.(?:css|js|map|png|jpg|jpeg|gif|svg|webp|ico|woff|woff2|ttf|wasm)$).*)",
  ],
};
