"""Real PDF -> DOCX -> PDF regressions. Fixtures contain synthetic data only."""
import importlib.util
import re
import subprocess
import tempfile
import unittest
import io
from pathlib import Path

import pdfplumber
from docx import Document
from docx.oxml.ns import qn
from PIL import Image

spec = importlib.util.spec_from_file_location("word_export", Path(__file__).with_name("office-export-word.py"))
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


def make_pdf(path, pages):
    objects = [b"", b""]
    def add(value):
        objects.append(value)
        return len(objects)
    regular = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>")
    bold = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>")
    italic = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>")
    image = add(b"<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length 12 >>\nstream\n" + bytes([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0]) + b"\nendstream")
    page_ids = []
    for page in pages:
        commands = list(page.get("backgrounds", []))
        for x, y, text, *style in page.get("texts", []):
            font = style[0] if style else "F1"
            size = style[1] if len(style) > 1 else 10
            escaped = text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
            commands.append(f"BT /{font} {size} Tf {x} {y} Td ({escaped}) Tj ET")
        for x1, y1, x2, y2 in page.get("lines", []):
            commands.append(f"{x1} {y1} m {x2} {y2} l S")
        commands.extend(page.get("commands", []))
        if page.get("image"):
            commands.append("q 60 0 0 40 40 620 cm /Im1 Do Q")
        stream = "\n".join(commands).encode("latin1")
        content = add(f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream")
        page_ids.append(add(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] {page.get('options', '')} /Resources << /Font << /F1 {regular} 0 R /F2 {bold} 0 R /F3 {italic} 0 R >> /XObject << /Im1 {image} 0 R >> >> /Contents {content} 0 R >>".encode()))
    objects[0] = b"<< /Type /Catalog /Pages 2 0 R >>"
    objects[1] = f"<< /Type /Pages /Kids [{' '.join(f'{index} 0 R' for index in page_ids)}] /Count {len(page_ids)} >>".encode()
    content = b"%PDF-1.4\n"
    offsets = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(content))
        content += f"{number} 0 obj\n".encode() + obj + b"\nendobj\n"
    xref = len(content)
    content += f"xref\n0 {len(objects)+1}\n0000000000 65535 f \n".encode()
    content += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
    content += f"trailer << /Size {len(objects)+1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode()
    path.write_bytes(content)


class WordExportTests(unittest.TestCase):
    def test_table_image_does_not_duplicate_overlapping_editable_text(self):
        lines = [(40, y, 400, y) for y in [740, 710, 600]] + [(x, 600, x, 740) for x in [40, 200, 400]]
        document, _, _ = self.convert([{
            "backgrounds": ["q 60 0 0 40 50 650 cm /Im1 Do Q"],
            "texts": [(55, 670, "EDITABLE"), (45, 725, "Header")], "lines": lines,
        }])
        self.assertEqual(len(document.inline_shapes), 1)
        self.assertIn("EDITABLE", " ".join(c.text for t in document.tables for r in t.rows for c in r.cells))
        relation = document.inline_shapes[0]._inline.graphic.graphicData.pic.blipFill.blip.embed
        with Image.open(io.BytesIO(document.part.related_parts[relation].blob)) as image:
            self.assertFalse(any(max(pixel[:3]) < 50 for pixel in image.convert("RGB").getdata()))

    def test_scanned_background_not_reinserted_when_table_has_small_image(self):
        lines = [(40, y, 560, y) for y in [740, 400, 60]] + [(x, 60, x, 740) for x in [40, 300, 560]]
        document, _, _ = self.convert([{
            "backgrounds": ["q 600 0 0 800 0 0 cm /Im1 Do Q", "q 60 0 0 40 50 650 cm /Im1 Do Q"],
            "texts": [(55, 620, "OCR text"), (320, 620, "Right")], "lines": lines,
        }])
        self.assertEqual(len(document.inline_shapes), 1)

    def convert(self, pages):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        path = Path(temporary.name)
        make_pdf(path / "source.pdf", pages)
        with pdfplumber.open(path / "source.pdf") as pdf:
            metrics = engine.export_word(pdf, path / "converted.docx")
        return Document(path / "converted.docx"), metrics, path

    def render(self, path):
        result = subprocess.run(["libreoffice", "-env:UserInstallation=" + (path / "profile").as_uri(), "--headless", "--convert-to", "pdf", "--outdir", str(path), str(path / "converted.docx")], capture_output=True, text=True, timeout=45)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertTrue((path / "converted.pdf").exists(), result.stdout + result.stderr)
        with pdfplumber.open(path / "converted.pdf") as pdf:
            return len(pdf.pages), "\n".join(page.extract_text() or "" for page in pdf.pages)

    def test_editable_fonts_and_image(self):
        document, metrics, path = self.convert([{"texts": [(40, 750, "Editable regular"), (40, 720, "Bold title", "F2", 16), (40, 685, "Italic text", "F3", 11)], "image": True}])
        runs = [run for paragraph in document.paragraphs for run in paragraph.runs]
        self.assertIn("Editable", " ".join(run.text for run in runs))
        self.assertTrue(any(run.bold and "Bold" in run.text for run in runs))
        self.assertTrue(any(run.italic and "Italic" in run.text for run in runs))
        self.assertEqual(len(document.inline_shapes), 1)
        self.assertEqual(metrics, {"pages": 1, "tables": 0})
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertEqual(text.count("Editable"), 1)
        self.assertEqual(text.count("Bold"), 1)

    def test_table_cells_and_merges(self):
        lines = [(40, y, 400, y) for y in [740, 710, 680, 650]] + [(x, 650, x, 740) for x in [40, 400]] + [(200, 650, 200, 710)]
        document, metrics, path = self.convert([{"texts": [(45, 725, "Summary", "F2"), (45, 695, "Item"), (205, 695, "Value"), (45, 665, "Paper"), (205, 665, "12,50")], "lines": lines}])
        self.assertEqual(metrics["tables"], 1)
        table = document.tables[0]
        self.assertEqual(table.cell(2, 0).text, "Paper")
        self.assertEqual(table.cell(2, 1).text, "12,50")
        self.assertIsNotNone(table.cell(0, 0)._tc.tcPr.find(qn("w:gridSpan")))
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertEqual(text.count("Summary"), 1)
        self.assertEqual(text.count("Paper"), 1)

    def test_two_columns_preserve_all_text(self):
        texts = [(40, y, left) for y, left in [(750, "Left Alpha"), (725, "Left Beta"), (700, "Left Gamma")]]
        texts += [(330, y, right) for y, right in [(750, "Right Delta"), (725, "Right Epsilon"), (700, "Right Zeta")]]
        document, metrics, path = self.convert([{"texts": texts}])
        self.assertEqual(metrics["tables"], 0)
        self.assertEqual(len(document.tables), 1)
        self.assertIn("Alpha", document.tables[0].cell(0, 0).text)
        self.assertIn("Delta", document.tables[0].cell(0, 1).text)
        count, text = self.render(path)
        self.assertEqual(count, 1)
        for token in ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "Zeta"]:
            self.assertEqual(text.count(token), 1)

    def test_cropbox_excludes_hidden_text(self):
        document, _, path = self.convert([{"texts": [(40, 750, "Visible"), (350, 750, "Hidden")], "options": "/CropBox [0 0 300 800]"}])
        self.assertEqual(document.sections[0].page_width.pt, 300)
        _, text = self.render(path)
        self.assertIn("Visible", text)
        self.assertNotIn("Hidden", text)

    def test_heading_above_two_columns_does_not_interleave_reading_order(self):
        texts = [(150, 780, "Document heading across columns", "F2", 18)]
        texts += [(40, y, f"Left {value}") for y, value in [(730, "Alpha"), (700, "Beta"), (670, "Gamma")]]
        texts += [(330, y, f"Right {value}") for y, value in [(730, "Delta"), (700, "Epsilon"), (670, "Zeta")]]
        document, _, path = self.convert([{"texts": texts}])
        self.assertIn("Document heading", " ".join(p.text for p in document.paragraphs))
        self.assertEqual(len(document.tables), 1)
        self.assertIn("Gamma", document.tables[0].cell(0, 0).text)
        self.assertNotIn("Delta", document.tables[0].cell(0, 0).text)
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertEqual(text.count("heading"), 1)

    def test_rotation_keeps_content(self):
        _, _, path = self.convert([{"texts": [(40, 750, "Rotation")], "options": "/Rotate 90"}])
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertIn("Rotation", re.sub(r"\s+", "", text))

    def test_portuguese_text_keeps_accents(self):
        document, _, path = self.convert([{"texts": [(40, 750, "Relatório: conversão, ação e informações.")]}])
        self.assertIn("conversão", " ".join(p.text for p in document.paragraphs))
        _, text = self.render(path)
        self.assertIn("informações", text)

    def test_two_physical_pages_do_not_overflow(self):
        pages = [{"texts": [(40, 750-i*14, f"Page{page} Line{i:02d} synthetic paragraph text for pagination check") for i in range(48)]} for page in [1, 2]]
        document, metrics, path = self.convert(pages)
        self.assertEqual(metrics["pages"], 2)
        self.assertEqual(len(document.sections), 2)
        count, text = self.render(path)
        self.assertEqual(count, 2)
        self.assertEqual(text.count("Page1"), 48)
        self.assertEqual(text.count("Page2"), 48)

    def test_scanned_pages_keep_editable_text_and_stamp_positions(self):
        pages = [{
            "backgrounds": [
                "q 600 0 0 800 0 0 cm /Im1 Do Q",
                "q 55 0 0 38 480 55 cm /Im1 Do Q",
            ],
            "commands": [
                f"BT 3 Tr /F1 11 Tf 40 {748-index*14} Td "
                f"(Scan{page} linha-{index:02d} para conferir a paginacao) Tj ET"
                for index in range(49)
            ],
        } for page in (1, 2)]
        document, metrics, path = self.convert(pages)
        self.assertEqual(metrics, {"pages": 2, "tables": 0})
        self.assertEqual(len(document.element.xpath("//w:framePr")), 98)
        anchors = document.element.xpath("//wp:anchor")
        self.assertEqual(len(anchors), 2)
        for anchor in anchors:
            self.assertEqual(anchor.xpath("./wp:positionH/wp:posOffset/text()"), [str(480*12700)])
            self.assertEqual(anchor.xpath("./wp:positionV/wp:posOffset/text()"), [str(707*12700)])
        count, text = self.render(path)
        self.assertEqual(count, 2)
        for page in (1, 2):
            self.assertEqual(text.count(f"Scan{page}"), 49)

    def test_decorative_page_keeps_editable_text_and_background(self):
        document, metrics, path = self.convert([{
            "texts": [(65, 650, "Editable poster", "F2", 40), (65, 560, "Birthday schedule", "F1", 24)],
            "commands": ["0 0 1 RG 10 10 m 10 790 l 590 780 l 590 10 l h S"],
            "image": True,
        }])
        self.assertEqual(metrics["pages"], 1)
        self.assertIn("Editable poster", " ".join(p.text for p in document.paragraphs))
        self.assertTrue(document.element.xpath("//wp:anchor[@behindDoc='1']"))
        self.assertEqual(len(document.element.xpath("//w:framePr")), 2)
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertEqual(text.count("Editable poster"), 1)
        self.assertEqual(text.count("Birthday schedule"), 1)

    def test_table_holes_preserve_external_row_labels(self):
        lines = [(80, y, 360, y) for y in [740, 725, 710, 695]]
        lines += [(x, 695, x, 740) for x in [80, 230, 360]]
        # Partial extension creates holes within the detected table rectangle.
        lines += [(40, 740, 80, 740), (40, 725, 80, 725), (40, 725, 40, 740)]
        document, _, path = self.convert([{"lines": lines, "texts": [
            (45, 730, "ID"), (85, 730, "Item"), (235, 730, "Value"),
            (45, 715, "001"), (85, 715, "Alpha"), (235, 715, "10,50"),
            (45, 700, "002"), (85, 700, "Beta"), (235, 700, "20,50"),
            (390, 715, "Accepted"), (390, 700, "Pending"),
        ]}])
        text = " ".join(document.element.xpath("//w:t/text()"))
        for value in ["001", "002", "Alpha", "Beta", "Accepted", "Pending"]:
            self.assertEqual(text.count(value), 1)
        count, rendered = self.render(path)
        self.assertEqual(count, 1)
        self.assertIn("Accepted", rendered)

    def test_narrow_multiline_cells_remain_visible(self):
        lines = [(40, y, 220, y) for y in [740, 700, 660]] + [(x, 660, x, 740) for x in [40, 125, 220]]
        _, _, path = self.convert([{"lines": lines, "texts": [
            (42, 725, "Descrição", "F2", 11), (127, 725, "Informações", "F2", 11),
            (42, 710, "Segunda linha", "F1", 10), (127, 710, "Conversão", "F1", 10),
            (42, 685, "Ação editável", "F1", 10), (127, 685, "Pagamento", "F1", 10),
            (42, 670, "Conteúdo final", "F1", 10), (127, 670, "12,50", "F1", 10),
        ]}])
        count, text = self.render(path)
        self.assertEqual(count, 1)
        for phrase in ["Descrição", "Informações", "Segunda linha", "Conversão", "Ação editável", "Pagamento", "Conteúdo final", "12,50"]:
            self.assertIn(phrase, text)

    def test_table_preserves_shading_and_image_inside_cell(self):
        lines = [(30, y, 300, y) for y in [680, 610, 580]] + [(x, 580, x, 680) for x in [30, 150, 300]]
        document, metrics, path = self.convert([{
            "lines": lines, "image": True,
            "backgrounds": ["q 0.8 1 0.8 rg 150 610 150 70 re f Q"],
            "texts": [(160, 650, "Image record"), (40, 590, "00123"), (160, 590, "12,50")],
        }])
        self.assertEqual(metrics["tables"], 1)
        table = document.tables[0]
        self.assertEqual(len(table.cell(0, 0)._tc.xpath('.//w:drawing')), 1)
        self.assertEqual(len(document.element.xpath('//w:drawing')), 1)
        shade = table.cell(0, 1)._tc.tcPr.find(qn('w:shd'))
        self.assertEqual(shade.get(qn('w:fill')), 'CCFFCC')
        count, text = self.render(path)
        self.assertEqual(count, 1)
        self.assertIn('00123', text)
        self.assertIn('Image record', text)

    def test_borderless_table_does_not_invent_grid_lines(self):
        texts = [(40, 750-i*25, label) for i, label in enumerate(['Item', 'Alpha', 'Beta', 'Gamma'])]
        texts += [(240, 750-i*25, value) for i, value in enumerate(['Value', '12,50', '25,00', '30,00'])]
        document, metrics, _ = self.convert([{'texts': texts}])
        self.assertEqual(metrics['tables'], 1)
        self.assertEqual(document.tables[0].style.name, 'Normal Table')


if __name__ == "__main__":
    unittest.main()
