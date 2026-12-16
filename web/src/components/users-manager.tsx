"use client";

import { useRef } from "react";
import type { UsersManagerProps } from "./users-manager-model";
import { useUsersManager } from "./use-users-manager";
import {
  UserInvitationForm,
  UserInvitationHistory,
} from "./users-manager-invitations";
import { ManagedUsersList } from "./users-manager-list";
import { ManagedUserEditForm } from "./users-manager-edit-form";
import { ManagedTenantsForm } from "./users-manager-tenants";
import styles from "./portal-admin.module.css";

export function UsersManager(props: UsersManagerProps) {
  const model = useUsersManager(props);
  const editorTitle = useRef<HTMLHeadingElement>(null);
  return (
    <div className={styles.workspace}>
      <div className={styles.managementGrid}>
        <ManagedUsersList page={props.userPage} model={{
          ...model,
          editUser(user) {
            model.editUser(user);
            editorTitle.current?.focus();
          },
        }} />
        <div className={styles.managementAside}>
          <ManagedUserEditForm model={model} titleRef={editorTitle} />
          <UserInvitationForm model={model} />
        </div>
      </div>
      <ManagedTenantsForm model={model} />
      <UserInvitationHistory model={model} />
    </div>
  );
}
