"use client";

import { RouteErrorPanel } from "@/components/route-error-panel";

export default function AppError(props: { error: unknown; retry: () => void }) {
  return (
    <RouteErrorPanel
      {...props}
      title="Não foi possível abrir esta página"
      description="Tente de novo ou escolha outra área no menu."
    />
  );
}
