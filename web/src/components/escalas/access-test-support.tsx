import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { EscalaAccessProvider } from "./access-context";

/** Static render of a screen that reads through TanStack Query. */
export function renderWithQueries(element: ReactNode, client = new QueryClient()) {
  return renderToStaticMarkup(<QueryClientProvider client={client}>{element}</QueryClientProvider>);
}

/** Existing UI scenarios explicitly exercise the administrator view. */
export function renderAsAdministrator(element: ReactNode) {
  return renderWithQueries(
    <EscalaAccessProvider value={{ channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] }}>
      {element}
    </EscalaAccessProvider>,
  );
}
