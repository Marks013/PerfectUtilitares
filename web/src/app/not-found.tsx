import type { Metadata } from "next";
import { NotFoundMessage } from "@/components/site/not-found-message";

export const metadata: Metadata = { title: "Página não encontrada" };

// Endereços sem rota: só o layout raiz, por isso o conteúdo principal é daqui.
export default function NotFound() {
  return (
    <main className="grid min-h-screen place-items-center px-4 text-center">
      <NotFoundMessage />
    </main>
  );
}
