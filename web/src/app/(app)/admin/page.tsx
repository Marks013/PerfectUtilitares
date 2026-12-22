import { redirect } from "next/navigation";
import { auth } from "@/auth";

export default async function AdminPage() {
  const session = await auth();
  if (session?.user.status !== "ACTIVE" || session.user.role !== "ADMIN") redirect("/dashboard");
  redirect(session.user.tenantId ? "/admin/escalas" : "/admin/usuarios");
}
