"use client";

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";
import { Button } from "@/components/ui/button";

// Substitui o layout raiz: não recebe os estilos globais, por isso usa estilo próprio.
export default function GlobalError({ error }: { error: unknown }) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="pt-BR">
      <body
        style={{
          margin: 0,
          minHeight: "100vh",
          display: "grid",
          placeItems: "center",
          padding: 16,
          background: "#151313",
          color: "#fff8ec",
          fontFamily: "system-ui, sans-serif",
          textAlign: "center",
        }}
      >
        <title>Erro | PerfectUtilitares</title>
        <main role="alert">
          <h1 style={{ fontSize: 22 }}>Não foi possível abrir o sistema</h1>
          <p>Recarregue a página. Se o erro continuar, avise o administrador.</p>
          <Button
            variant="plain"
            type="button"
            onClick={() => window.location.reload()}
            style={{ minHeight: 44, padding: "0 20px", font: "inherit", cursor: "pointer" }}
          >
            Recarregar a página
          </Button>
        </main>
      </body>
    </html>
  );
}
