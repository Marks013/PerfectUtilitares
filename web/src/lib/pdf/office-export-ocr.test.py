"""Tests for selectively refreshing a legacy OCR layer before DOCX export."""
from contextlib import ExitStack
import importlib.util
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

import pdfplumber
from docx import Document


def load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


engine = load("office_export_main", "office-export.py")
make_pdf = load("office_export_word_fixture", "office-export-word.test.py").make_pdf
BACKGROUND = "q 600 0 0 800 0 0 cm /Im1 Do Q"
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
        temporary = tempfile.TemporaryDirectory()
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
        scans, legacy = engine.inspect_pdf(source, redo_searchable=True)
        self.assertEqual(scans, [6])
        self.assertEqual(list(legacy), [1])
        self.assertEqual(engine.inspect_pdf(source), ([6], {}))

    def test_promotes_only_pages_where_diacritics_improve_without_changing_content(self):
        source = self.directory / "first.pdf"
        target = self.directory / "redo.pdf"
        make_pdf(source, [sample(LEGACY), sample(LEGACY), sample(LEGACY, visible=True)])
        _, legacy = engine.inspect_pdf(source, redo_searchable=True)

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
        _, legacy = engine.inspect_pdf(source, redo_searchable=True)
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
        _, legacy = engine.inspect_pdf(source, redo_searchable=True)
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


if __name__ == "__main__":
    unittest.main()
