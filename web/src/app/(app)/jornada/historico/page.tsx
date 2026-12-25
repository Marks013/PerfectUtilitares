import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { JornadaHistoryTable } from "@/components/jornada-history-table";
import { all, db, or } from "@/lib/db";
import { textFieldClass } from "@/components/ui/classes";
import { LabelField } from "@/components/ui/field";
import { Button } from "@/components/ui/button";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Histórico de Jornadas",
};

type HistoricoPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function getParam(params: Record<string, string | string[] | undefined>, key: string) {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

export default async function HistoricoPage({ searchParams }: HistoricoPageProps) {
  const session = await auth();

  if (session?.user.status !== "ACTIVE" || session.user.role !== "ADMIN") {
    redirect("/dashboard");
  }

  const params = await searchParams;
  const status = getParam(params, "status") ?? "todos";
  const busca = (getParam(params, "q") ?? "").trim();

  let filtrados = db.orm.public.JornadaValidation.where(all());

  if (status === "validas") {
    filtrados = filtrados.where({ valido: true });
  } else if (status === "invalidas") {
    filtrados = filtrados.where({ valido: false });
  }

  if (busca) {
    const trecho = `%${busca}%`;
    filtrados = filtrados.where(row =>
      or(row.horariosNormalizado.ilike(trecho), row.horariosOriginal.ilike(trecho), row.codigo.ilike(trecho), row.mensagem.ilike(trecho)),
    );
  }

  const [historico, { n: totalFiltrado }] = await Promise.all([
    filtrados
      .include("user", user => user.select("name", "email"))
      .orderBy(row => row.createdAt.desc())
      .limit(100)
      .all(),
    filtrados.aggregate(aggregate => ({ n: aggregate.count() })),
  ]);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold app-text">Histórico</h1>
        <p className="mt-1 text-sm app-text-muted">Histórico global de validações.</p>
      </div>

      <form className="grid gap-3 app-radius-lg border app-border app-bg-card p-4 app-shadow md:grid-cols-[1fr_180px_auto]">
        <LabelField label="Busca">
          <input name="q" defaultValue={busca} className={textFieldClass} placeholder="Horário, código ou mensagem" />
        </LabelField>
        <LabelField label="Status">
          <select name="status" defaultValue={status} className={textFieldClass}>
            <option value="todos">Todos</option>
            <option value="validas">Válidas</option>
            <option value="invalidas">Inválidas</option>
          </select>
        </LabelField>
        <Button variant="plain" type="submit" className="self-end app-radius-md app-action-fill px-4 py-2 text-sm font-medium text-white app-hover-action">
          Filtrar
        </Button>
      </form>

      <div className="text-sm app-text-muted">
        Exibindo {historico.length} de {totalFiltrado} registros filtrados.
      </div>

      <JornadaHistoryTable
        items={historico.map(item => ({
          id: item.id,
          createdAt: item.createdAt.toISOString(),
          horariosNormalizado: item.horariosNormalizado,
          mensagem: item.mensagem,
          valido: item.valido,
          codigo: item.codigo,
          user: item.user,
        }))}
      />
    </div>
  );
}
