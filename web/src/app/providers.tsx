"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";

export function Providers({ children }: { children: React.ReactNode }) {
  // "always": without a connection a call fails with a message, instead of waiting silently for it to return.
  const [queryClient] = useState(
    () =>
      new QueryClient({
        // With "always" the library stops re-reading on reconnect unless asked to.
        defaultOptions: { queries: { networkMode: "always", refetchOnReconnect: true }, mutations: { networkMode: "always" } },
      }),
  );

  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}
