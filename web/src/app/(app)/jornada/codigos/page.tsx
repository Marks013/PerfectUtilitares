import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { CodigoJornadaManager } from "@/components/codigo-jornada-manager";
import { listCodigoJornadaPage } from "@/lib/codigos/repository";
import { prisma } from "@/lib/prisma";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Códigos de Jornada",
};

export default async function CodigosPage() {
  const session = await auth();

  if (
    session?.user.status !== "ACTIVE" ||
    session.user.role !== "ADMIN"
  ) {
    redirect("/dashboard");
  }

  const initialPage = await listCodigoJornadaPage(prisma);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold app-text">Códigos</h1>
        <p className="mt-1 text-sm app-text-muted">
          Banco de códigos de horários.
        </p>
      </div>

      <CodigoJornadaManager
        initialPage={initialPage}
      />
    </div>
  );
}
