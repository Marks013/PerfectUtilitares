"""Bounded local PDF export. Stdout is a small, content-free JSON protocol."""
import importlib.util
from collections import Counter
from contextlib import ExitStack, closing
from hashlib import sha256
import json
import logging
import os
from pathlib import Path
import re
import subprocess
import sys
from time import monotonic
from types import SimpleNamespace
import unicodedata

import pdfplumber


OCR_BUDGET_SECONDS = 240
OCR_REDO_SECONDS = 90
OCR_REDO_PAGE_LIMIT = 12
# Unexplained ink is counted in cells of this many points; about one short word fills the minimum.
INK_CELL = 4
MIN_INK_CELLS = 12
PORTUGUESE_MARKERS = frozenset({"de", "da", "do", "das", "dos", "com", "que", "para", "uma", "entre", "por", "pela", "pelo", "sobre", "nos", "nas", "sem"})


class ExportError(Exception):
    pass


def emit(**values):
    print(json.dumps(values), flush=True)


def has_scan_background(page, coverage=0.85):
    left, top, right, bottom = page.bbox
    return any(max(0, min(right, image["x1"]) - max(left, image["x0"]))
               * max(0, min(bottom, image["bottom"]) - max(top, image["top"]))
               >= coverage * page.width * page.height for image in page.images)


def without_diacritics(value):
    return "".join(char for char in unicodedata.normalize("NFD", value)
                   if not unicodedata.combining(char))


def text_tokens(page):
    text = without_diacritics((page.extract_text() or "").casefold())
    return Counter(re.findall(r"[^\W_]+", text))


def has_sparse_text(page, chars):
    if len(chars) <= 40:
        return True
    top, bottom = page.bbox[1], page.bbox[3]
    inset = page.height * 0.18
    return len(chars) <= 160 and all(char["bottom"] <= top + inset or
                                     char["top"] >= bottom - inset for char in chars)


def likely_deaccented_portuguese(value):
    if sum(char.isalpha() for char in value) < 160:
        return False
    if any(unicodedata.combining(char) for char in unicodedata.normalize("NFD", value)):
        return False
    markers = Counter(word for word in re.findall(r"[^\W\d_]+", value.casefold()) if word in PORTUGUESE_MARKERS)
    # These are language signals only. They never modify exported text.
    return len(markers) >= 3 and sum(markers.values()) >= 6


def text_render_modes(document, number):
    """Which kinds of text a page has (True means invisible); None when it cannot be told."""
    import pypdfium2 as pdfium
    max_depth = 8
    modes = set()
    with closing(document[number - 1]) as page:
        for count, obj in enumerate(page.get_objects(max_depth=max_depth)):
            if count >= 20_000 or (obj.type == pdfium.raw.FPDF_PAGEOBJ_FORM and obj.level >= max_depth - 1):
                return None
            if obj.type == pdfium.raw.FPDF_PAGEOBJ_TEXT:
                modes.add(pdfium.raw.FPDFTextObj_GetTextRenderMode(obj) == pdfium.raw.FPDF_TEXTRENDERMODE_INVISIBLE)
    return modes


def invisible_text_pages(source, candidates):
    if not candidates:
        return {}
    import pypdfium2 as pdfium  # Same PDFium runtime as the Word exporter.
    try:
        with closing(pdfium.PdfDocument(source)) as doc:
            # If inspection is incomplete, leave the text layer intact.
            return {number: text for number, text in candidates.items() if text_render_modes(doc, number) == {True}}
    except (OSError, ValueError, pdfium.PdfiumError):
        # Inability to prove the text is invisible is not permission to replace it.
        return {}


