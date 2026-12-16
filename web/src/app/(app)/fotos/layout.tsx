import "@/app/styles/photo-studio.css";
import "@/app/styles/photo-responsive.css";
import { Providers } from "@/app/providers";

export default function PhotoLayout({ children }: { children: React.ReactNode }) {
  return <Providers>{children}</Providers>;
}
