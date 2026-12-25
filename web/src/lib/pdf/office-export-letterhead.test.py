"""Digital pages on a picture background (letterhead, slide) must keep their normal layout.

Real converter and OCR; run inside the isolated PDF runtime image. Fixtures are synthetic.
"""
import importlib.util
import io
from pathlib import Path
import unittest

from docx import Document
from docx.oxml.ns import qn
from PIL import Image, ImageDraw, ImageFont


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


scan_tests = load("letterhead_scan_fixture", "office-export-scan.test.py")
FONT = "/usr/share/fonts/dejavu/DejaVuSans.ttf"
NAVY = (20, 30, 80)
MIDDLE = (90, 120, 170)
TABLE_LINES = [(60, y, 420, y) for y in (420, 395, 370, 345)] + [(x, 345, x, 420) for x in (60, 240, 420)]


def letterhead(*, logo_name="", marks=False, watermark=""):
    """White paper with a logo, a border and two colored bands."""
    image = Image.new("RGB", (1240, 1654), "white")
    draw = ImageDraw.Draw(image)
    draw.rectangle((30, 30, 1209, 1623), outline=(30, 60, 140), width=8)
    draw.rectangle((30, 30, 1209, 90), fill=(30, 60, 140))
    draw.rectangle((30, 1560, 1209, 1623), fill=(160, 40, 40))
    draw.ellipse((80, 120, 200, 240), fill=(160, 40, 40))
    draw.polygon([(100, 210), (140, 135), (180, 210)], fill="white")
    if logo_name:
        draw.text((230, 160), logo_name, fill=(30, 60, 140), font=ImageFont.truetype(FONT, 40))
    if watermark:
        draw.text((140, 1180), watermark, fill=(90, 90, 90), font=ImageFont.truetype(FONT, 36))
    if marks:
        # Shaped like a line of characters that no OCR can turn into words.
        for index in range(16):
            x = 300 + index * 34
            draw.line([(x, 1200), (x + 20, 1200)], fill="black", width=5)
            draw.line([(x + 10, 1188), (x + 10, 1214)], fill="black", width=5)
    return image


def table_page(background, number=1):
    body = [(60, 600 - 18 * index, f"Comunicado {number}: o setor de {subject} segue o calendario interno.")
            for index, subject in enumerate(scan_tests.SUBJECTS[:6])]
    cells = [(66, 402, "Produto"), (246, 402, "Valor"), (66, 377, "Caneta"), (246, 377, "12,50"),
             (66, 352, "Papel"), (246, 352, f"25,{number:02d}")]
    return {"scan_image": background, "texts": body + cells, "lines": TABLE_LINES}


def slide_page(color):
    """A presentation slide: full-bleed dark background with white native text."""
    image = Image.new("RGB", (600, 800), color)
    ImageDraw.Draw(image).rectangle((0, 700, 599, 799), fill=(200, 120, 20))
    text = ["Resultados do trimestre para a reuniao geral", "Crescimento em todas as filiais da regiao"]
    return {"scan_image": image, "commands": [
        f"1 1 1 rg BT /F2 22 Tf 50 {600 - 40 * index} Td ({line}) Tj ET" for index, line in enumerate(text)]}


