import type { ReactNode } from "react";
import { auth } from "@/auth";
import { AdminNav } from "@/components/admin/admin-nav";
import { adminNavGroups } from "@/components/admin/admin-nav-groups";
import styles from "@/components/admin/admin.module.css";
import { isEventsEnabled } from "@/lib/presence/feature";

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const session = await auth();
  if (session?.user.status !== "ACTIVE" || session.user.role !== "ADMIN") return children;
  return (
    <div className={styles.frame}>
      <AdminNav groups={adminNavGroups({ tenant: Boolean(session.user.tenantId), events: isEventsEnabled() })} />
      <div className={styles.content}>{children}</div>
    </div>
  );
}
