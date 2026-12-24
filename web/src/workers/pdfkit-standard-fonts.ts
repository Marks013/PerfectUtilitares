// @ts-expect-error @types/pdfkit ainda não declara registerStdFonts.
import { registerStdFonts } from "pdfkit";
// @ts-expect-error as fontes padrão do pdfkit não têm tipos.
import Helvetica from "pdfkit/standard-fonts/Helvetica";
// @ts-expect-error idem.
import HelveticaBold from "pdfkit/standard-fonts/HelveticaBold";
// @ts-expect-error idem.
import HelveticaOblique from "pdfkit/standard-fonts/HelveticaOblique";

// Empacotado num arquivo só, o pdfkit não acha as fontes na própria pasta.
registerStdFonts(Helvetica, HelveticaBold, HelveticaOblique);