class LetterheadExportTests(scan_tests.ScanExportTests.__bases__[0]):
    setUp = scan_tests.ScanExportTests.setUp
    run_export = scan_tests.ScanExportTests.run_export
    word_text = scan_tests.ScanExportTests.word_text
    excel_text = scan_tests.ScanExportTests.excel_text
    pictures = scan_tests.ScanExportTests.pictures

    def convert_all(self, pages, extension):
        output, code, events = self.run_export(pages, extension)
        self.assertEqual(code, 0, events)
        ocr_pages = next(event["ocrPages"] for event in events if "ocrPages" in event)
        return output, ocr_pages, events[-1]["imagePages"]

    def assert_tables_and_layout(self, pages, numbers):
        word, _, image_pages = self.convert_all(pages, "docx")
        self.assertEqual(image_pages, [])
        self.assertNotIn("mantida como imagem", self.word_text(word))
        tables = Document(word).tables
        self.assertEqual(len(tables), len(numbers))
        for table, number in zip(tables, numbers):
            self.assertEqual([cell.text for cell in table.rows[2].cells], ["Papel", f"25,{number:02d}"])
        excel, _, image_pages = self.convert_all(pages, "xlsx")
        self.assertEqual(image_pages, [])
        _, book = self.excel_text(excel)
        for sheet, number in zip(book.worksheets, numbers):
            self.assertEqual(len(sheet._images), 0)
            self.assertIn("Papel", [value for row in sheet.values for value in row])
        return word

    def pixel(self, pictures, x, y):
        """Color painted at a point of the page by the pictures behind the text."""
        for left, top, width, height, image in pictures:
            if left <= x < left + width and top <= y < top + height:
                value = image.getpixel((int((x - left) / width * image.width), int((y - top) / height * image.height)))
                if value[3] > 200:
                    return value[:3]
        return None

    def test_logo_border_and_bands_keep_tables_text_and_background_without_ocr(self):
        for name in ("", "ACME"):
            with self.subTest(logo=name):
                pages = [table_page(letterhead(logo_name=name))]
                word = self.assert_tables_and_layout(pages, [1])
                _, ocr_pages, _ = self.convert_all(pages, "docx")
                self.assertEqual(ocr_pages, 0, "shapes and a short logo are not a scan to read")
                pictures = self.pictures(word)
                red, green, blue = self.pixel(pictures, 300, 772)  # bottom band
                self.assertTrue(red > 120 and green < 90 and blue < 90, (red, green, blue))

    def test_twenty_pages_of_the_same_letterhead_are_not_recognized(self):
        # Writing inside the picture is read on a scan, not on a template repeated under other texts.
        background = letterhead(logo_name="CONSTRUTORA HORIZONTE LTDA", watermark="MODELO CONTROLADO DA EMPRESA HORIZONTE")
        pages = [table_page(background, number) for number in range(1, 21)]
        word, ocr_pages, image_pages = self.convert_all(pages, "docx")
        self.assertEqual((ocr_pages, image_pages), (0, []))
        self.assertEqual(len(Document(word).tables), 20)
        excel, ocr_pages, image_pages = self.convert_all(pages, "xlsx")
        self.assertEqual((ocr_pages, image_pages), (0, []))

    def test_a_single_page_whose_logo_has_words_keeps_the_normal_layout(self):
        self.assert_tables_and_layout([table_page(letterhead(logo_name="CONSTRUTORA HORIZONTE LTDA"))], [1])

    def test_marks_shaped_like_text_that_ocr_cannot_read_do_not_turn_word_into_a_picture(self):
        pages = [table_page(letterhead(marks=True))]
        word, ocr_pages, image_pages = self.convert_all(pages, "docx")
        self.assertEqual((ocr_pages, image_pages), (1, []))
        self.assertEqual(len(Document(word).tables), 1)
        self.assertNotIn("mantida como imagem", self.word_text(word))
        self.assertIsNotNone(self.pixel(self.pictures(word), 150, 580), "the unread marks stay visible")
        # A sheet has no background to keep them in, so it says so and attaches the page.
        excel, _, image_pages = self.convert_all(pages, "xlsx")
        self.assertEqual(image_pages, [1])
        _, book = self.excel_text(excel)
        self.assertIn("Papel", [value for row in book.worksheets[0].values for value in row])

    def test_dark_slide_keeps_its_whole_background_behind_editable_white_text(self):
        for color in (NAVY, MIDDLE):
            with self.subTest(color=color):
                pages = [slide_page(color)]
                word, ocr_pages, image_pages = self.convert_all(pages, "docx")
                self.assertEqual((ocr_pages, image_pages), (0, []))
                self.assertIn("Resultados do trimestre", self.word_text(word))
                document = Document(word)
                self.assertEqual(len(document.element.xpath("//w:framePr")), 2)
                self.assertTrue(any(color_node.get(qn("w:val")) == "FFFFFF" for color_node in document.element.body.iter(qn("w:color"))))
                pictures = self.pictures(word)
                # No hole behind the white text (baseline at y=600 and 560 of 800) nor elsewhere.
                for point in ((60, 195), (200, 195), (60, 235), (300, 400)):
                    painted = self.pixel(pictures, *point)
                    self.assertIsNotNone(painted, point)
                    self.assertLess(max(abs(a - b) for a, b in zip(painted, color)), 12, (point, painted))
                excel, ocr_pages, image_pages = self.convert_all(pages, "xlsx")
                self.assertEqual((ocr_pages, image_pages), (0, []))


if __name__ == "__main__":
    unittest.main()
