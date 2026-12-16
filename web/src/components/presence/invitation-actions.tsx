import { ExternalLink } from "lucide-react";
import { invitationMapUrl } from "./invitation-actions-model";
import styles from "./invitation-actions.module.css";

export function InvitationMap({ address }: { address: string }) {
  const href = invitationMapUrl(address);
  if (!href) return null;

  return (
    <a className={styles.mapLink} href={href} target="_blank" rel="noopener noreferrer">
      Ver no Google Maps <ExternalLink aria-hidden="true" />
    </a>
  );
}
