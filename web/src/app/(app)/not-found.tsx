import type { Metadata } from "next";
import { NotFoundMessage } from "@/components/site/not-found-message";

export const metadata: Metadata = { title: "Página não encontrada" };

// Dentro do aplicativo o <main> já é o do layout.
export default function NotFoundInApp() {
  return (
    <div className="grid min-h-[50vh] place-items-center px-4 text-center">
      <NotFoundMessage />
    </div>
  );
}
