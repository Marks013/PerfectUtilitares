"use client";

import { RouteErrorPanel } from "@/components/site/route-error-panel";

export default function UnimedError(props: { error: unknown; retry: () => void }) {
  return (
    <RouteErrorPanel
      {...props}
      title="Não foi possível abrir o módulo"
      description="Recarregue esta área. Se o erro continuar, verifique a conexão e as permissões do módulo Unimed."
    />
  );
}