def unaccounted_ink(source, page):
    """Whether the page's pictures carry marks that no text of the page accounts for."""
    import pypdfium2 as pdfium
    from PIL import ImageDraw

    with closing(pdfium.PdfDocument(source)) as document, closing(document[page.page_number - 1]) as drawn:
        for item in drawn.get_objects(filter=[pdfium.raw.FPDF_PAGEOBJ_TEXT]):
            pdfium.raw.FPDFPageObj_SetIsActive(item, False)
        with closing(drawn.render(scale=1, draw_annots=False)) as bitmap:
            image = bitmap.to_pil().convert("L")
    histogram = image.histogram()
    paper = max(range(256), key=histogram.__getitem__)
    dark = max(100, min(200, paper - 45))
    mask = image.point(lambda value: 255 if value < dark else 0)
    image.close()
    draw = ImageDraw.Draw(mask)
    left, top = page.cropbox[:2]
    for word in page.extract_words(x_tolerance=2, y_tolerance=3):
        # OCR boxes hug the baseline; leave room for accents and descenders.
        margin = max(2, (word["bottom"] - word["top"]) * .3)
        draw.rectangle((word["x0"] - left - 2, word["top"] - top - margin,
                        word["x1"] - left + 2, word["bottom"] - top + margin), fill=0)
    # Scanner edge shadows are not content.
    draw.rectangle((0, 0, mask.width - 1, mask.height - 1), outline=0, width=max(3, max(mask.size) // 100))
    # A cell counts from 3 dark pixels in 16, which leaves isolated specks out.
    with mask, mask.reduce(INK_CELL) as cells:
        return sum(cells.histogram()[48:]) >= MIN_INK_CELLS


def has_unread_scan(source, page):
    """A scan under visible native text (signature footer, stamp) that no text layer covers."""
    if not has_scan_background(page, 0.70):
        return False
    import pypdfium2 as pdfium
    try:
        with closing(pdfium.PdfDocument(source)) as document:
            # An invisible layer means the scan was already recognized; keep it.
            if text_render_modes(document, page.page_number) != {False}:
                return False
        return unaccounted_ink(source, page)
    except (OSError, ValueError, pdfium.PdfiumError):
        return False


def inspect_pdf(source, redo_searchable=False, detect_mixed=False):
    scans = []
    candidates = {}
    mixed = {}
    with pdfplumber.open(source) as pdf:
        if not 1 <= len(pdf.pages) <= 100:
            raise ExportError("PDF_OFFICE_PAGE_LIMIT")
        for page in pdf.pages:
            if page.width <= 0 or page.height <= 0 or page.width * page.height * 4 > 40_000_000:
                raise ExportError("PDF_OFFICE_PAGE_TOO_LARGE")
            if len(page.chars) > 100_000:
                raise ExportError("PDF_OFFICE_PAGE_TOO_COMPLEX")
            chars = [c for c in page.chars if c.get("text", "").strip()]
            if not chars and page.images:
                scans.append(page.page_number)
            elif chars and detect_mixed and (has_sparse_text(page, chars) and has_scan_background(page, 0.50)
                                             or has_unread_scan(source, page)):
                mixed[page.page_number] = text_tokens(page)
            elif (chars and redo_searchable and len(candidates) < OCR_REDO_PAGE_LIMIT
                  and has_scan_background(page)):
                text = page.extract_text() or ""
                if likely_deaccented_portuguese(text):
                    candidates[page.page_number] = text
            page.close()
    return scans, invisible_text_pages(source, candidates), mixed


def recognizable_source(source, target):
    """ocrmypdf refuses signed files and forms: give it a throwaway copy of their pages.

    The uploaded file is only read, so its signature stays as it was.
    """
    import pypdfium2 as pdfium
    try:
        with closing(pdfium.PdfDocument(source)) as original:
            if original.get_formtype() == pdfium.raw.FORMTYPE_NONE and not pdfium.raw.FPDF_GetSignatureCount(original):
                return source
            copy = str(Path(target).with_name("pages-" + Path(target).name))
            with closing(pdfium.PdfDocument.new()) as pages:
                pages.import_pages(original)
                pages.save(copy)
            return copy
    except (OSError, ValueError, pdfium.PdfiumError):
        return source


def run_ocr(source, target, pages, *, redo=False, timeout=OCR_BUDGET_SECONDS):
    source = recognizable_source(source, target)
    try:
        result = subprocess.run([
            "ocrmypdf", "--redo-ocr" if redo else "--skip-text", "--pages", ",".join(map(str, pages)),
            "--output-type", "pdf", "--optimize", "0", "--jobs", "1",
            "--tesseract-timeout", "25" if redo else "45", "--skip-big", "40", "--language", "por+eng",
            source, target,
        ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=timeout,
            env={**os.environ, "OMP_THREAD_LIMIT": "1"})
    except (FileNotFoundError, subprocess.TimeoutExpired):
        raise ExportError("PDF_OFFICE_OCR_FAILED") from None
    if result.returncode or not Path(target).is_file():
        raise ExportError("PDF_OFFICE_OCR_FAILED")


def has_text(page):
    return any(c.get("text", "").strip() for c in page.chars)


def recognize_mixed_pages(source, target, mixed, timeout):
    """Redo OCR on text pages with a scan; return the pages whose scan was not read."""
    if timeout <= 0:
        raise ExportError("PDF_OFFICE_OCR_FAILED")
    run_ocr(source, target, mixed, redo=True, timeout=timeout)
    unread = []
    with pdfplumber.open(target) as pdf:
        for number, original in mixed.items():
            if number > len(pdf.pages):
                raise ExportError("PDF_OFFICE_OCR_PARTIAL")
            page = pdf.pages[number - 1]
            if len(page.chars) > 100_000:
                raise ExportError("PDF_OFFICE_PAGE_TOO_COMPLEX")
            recognized = text_tokens(page)
            page.close()
            if original - recognized or not any(len(word) >= 2 for word in recognized.keys() - original.keys()):
                unread.append(number)
    return unread


def improves_old_ocr(original, candidate):
    candidate = unicodedata.normalize("NFC", candidate)
    if sum(unicodedata.combining(char) != 0 for char in unicodedata.normalize("NFD", candidate)) < 2:
        return False
    # Keep the exact sequence of words, punctuation and values. This rejects
    # competing readings and duplicate layers even when most words match.
    return " ".join(without_diacritics(original).split()) == " ".join(without_diacritics(candidate).split())


def page_artwork_digest(document, index):
    """Compare visible RGB pixels at the Word scan resolution, with no tolerance."""
    with closing(document[index]) as page:
        scale = min(2, 3600 / max(page.get_size()))
        with closing(page.render(scale=scale, draw_annots=True)) as bitmap:
            with bitmap.to_pil().convert("RGB") as image:
                return image.size, sha256(image.tobytes()).digest()


def refresh_word_pages(stack, source, pdf, target, candidates, timeout):
    pages = list(pdf.pages)
    if not candidates or timeout < 5:
        return pages, 0
    import pypdfium2 as pdfium

    try:
        run_ocr(source, target, candidates, redo=True, timeout=min(timeout, OCR_REDO_SECONDS))
        updated = stack.enter_context(pdfplumber.open(target))
        if len(updated.pages) != len(pages):
            return pages, 0
        source_art = stack.enter_context(closing(pdfium.PdfDocument(source)))
        updated_art = stack.enter_context(closing(pdfium.PdfDocument(target)))
    except Exception:
        # Optional OCR must not turn a readable source into a conversion error.
        return pages, 0
    accepted = 0
    for number, old_text in candidates.items():
        original, new = pages[number - 1], updated.pages[number - 1]
        try:
            if (len(new.chars) <= 100_000 and all(abs(a - b) < .5 for a, b in zip(new.bbox, original.bbox))
                    and new.rotation == original.rotation and improves_old_ocr(old_text, new.extract_text() or "")
                    and page_artwork_digest(source_art, number-1) == page_artwork_digest(updated_art, number-1)):
                pages[number - 1] = new
                accepted += 1
            new.close()
        except Exception:
            # A bad page does not break useful OCR on other pages.
            continue
    return pages, accepted


def main():
    import resource

    resource.setrlimit(resource.RLIMIT_AS, (1536 * 1024**2, 1536 * 1024**2))
    resource.setrlimit(resource.RLIMIT_CPU, (480, 485))
    logging.disable(logging.CRITICAL)
    source, output, extension = sys.argv[1:]
    if extension not in ("docx", "xlsx"):
        raise ExportError("PDF_OFFICE_FORMAT_INVALID")
    emit(progress=5)
    scans, legacy, mixed = inspect_pdf(source, redo_searchable=extension == "docx", detect_mixed=True)
    unread, kept = [], []
    started_ocr = monotonic()
    if scans:
        target = str(Path(output).parent / "recognized.pdf")
        try:
            run_ocr(source, target, scans)
            source = target
        except ExportError:
            # With text elsewhere the scans can stay as pictures; otherwise report the failure.
            with pdfplumber.open(source) as pdf:
                if not any(map(has_text, pdf.pages)):
                    raise
        # A blank side or a photo stays as an image; it must never come out silently empty.
        with pdfplumber.open(source) as pdf:
            for number in scans:
                page = pdf.pages[number-1]
                if not has_text(page):
                    unread.append(number)
                page.close()
    if mixed:
        before = source
        target = str(Path(output).parent / "recognized-mixed.pdf")
        try:
            kept = recognize_mixed_pages(source, target, mixed, OCR_BUDGET_SECONDS - (monotonic() - started_ocr))
            source = target
        except ExportError as error:
            # Forms and signed files refuse recognition and their text is already readable: keep those pages.
            if str(error) != "PDF_OFFICE_OCR_FAILED":
                raise
            kept = list(mixed)
    name = "word" if extension == "docx" else "excel"
    spec = importlib.util.spec_from_file_location("office_export_" + name,
                                                 Path(__file__).with_name("office-export-" + name + ".py"))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    with ExitStack() as stack:
        pdf = stack.enter_context(pdfplumber.open(source))
        refreshed = 0
        pages = pdf.pages
        if legacy:
            pages, refreshed = refresh_word_pages(stack, source, pdf, str(Path(output).parent / "refreshed.pdf"),
                                                  legacy, OCR_BUDGET_SECONDS - (monotonic() - started_ocr))
        if kept:
            # Return to the page as it was before the unsuccessful recognition.
            previous = stack.enter_context(pdfplumber.open(before))
            pages = list(pages)
            for number in kept:
                pages[number - 1] = previous.pages[number - 1]
            # An already searchable scan keeps its usual layout instead.
            searchable = invisible_text_pages(before, dict.fromkeys(kept))
            unread += [number for number in kept if number not in searchable]
        if unread and not any(map(has_text, pages)):
            raise ExportError("PDF_OFFICE_OCR_NO_TEXT")
        emit(progress=40, ocrPages=len(scans) + len(mixed) + refreshed)
        pictured = set(unread)
        if extension == "xlsx":
            # Word keeps leftover marks in place; a sheet can only hold them as a picture of the page.
            pictured |= {number for number in {*scans, *mixed} - pictured - set(kept)
                         if unaccounted_ink(source, pages[number - 1])}
        result = getattr(module, "export_" + name)(SimpleNamespace(pages=pages), output, frozenset(pictured))
    if not Path(output).is_file() or Path(output).stat().st_size > 100 * 1024**2:
        raise ExportError("PDF_OFFICE_OUTPUT_TOO_LARGE")
    # The page numbers reach the screen, which warns about them.
    emit(progress=95, imagePages=sorted(pictured), **result)


if __name__ == "__main__":
    try:
        main()
    except ExportError as error:
        emit(error=str(error))
        sys.exit(1)
    except (MemoryError, OSError):
        emit(error="PDF_OFFICE_RESOURCE_LIMIT")
        sys.exit(1)
    except Exception:
        # PDF parser diagnostics may contain uploaded text. Do not log payloads.
        emit(error="PDF_OFFICE_CONVERSION_FAILED")
        sys.exit(1)
