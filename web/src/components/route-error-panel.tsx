"use client";

import * as Sentry from "@sentry/nextjs";
import { AlertTriangle, RotateCcw } from "lucide-react";
import { useEffect } from "react";

function errorDigest(error: unknown) {
  const digest = error instanceof Error ? (error as Error & { digest?: unknown }).digest : undefined;
  return typeof digest === "string" && digest ? digest : null;
}

/** Aba aberta antes de uma implantação pede arquivos que não existem mais: só recarregar resolve. */
export function isOutdatedPage(error: unknown) {
  return error instanceof Error && error.name === "ChunkLoadError";
}

export function RouteErrorPanel({
  error,
  retry,
  title,
  description,
}: {
  error: unknown;
  retry: () => void;
  title: string;
  description: string;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);
  const digest = errorDigest(error);
  const outdated = isOutdatedPage(error);

  return (
    <div className="grid min-h-[28rem] place-items-center px-4">
      <section
        role="alert"
        className="w-full max-w-lg rounded-(--app-radius-lg) border border-[color:var(--app-danger-border)] bg-[color:var(--app-danger-soft)] p-6 text-center shadow-[var(--app-shadow)]"
      >
        <AlertTriangle
          className="mx-auto size-9 text-[color:var(--app-danger-text)]"
          aria-hidden="true"
        />
        <h1 className="mt-4 text-xl font-black text-[color:var(--app-fg)]">{outdated ? "O sistema foi atualizado" : title}</h1>
        <p className="mt-2 text-sm leading-6 text-[color:var(--app-muted)]">{outdated ? "Esta aba está com uma versão anterior. Recarregue a página para continuar." : description}</p>
        {digest && (
          <p className="mt-2 text-xs text-[color:var(--app-muted)]">
            Se o erro continuar, informe ao administrador o código <code>{digest}</code>.
          </p>
        )}
        <button
          type="button"
          onClick={() => (outdated ? window.location.reload() : retry())}
          className="mt-5 inline-flex min-h-11 items-center justify-center gap-2 rounded-xl bg-[color:var(--app-action-blue)] px-5 py-2.5 text-sm font-black text-[color:var(--app-action-text)] transition hover:brightness-110"
        >
          <RotateCcw className="size-4" aria-hidden="true" />
          {outdated ? "Recarregar a página" : "Tentar novamente"}
        </button>
      </section>
    </div>
  );
}
