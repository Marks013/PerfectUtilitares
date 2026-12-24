import { TriangleAlert } from "lucide-react";
import noticeStyles from "./styles/image-pages-notice.module.css";

type ExportOutput = {
  id: string;
  originalName: string;
  metadata?: { officeExport?: { imagePages?: number[] } } | null;
};

function describePages(pages: number[]) {
  if (pages.length === 1) return `página ${pages[0]}`;
  return `páginas ${pages.slice(0, -1).join(", ")} e ${pages.at(-1)}`;
}

/** Warns that part of a PDF to Word or Excel result is a picture, not text. */
export function PdfImagePagesNotice({ outputs }: { outputs: ExportOutput[] }) {
  const affected = outputs.flatMap(output => {
    const pages = output.metadata?.officeExport?.imagePages;
    return pages?.length ? [{ output, pages }] : [];
  });
  if (!affected.length) return null;

  return (
    <div className={noticeStyles.outputNotice} role="status">
      <TriangleAlert className="size-4" aria-hidden="true" />
      <div>
        <p>Algumas páginas foram mantidas como imagem porque o texto não pôde ser reconhecido. Confira:</p>
        <ul>
          {affected.map(({ output, pages }) => (
            <li key={output.id}>{`${output.originalName}: ${describePages(pages)}`}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
