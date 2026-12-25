"""Tests for selectively refreshing a legacy OCR layer before DOCX export."""
from contextlib import ExitStack
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import pdfplumber
from docx import Document
from openpyxl import load_workbook
from PIL import Image


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


engine = load("office_export_main", "office-export.py")
make_pdf = load("office_export_word_fixture", "office-export-word.test.py").make_pdf
BACKGROUND = "q 600 0 0 800 0 0 cm /Im1 Do Q"
FOOTER = "BT /F1 10 Tf 0 Tr 50 30 Td (Arquivo interno) Tj ET"
LEGACY = ["A reuniao com a equipe recebeu uma solicitacao para a revisao em 2026.",
          "A comissao verificou os documentos das filiais para uma nova apuracao.",
          "A decisao foi tomada com informacoes da equipe e de todos os setores."]
FRESH = ["A reunião com a equipe recebeu uma solicitação para a revisão em 2026.",
         "A comissão verificou os documentos das filiais para uma nova apuração.",
         "A decisão foi tomada com informações da equipe e de todos os setores."]


def sample(lines, *, visible=False, background=True):
    return {"backgrounds": [BACKGROUND] if background else [], "commands": [
        f"BT /F1 10 Tf {0 if visible else 3} Tr 50 {750 - 20 * i} Td ({line}) Tj ET"
        for i, line in enumerate(lines)
    ]}


class SelectiveOcrTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(dir=os.environ.get("PERFECT_PDF_TEST_TEMP"))
        self.addCleanup(temporary.cleanup)
        self.directory = Path(temporary.name)

    def test_detects_only_damaged_invisible_ocr_on_scan_pages(self):
        source = self.directory / "mixed.pdf"
        genuine_unicode = [*LEGACY[:2], "Um acento preexistente em página legível."]
        mixed = sample(LEGACY)
        mixed["commands"].append("BT /F1 10 Tf 0 Tr 50 760 Td (Visible header) Tj ET")
        make_pdf(source, [sample(LEGACY), sample(LEGACY, visible=True), sample(FRESH), mixed,
                          sample(genuine_unicode), sample([], background=True), sample(LEGACY, background=False),
                          sample(["An English heading with only boring words and not any foreign character."] * 4)])
        scans, legacy, mixed = engine.inspect_pdf(source, redo_searchable=True)
        self.assertEqual(scans, [6])
        self.assertEqual(list(legacy), [1])
        self.assertEqual(mixed, {})
        self.assertEqual(engine.inspect_pdf(source), ([6], {}, {}))

    def test_promotes_only_pages_where_diacritics_improve_without_changing_content(self):
        source = self.directory / "first.pdf"
        target = self.directory / "redo.pdf"
        make_pdf(source, [sample(LEGACY), sample(LEGACY), sample(LEGACY, visible=True)])
        _, legacy, _ = engine.inspect_pdf(source, redo_searchable=True)

        def fake_ocr(args, **kwargs):
            self.assertIn("--redo-ocr", args)
            self.assertNotIn("--force-ocr", args)
            self.assertEqual(args[args.index("--pages") + 1], "1,2")
            self.assertEqual(args[args.index("--language") + 1], "por+eng")
            self.assertEqual(kwargs["timeout"], engine.OCR_REDO_SECONDS)
            make_pdf(target, [sample(FRESH), sample(LEGACY + FRESH), sample(["Do not replace a digital page"], visible=True)])
            return SimpleNamespace(returncode=0)

        with ExitStack() as stack, patch.object(engine.subprocess, "run", side_effect=fake_ocr) as command:
            original = stack.enter_context(pdfplumber.open(source))
            pages, accepted = engine.refresh_word_pages(stack, str(source), original, str(target), legacy, 240)
            self.assertEqual(accepted, 1)
            self.assertIn("solicitação", pages[0].extract_text())
            self.assertIs(pages[1], original.pages[1])
            self.assertIs(pages[2], original.pages[2])
            command.assert_called_once()

    def test_rejects_changed_numeric_content_empty_text_and_no_diacritic_gain(self):
        old = "\n".join(LEGACY)
        new = "\n".join(FRESH)
        self.assertTrue(engine.improves_old_ocr(old, new))
        self.assertFalse(engine.improves_old_ocr(old, new.replace("2026", "2027")))
        self.assertFalse(engine.improves_old_ocr(old, ""))
        self.assertFalse(engine.improves_old_ocr(old, old))
        self.assertFalse(engine.improves_old_ocr(old, old + "\n" + new))
        self.assertFalse(engine.improves_old_ocr(old, "\n".join(reversed(FRESH))))
        self.assertFalse(engine.improves_old_ocr(old, new.replace("recebeu uma", "não recebeu uma")))
        self.assertFalse(engine.improves_old_ocr(old, new.replace("2026.", "2026?")))
        self.assertTrue(engine.improves_old_ocr(old, new.replace("a equipe", "a  equipe")))

    def test_rejects_refreshed_ocr_when_a_small_visible_image_disappears(self):
        source = self.directory / "with-image.pdf"
        target = self.directory / "without-image.pdf"
        make_pdf(source, [{**sample(LEGACY), "image": True}])
        make_pdf(target, [sample(FRESH)])
        _, legacy, _ = engine.inspect_pdf(source, redo_searchable=True)
        self.assertTrue(engine.improves_old_ocr("\n".join(LEGACY), "\n".join(FRESH)))
        with ExitStack() as stack, patch.object(engine, "run_ocr"):
            original = stack.enter_context(pdfplumber.open(source))
            pages, accepted = engine.refresh_word_pages(stack, str(source), original, str(target), legacy, 240)
            self.assertEqual(accepted, 0)
            self.assertIs(pages[0], original.pages[0])
            self.assertEqual(len(pages[0].images), 2)

    def test_times_out_without_losing_old_text_and_skips_when_budget_is_spent(self):
        source = self.directory / "first.pdf"
        make_pdf(source, [sample(LEGACY)])
        _, legacy, _ = engine.inspect_pdf(source, redo_searchable=True)
        with ExitStack() as stack, patch.object(engine.subprocess, "run", side_effect=subprocess.TimeoutExpired("ocrmypdf", 10)) as command:
            original = stack.enter_context(pdfplumber.open(source))
            target = str(self.directory / "redo.pdf")
            self.assertEqual(engine.refresh_word_pages(stack, str(source), original, target, legacy, 10), (original.pages, 0))
            self.assertEqual(command.call_args.kwargs["timeout"], 10)
            self.assertEqual(engine.refresh_word_pages(stack, str(source), original, target, legacy, 1), (original.pages, 0))
            command.assert_called_once()

    def test_main_delivers_refreshed_editable_docx_without_ocr_on_digital_page(self):
        source, output = self.directory / "source.pdf", self.directory / "result.docx"
        make_pdf(source, [sample(LEGACY), sample(["DIGITAL PAYLOAD 123"], visible=True, background=False)])

        def fake_ocr(args, **_):
            self.assertEqual(args[args.index("--pages") + 1], "1")
            make_pdf(Path(args[-1]), [sample(FRESH), sample(["NOT THE ORIGINAL"], visible=True, background=False)])
            return SimpleNamespace(returncode=0)

        captured = io.StringIO()
        # The worker's resource limits are Linux-only; prove Python orchestration on Windows too.
        limit_runtime = SimpleNamespace(setrlimit=lambda *_: None, RLIMIT_AS=0, RLIMIT_CPU=1)
        command = Mock(side_effect=fake_ocr)
        mocked_ocr = SimpleNamespace(run=command, DEVNULL=subprocess.DEVNULL, TimeoutExpired=subprocess.TimeoutExpired)
        with patch.dict(sys.modules, resource=limit_runtime), patch.object(sys, "argv", ["office-export.py", str(source), str(output), "docx"]), \
                patch.object(sys, "stdout", captured), patch.object(engine.logging, "disable"), \
                patch.object(engine, "subprocess", mocked_ocr):
            engine.main()
        command.assert_called_once()
        events = [json.loads(line) for line in captured.getvalue().splitlines()]
        self.assertEqual(events[1], {"progress": 40, "ocrPages": 1})
        body = "".join(text.text or "" for text in Document(output).element.body.xpath(".//w:t"))
        self.assertIn("solicitação", body)
        self.assertIn("DIGITAL PAYLOAD 123", body)
        self.assertNotIn("NOT THE ORIGINAL", body)

    def test_exports_scanned_body_with_and_without_visible_footer(self):
        source, output = self.directory / "scan.pdf", self.directory / "result.xlsx"
        footer = "BT /F1 10 Tf 0 Tr 50 30 Td (Arquivo interno) Tj ET"
        pure_scan = sample([])
        mixed_scan = {**sample([]), "commands": [footer]}
        recognized_scan = sample(["Inventario por loja"])
        recognized_mixed = sample(["Balanco consolidado mensal"])
        recognized_mixed["commands"].append(footer)
        make_pdf(source, [pure_scan, mixed_scan])

        def fake_ocr(args, **_):
            pages = args[args.index("--pages") + 1]
            if "--skip-text" in args:
                self.assertEqual(pages, "1")
                make_pdf(Path(args[-1]), [recognized_scan, mixed_scan])
            else:
                self.assertIn("--redo-ocr", args)
                self.assertEqual(pages, "2")
                make_pdf(Path(args[-1]), [recognized_scan, recognized_mixed])
            return SimpleNamespace(returncode=0)

        captured = io.StringIO()
        limit_runtime = SimpleNamespace(setrlimit=lambda *_: None, RLIMIT_AS=0, RLIMIT_CPU=1)
        with patch.dict(sys.modules, resource=limit_runtime), patch.object(sys, "argv", ["office-export.py", str(source), str(output), "xlsx"]), \
                patch.object(sys, "stdout", captured), patch.object(engine.logging, "disable"), \
                patch.object(engine.subprocess, "run", side_effect=fake_ocr) as command:
            engine.main()
        self.assertEqual(command.call_count, 2)
        events = [json.loads(line) for line in captured.getvalue().splitlines()]
        self.assertIn({"progress": 40, "ocrPages": 2}, events)
        workbook = load_workbook(output)
        try:
            cells = [" ".join(str(value) for row in sheet.values for value in row if value is not None)
                     for sheet in workbook.worksheets]
            self.assertIn("Inventario por loja", cells[0])
            self.assertIn("Balanco consolidado mensal", cells[1])
            self.assertIn("Arquivo interno", cells[1])
        finally:
            workbook.close()

    def test_reports_a_mixed_page_whose_scan_was_not_read(self):
        source, target = self.directory / "scan.pdf", self.directory / "recognized.pdf"
        make_pdf(source, [{**sample([]), "commands": [FOOTER]}])
        _, _, mixed = engine.inspect_pdf(source, detect_mixed=True)
        self.assertEqual(list(mixed), [1])
        for result in ({**sample([]), "commands": [FOOTER]}, sample(["Balanco consolidado mensal"])):
            with self.subTest(result=result), patch.object(engine, "run_ocr"):
                make_pdf(target, [result])
                self.assertEqual(engine.recognize_mixed_pages(source, target, mixed, 30), [1])
        with patch.object(engine, "run_ocr"):
            make_pdf(target, [])
            with self.assertRaisesRegex(engine.ExportError, "PDF_OFFICE_OCR_PARTIAL"):
                engine.recognize_mixed_pages(source, target, mixed, 30)

    def run_main(self, pages, extension, recognized=None, redo_exit=0):
        """Run the whole export with an OCR stub; `recognized` maps page number to its OCR result."""
        source, output = self.directory / "source.pdf", self.directory / ("result." + extension)
        make_pdf(source, pages)
        current = list(pages)

        def fake_ocr(args, **_):
            if redo_exit and "--redo-ocr" in args:
                return SimpleNamespace(returncode=redo_exit)
            for number in map(int, args[args.index("--pages") + 1].split(",")):
                current[number - 1] = (recognized or {}).get(number, current[number - 1])
            make_pdf(Path(args[-1]), current)
            return SimpleNamespace(returncode=0)

        captured = io.StringIO()
        limit_runtime = SimpleNamespace(setrlimit=lambda *_: None, RLIMIT_AS=0, RLIMIT_CPU=1)
        with patch.dict(sys.modules, resource=limit_runtime), patch.object(sys, "argv", ["office-export.py", str(source), str(output), extension]), \
                patch.object(sys, "stdout", captured), patch.object(engine.logging, "disable"), \
                patch.object(engine.subprocess, "run", side_effect=fake_ocr) as command:
            # Font measurement also shells out; keep it away from the OCR stub.
            command.side_effect = lambda args, **options: fake_ocr(args, **options) if args[0] == "ocrmypdf" \
                else SimpleNamespace(stdout="", returncode=1)
            engine.main()
        self.events = [json.loads(line) for line in captured.getvalue().splitlines()]
        return output

    def test_word_recognizes_a_scanned_page_that_has_a_native_footer(self):
        recognized = sample(["Balanco consolidado mensal"])
        recognized["commands"].append(FOOTER)
        output = self.run_main([{**sample([]), "commands": [FOOTER]}], "docx", {1: recognized})
        body = "".join(text.text or "" for text in Document(output).element.body.xpath(".//w:t"))
        self.assertIn("Balanco consolidado mensal", body)
        self.assertEqual(body.count("Arquivo interno"), 1)

    def test_an_unreadable_page_is_kept_as_an_image_beside_the_other_pages(self):
        pages = [sample(["DIGITAL PAYLOAD 123"], visible=True, background=False),
                 sample([]), {**sample([]), "commands": [FOOTER]}]
        word = Document(self.run_main(pages, "docx"))
        body = "".join(text.text or "" for text in word.element.body.xpath(".//w:t"))
        self.assertIn("DIGITAL PAYLOAD 123", body)
        self.assertEqual(body.count("Arquivo interno"), 1)
        self.assertEqual(len(word.sections), 3)
        # One full-page picture for the blank scan and one for the unread footer page.
        self.assertEqual(len(word.element.xpath("//wp:anchor[@behindDoc='1']")), 2)
        # Each of them says so on the page itself.
        self.assertEqual(body.count("mantida como imagem"), 2)
        self.assertEqual(self.events[-1]["imagePages"], [2, 3])
        workbook = load_workbook(self.run_main(pages, "xlsx"))
        self.assertEqual(self.events[-1]["imagePages"], [2, 3])
        try:
            sheets = workbook.worksheets
            self.assertEqual([len(sheet._images) for sheet in sheets], [0, 1, 1])
            self.assertIn("mantida como imagem", sheets[1]["A1"].value)
            values = [value for row in sheets[2].values for value in row]
            self.assertIn("Arquivo interno", values)
        finally:
            workbook.close()

    def test_a_refused_recognition_of_a_mixed_page_keeps_it_as_image_instead_of_failing(self):
        # ocrmypdf refuses fillable forms and signed files; their text is already readable.
        pages = [sample(["DIGITAL PAYLOAD 123"], visible=True, background=False),
                 {**sample([]), "commands": [FOOTER]}]
        word = Document(self.run_main(pages, "docx", redo_exit=2))
        body = "".join(text.text or "" for text in word.element.body.xpath(".//w:t"))
        self.assertIn("DIGITAL PAYLOAD 123", body)
        self.assertEqual(body.count("Arquivo interno"), 1)
        self.assertEqual(len(word.element.xpath("//wp:anchor[@behindDoc='1']")), 1)

    def test_fails_only_when_no_page_yields_any_text(self):
        for extension in ("docx", "xlsx"):
            with self.subTest(extension=extension), self.assertRaisesRegex(engine.ExportError, "PDF_OFFICE_OCR_NO_TEXT"):
                self.run_main([sample([]), sample([])], extension)

    def test_a_searchable_scan_with_little_text_keeps_its_normal_layout(self):
        page = {**sample(["Recibo 42"], background=False), "scan_image": Image.new("RGB", (600, 800), "white")}
        word = Document(self.run_main([page], "docx"))
        self.assertIn("Recibo 42", "".join(t.text or "" for t in word.element.body.xpath(".//w:t")))
        self.assertFalse(word.element.xpath("//wp:anchor[@behindDoc='1']"))

if __name__ == "__main__":
    unittest.main()
