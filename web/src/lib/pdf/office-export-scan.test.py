"""Real OCR regressions for scans carrying native text, signatures and unreadable marks.

Run inside the isolated PDF runtime image. Fixtures contain synthetic data only.
"""
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from docx import Document
from docx.oxml.ns import qn
from openpyxl import load_workbook
from PIL import Image, ImageDraw, ImageFont

spec = importlib.util.spec_from_file_location("scan_word_fixture", Path(__file__).with_name("office-export-word.test.py"))
word_fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(word_fixture)

# Native text a signing tool prints over a scan: far more than the 40 characters of a stray label.
SIGNATURE = ["BT /F1 8 Tf 40 40 Td (Este arquivo tem assinatura eletronica qualificada e validade juridica.) Tj ET",
             "BT /F1 8 Tf 40 30 Td (Documento assinado digitalmente por Pessoa Exemplo em 10/03/2026 as 14:32) Tj ET",
             "BT /F1 8 Tf 40 20 Td (Verifique a autenticidade em https://exemplo.invalid com o codigo ABCD-1234) Tj ET"]
STAMP = ["BT /F2 10 Tf 170 210 Td (RECEBIDO NA FILIAL EM 10/03/2026 - PROTOCOLO 000123456) Tj ET"]
SUBJECTS = ["estoque", "cadastro", "pagamento", "contrato", "entrega", "fornecedor", "inventario", "auditoria",
            "compra", "venda", "transporte", "despesa"]


def scan(*, lines=12, marks=(), tall_mark=False):
    """A 150 dpi scan of typed lines, optionally with pen marks the OCR cannot turn into text."""
    image = Image.new("RGB", (1240, 1654), "white")
    draw = ImageDraw.Draw(image)
    font = ImageFont.truetype("/usr/share/fonts/dejavu/DejaVuSans.ttf", 28)
    for index in range(lines):
        draw.text((90, 110 + index * 60), f"Controle mensal do setor de {SUBJECTS[index]} revisado.", fill="black", font=font)
    for x, y in marks:
        draw.ellipse((x, y, x + 46, y + 30), outline=(20, 30, 90), width=7)
    if tall_mark:
        # A drawing taller than a quarter of the page.
        draw.line([(1000, 700), (1150, 850), (1010, 1000), (1160, 1150), (1020, 1300)], fill=(150, 20, 20), width=9)
    return image


class ScanExportTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def run_export(self, pages, extension, signed=False, path=None):
        source, output = self.directory / "source.pdf", self.directory / ("result." + extension)
        word_fixture.make_pdf(source, pages, signed=signed)
        original = source.read_bytes()
        run = subprocess.run([sys.executable, str(Path(__file__).with_name("office-export.py")),
                              str(source), str(output), extension], capture_output=True, text=True, timeout=200,
                             env={**os.environ, "PATH": path} if path else None)
        self.assertEqual(source.read_bytes(), original, "the uploaded file must never change")
        return output, run.returncode, [json.loads(line) for line in run.stdout.splitlines()]

    def convert(self, pages, extension, signed=False):
        output, code, events = self.run_export(pages, extension, signed)
        self.assertEqual(code, 0, events)
        return output, events[-1]

    def word_text(self, path):
        return " ".join("".join(node.text or "" for node in paragraph.iter(qn("w:t")))
                        for paragraph in Document(path).element.body.iter(qn("w:p")))

    def excel_text(self, path):
        book = load_workbook(path)
        self.addCleanup(book.close)
        return " ".join(str(value) for sheet in book.worksheets for row in sheet.values for value in row if value is not None), book

    def assert_every_line_once(self, text):
        for subject in SUBJECTS:
            self.assertEqual(text.count(subject), 1, f"{subject!r} in {text!r}")

    def pictures(self, path):
        """Anchored pictures as (x, y, width, height) in points plus the RGBA image."""
        document = Document(path)
        found = []
        for anchor in document.element.xpath("//wp:anchor"):
            x, y = (int(v) / 12700 for v in anchor.xpath("./wp:positionH/wp:posOffset/text() | ./wp:positionV/wp:posOffset/text()"))
            extent = anchor.xpath("./wp:extent")[0]
            relation = anchor.xpath(".//a:blip")[0].get(qn("r:embed"))
            image = Image.open(io.BytesIO(document.part.related_parts[relation].blob)).convert("RGBA")
            found.append((x, y, int(extent.get("cx")) / 12700, int(extent.get("cy")) / 12700, image))
        return found

    def visible_at(self, pictures, x, y):
        for left, top, width, height, image in pictures:
            if left <= x < left + width and top <= y < top + height:
                pixel = image.getpixel((int((x - left) / width * image.width), int((y - top) / height * image.height)))
                if pixel[3] > 100 and min(pixel[:3]) < 160:
                    return True
        return False

    def test_scan_with_signature_footer_keeps_every_line_editable(self):
        pages = [{"scan_image": scan(), "commands": SIGNATURE}]
        for extension in ("docx", "xlsx"):
            with self.subTest(extension=extension):
                output, result = self.convert(pages, extension)
                text = self.word_text(output) if extension == "docx" else self.excel_text(output)[0]
                self.assert_every_line_once(text)
                self.assertEqual(text.count("assinado digitalmente"), 1)
                self.assertEqual(result["imagePages"], [])

    def test_scan_with_a_stamp_in_the_middle_keeps_every_line_editable(self):
        pages = [{"scan_image": scan(), "commands": STAMP}]
        for extension in ("docx", "xlsx"):
            with self.subTest(extension=extension):
                output, _ = self.convert(pages, extension)
                text = self.word_text(output) if extension == "docx" else self.excel_text(output)[0]
                self.assert_every_line_once(text)
                self.assertEqual(text.count("RECEBIDO"), 1)

    def test_marks_that_are_not_text_survive_as_picture_however_many_or_large(self):
        marks = [(880 + 130 * (index % 2), 90 + index * 120) for index in range(11)]
        for signed_footer in (SIGNATURE, []):
            with self.subTest(footer=bool(signed_footer)):
                image = scan(marks=marks) if signed_footer else scan(marks=marks[:4], tall_mark=True)
                pages = [{"scan_image": image, "commands": signed_footer}]
                word, _ = self.convert(pages, "docx")
                self.assert_every_line_once(self.word_text(word))
                pictures = self.pictures(word)
                # Sample the left edge of every ring and the vertices of the tall drawing (600x800 pt page).
                samples = [(x + 3, y + 15) for x, y in (marks if signed_footer else marks[:4])]
                if not signed_footer:
                    samples += [(1000, 700), (1150, 850), (1010, 1000), (1160, 1150), (1020, 1300)]
                for x, y in samples:
                    self.assertTrue(any(self.visible_at(pictures, x * 600 / 1240 + dx, y * 800 / 1654 + dy)
                                        for dx in (-1, 0, 1) for dy in (-1, 0, 1)), (x, y))
                excel, result = self.convert(pages, "xlsx")
                text, book = self.excel_text(excel)
                self.assert_every_line_once(text)
                self.assertEqual(len(book.worksheets[0]._images), 1)
                self.assertEqual(result["imagePages"], [1])

    def test_signed_pdf_with_an_image_only_page_is_converted(self):
        pages = [{"scan_image": scan()}, {"texts": [(40, 700, "Pagina digital assinada")]}]
        for extension in ("docx", "xlsx"):
            with self.subTest(extension=extension):
                output, result = self.convert(pages, extension, signed=True)
                text = self.word_text(output) if extension == "docx" else self.excel_text(output)[0]
                self.assert_every_line_once(text)
                self.assertIn("Pagina digital assinada", text)
                self.assertEqual(text.count("ASSINATURA"), 1, "the visible seal must reach the result")
                self.assertEqual(result["imagePages"], [])

    def test_signed_scan_with_native_footer_is_recognized(self):
        output, result = self.convert([{"scan_image": scan(), "commands": SIGNATURE}], "docx", signed=True)
        self.assert_every_line_once(self.word_text(output))
        self.assertEqual(result["imagePages"], [])

    def test_unavailable_recognition_keeps_scans_as_pictures_beside_readable_pages(self):
        pages = [{"scan_image": scan()}, {"texts": [(40, 700, "Pagina digital legivel")]}]
        for extension in ("docx", "xlsx"):
            with self.subTest(extension=extension):
                output, code, events = self.run_export(pages, extension, path=str(self.directory))
                self.assertEqual(code, 0, events)
                self.assertEqual(events[-1]["imagePages"], [1])
                text = self.word_text(output) if extension == "docx" else self.excel_text(output)[0]
                self.assertIn("Pagina digital legivel", text)
        # With nothing else to deliver, the failure is reported.
        _, code, events = self.run_export([{"scan_image": scan()}], "docx", path=str(self.directory))
        self.assertEqual((code, events[-1]), (1, {"error": "PDF_OFFICE_OCR_FAILED"}))

    def test_digital_pages_with_logo_photo_or_background_are_not_recognized_twice(self):
        body = [(40, 700 - 16 * index, f"Relatorio digital do setor de {subject} sem digitalizacao.")
                for index, subject in enumerate(SUBJECTS)]
        logo_and_photo = {"texts": body, "commands": ["q 80 0 0 40 40 740 cm /Im1 Do Q", "q 500 0 0 300 50 60 cm /Im1 Do Q"]}
        # A page template: the whole background is a picture with a pale watermark.
        watermark = Image.new("RGB", (600, 800), "white")
        ImageDraw.Draw(watermark).ellipse((150, 250, 450, 550), outline=(225, 225, 225), width=30)
        template = {"texts": body, "scan_image": watermark}
        output, result = self.convert([logo_and_photo, template], "docx")
        self.assertEqual(result["imagePages"], [])
        text = self.word_text(output)
        for subject in SUBJECTS:
            self.assertEqual(text.count(subject), 2, text)
        self.assertNotIn("mantida como imagem", text)


if __name__ == "__main__":
    unittest.main()
