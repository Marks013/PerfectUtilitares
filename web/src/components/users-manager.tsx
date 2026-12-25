"use client";

import { MailPlus } from "lucide-react";
import { type ReactNode, useState } from "react";
import { SidePanel } from "./admin/side-panel";
import type { UsersManagerProps } from "./users-manager-model";
import { useUsersManager } from "./use-users-manager";
import { UserInvitationForm, UserInvitationHistory } from "./users-manager-invitations";
import { ManagedUsersList } from "./users-manager-list";
import { ManagedUserEditForm } from "./users-manager-edit-form";
import { ManagedTenantsForm } from "./users-manager-tenants";
import styles from "./portal-admin.module.css";
import { Button } from "@/components/ui/button";

const tabs = [
  { id: "accounts", label: "Contas" },
  { id: "invitations", label: "Convites" },
  { id: "tenants", label: "Empresas" },
  { id: "usage", label: "Uso" },
] as const;

export function UsersManager({ usage, ...props }: UsersManagerProps & { usage: ReactNode }) {
  const model = useUsersManager(props);
  const [tab, setTab] = useState<(typeof tabs)[number]["id"]>("accounts");
  const [inviting, setInviting] = useState(false);
  return (
    <div className={styles.workspace}>
      <div className={styles.tabBar}>
        <fieldset className={styles.tabs}>
          <legend className="sr-only">Assuntos de usuários</legend>
          {tabs.map(item => (
            <Button variant="plain" key={item.id} type="button" className={styles.tab} aria-pressed={tab === item.id} onClick={() => setTab(item.id)}>
              {item.label}
            </Button>
          ))}
        </fieldset>
        <Button
          variant="plain"
          type="button"
          aria-haspopup="dialog"
          onClick={() => setInviting(true)}
          className="inline-flex min-h-11 items-center justify-center gap-2 app-radius-md app-action-fill px-4 py-2 text-sm font-semibold"
        >
          <MailPlus className="size-4" aria-hidden="true" />
          Convidar usuário
        </Button>
      </div>
      <div hidden={tab !== "accounts"}>
        <ManagedUsersList page={props.userPage} model={model} />
      </div>
      <div hidden={tab !== "invitations"}>
        <UserInvitationHistory model={model} />
      </div>
      <div hidden={tab !== "tenants"}>
        <ManagedTenantsForm model={model} />
      </div>
      {tab === "usage" && usage}
      {model.editingUser && (
        <SidePanel title="Editar usuário" subtitle={model.editingUser.email} onClose={() => model.setEditingUser(null)} locked={model.saveMutation.isPending}>
          <ManagedUserEditForm model={model} />
        </SidePanel>
      )}
      {inviting && (
        <SidePanel title="Convidar usuário" onClose={() => setInviting(false)} locked={model.inviteMutation.isPending}>
          <UserInvitationForm model={model} />
        </SidePanel>
      )}
    </div>
  );
}
