import { Providers } from "@/app/providers";
import styles from "@/components/unimed/unimed.module.css";

export default function UnimedLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className={styles.module}>
      <Providers>{children}</Providers>
    </div>
  );
}
