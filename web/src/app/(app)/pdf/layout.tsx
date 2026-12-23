import { Providers } from "@/app/providers";
import "@/app/styles/pdf-workspace.css";
import "@/app/styles/pdf-compression-settings.css";
import "@/app/styles/pdf-compression-results.css";
import "@/app/styles/pdf-responsive.css";
import "@/app/styles/pdf-editor.css";
import "@/app/styles/pdf-converters.css";

export default function PdfLayout({ children }: { children: React.ReactNode }) {
  return <Providers>{children}</Providers>;
}
