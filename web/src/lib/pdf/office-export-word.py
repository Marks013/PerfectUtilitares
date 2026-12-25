"""Reconstruct editable Word blocks from PDF geometry, without remote services."""
import io
import re
import subprocess
import unicodedata
from functools import lru_cache
from statistics import median

import pypdfium2 as pdfium
from PIL import Image, ImageDraw, ImageFont

from docx import Document
from docx.enum.section import WD_SECTION_START
from docx.enum.table import WD_ROW_HEIGHT_RULE, WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH, WD_COLOR_INDEX
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Pt, RGBColor


def clean(text):
    return unicodedata.normalize("NFC", re.sub(r"[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]", "", text))


def inside(obj, box):
    x = (obj["x0"] + obj["x1"]) / 2
    y = (obj["top"] + obj["bottom"]) / 2
    return box[0] <= x <= box[2] and box[1] <= y <= box[3]


@lru_cache(maxsize=64)
def measured_font(family, bold, italic):
    pattern = family + (":style=Bold Italic" if bold and italic else ":style=Bold" if bold else ":style=Italic" if italic else "")
    try:
        result = subprocess.run(["fc-match", "-f", "%{file}", "--", pattern], capture_output=True, text=True, timeout=5, check=True)
        return ImageFont.truetype(result.stdout.strip(), 1000)
    except (OSError, subprocess.SubprocessError):
        # Font measurement is an optional fit improvement, not a content requirement.
        return None


def font_run(paragraph, text, chars, scale=1):
    run = paragraph.add_run(clean(text))
    if not chars:
        return run
    char = chars[0]
    font = re.sub(r"^[A-Z]{6}\+", "", char.get("fontname", "Arial"))
    lowered = font.lower()
    run.bold = any(v in lowered for v in ("bold", "black", "semibold"))
    run.italic = any(v in lowered for v in ("italic", "oblique"))
    family = re.sub(r"[-,](Bold|Italic|Oblique|Regular|Roman|MT).*", "", font, flags=re.I)
    if family.startswith("___WRD_EMBED_SUB_"):
        family = "Arial"
    run.font.name = {
        "Helvetica": "Arial", "Calibri": "Arial", "ArialMT": "Arial",
        "Times": "Times New Roman", "TimesNewRomanPS": "Times New Roman",
        "TimesNewRomanPSMT": "Times New Roman", "Courier": "Courier New",
    }.get(family, family)
    run.font.size = Pt(max(3, min(144, float(char.get("size", 11)) * scale)))
    if chars and text.strip():
        source_width = max(c["x1"] for c in chars)-min(c["x0"] for c in chars)
        font_metrics = measured_font(run.font.name, bool(run.bold), bool(run.italic))
        natural_width = font_metrics.getlength(clean(text).strip()) / 1000 * run.font.size.pt if font_metrics else 0
        if natural_width > 0:
            stretch = OxmlElement("w:w")
            stretch.set(qn("w:val"), str(max(10, min(300, round(source_width*scale/natural_width*100)))))
            run._r.get_or_add_rPr().append(stretch)
    color = char.get("non_stroking_color")
    if isinstance(color, (int, float)):
        color = (color, color, color)
    if isinstance(color, (list, tuple)) and len(color) in (1, 3, 4):
        if len(color) == 1:
            color = color * 3
        elif len(color) == 4:
            c, m, y, k = color
            color = ((1-c)*(1-k), (1-m)*(1-k), (1-y)*(1-k))
        run.font.color.rgb = RGBColor(*(max(0, min(255, round(v * 255))) for v in color))
    return run


def write_words(paragraph, words, scale, continuation=False):
    previous = None
    for word in words:
        if previous is not None:
            gap = word["x0"] - previous["x1"]
            size = min(word["size"], previous["size"])
            # extract_words separates color/font/size changes even inside one word.
            # Geometric gaps distinguish a real boundary from a split styled word.
            if gap > max(.2, size * .08):
                font_run(paragraph, " " * min(12, max(1, round(gap / (size * .26)))), [], scale).font.size = Pt(size * scale)
        elif continuation:
            font_run(paragraph, " ", [], scale).font.size = Pt(word["size"] * scale)
        font_run(paragraph, word["text"], word["chars"], scale)
        previous = word


def text_lines(page, excluded):
    # Filter characters before word grouping. A word may cross a table boundary,
    # and a table's bounding rectangle may contain genuine holes.
    if excluded:
        page = page.filter(lambda char: char.get("object_type") != "char" or not any(inside(char, box) for box in excluded))
    words = page.extract_words(x_tolerance=2, y_tolerance=3, return_chars=True,
                               extra_attrs=["fontname", "size"])
    rows = []
    for word in sorted(words, key=lambda w: (round(w["top"] / 3), w["x0"])):
        match = next((row for row in reversed(rows[-3:])
                      if abs(row["top"] - word["top"]) <= max(3, word["size"] * .25)), None)
        if match is None:
            match = {"kind": "text", "top": word["top"], "bottom": word["bottom"],
                     "x0": word["x0"], "x1": word["x1"], "words": []}
            rows.append(match)
        match["words"].append(word)
        match["bottom"] = max(match["bottom"], word["bottom"])
        match["x0"] = min(match["x0"], word["x0"])
        match["x1"] = max(match["x1"], word["x1"])
    # A large horizontal gap is a column boundary, not a string of spaces.
    lines = []
    for row in rows:
        group = []
        for word in sorted(row["words"], key=lambda w: w["x0"]):
            if group and word["x0"] - group[-1]["x1"] > max(24, word["size"] * 3):
                lines.append({**row, "words": group, "x0": group[0]["x0"], "x1": group[-1]["x1"]})
                group = []
            group.append(word)
        if group:
            lines.append({**row, "words": group, "x0": group[0]["x0"], "x1": group[-1]["x1"]})
    return lines


def find_tables(page, scanned=False):
    tables = [t for t in page.find_tables() if len(t.rows) >= 2 and len(t.columns) >= 2]
    if tables:
        return tables
    # Only accept borderless grids with repeated numeric data. Prose columns
    # otherwise frequently masquerade as tables.
    candidates = page.find_tables({"vertical_strategy": "text", "horizontal_strategy": "text",
                                   "min_words_vertical": 3, "intersection_tolerance": 5})
    for table in candidates:
        rows = [r for r in table.extract() if any(r)]
        values = [v for r in rows for v in r if v and v.strip()]
        numeric = [v.strip() for v in values if re.fullmatch(r"(?:R\$\s*)?[-+]?\d[\d., ]*%?", v.strip())]
        # Repeated prose often contains the same year on every OCR line.
        # A repeated number alone is not sufficient evidence for a scanned grid.
        if (len(rows) >= 3 and len(table.columns) >= 2 and len(numeric) >= max(3, len(rows)-1)
                and len(values) >= len(rows) * 2 and (not scanned or len(set(numeric)) >= 2)):
            table._office_borderless = True
            tables.append(table)
    return tables


def put_table(parent, event, page, scale, page_image=None):
    source = event["table"]
    rows = source.rows
    xs = sorted({round(c[0], 2) for c in source.cells} | {round(c[2], 2) for c in source.cells})
    ys = sorted({round(c[1], 2) for c in source.cells} | {round(c[3], 2) for c in source.cells})
    table = parent.add_table(rows=len(ys)-1, cols=len(xs)-1)
    table.alignment = WD_TABLE_ALIGNMENT.LEFT
    table.autofit = False
    table.style = "Normal Table" if getattr(source, "_office_borderless", False) else "Table Grid"
    indent = OxmlElement("w:tblInd")
    indent.set(qn("w:w"), "0")
    indent.set(qn("w:type"), "dxa")
    table._tbl.tblPr.append(indent)
    margins = OxmlElement("w:tblCellMar")
    for side in ("top", "left", "bottom", "right"):
        node = OxmlElement("w:" + side)
        node.set(qn("w:w"), "0")
        node.set(qn("w:type"), "dxa")
        margins.append(node)
    table._tbl.tblPr.append(margins)
    for i, col in enumerate(table.columns):
        col.width = Pt((xs[i+1]-xs[i]) * scale)
    for row_index, row in enumerate(table.rows):
        row.height = Pt((ys[row_index+1]-ys[row_index]) * scale)
        row.height_rule = WD_ROW_HEIGHT_RULE.EXACTLY
        for column_index, cell in enumerate(row.cells):
            cell.width = Pt((xs[column_index+1]-xs[column_index]) * scale)
            # Preserve narrow PDF rows rather than imposing Word's default
            # 11-point empty paragraphs on every blank cell.
            cell.paragraphs[0].paragraph_format.space_after = Pt(0)
            cell.paragraphs[0].paragraph_format.line_spacing = 1
            cell.paragraphs[0].add_run().font.size = Pt(1)
    used = set()
    for box in source.cells:
        r0, r1 = ys.index(round(box[1], 2)), ys.index(round(box[3], 2))
        c0, c1 = xs.index(round(box[0], 2)), xs.index(round(box[2], 2))
        if (r0, c0) in used:
            continue
        cell = table.cell(r0, c0)
        if r1-r0 > 1 or c1-c0 > 1:
            cell = cell.merge(table.cell(r1-1, c1-1))
        # Merging cells concatenates their empty paragraphs; remove those before
        # filling the single PDF cell so they do not inflate the table height.
        for empty in list(cell.paragraphs)[1:]:
            if not empty.text:
                empty._p.getparent().remove(empty._p)
        used.update((r, c) for r in range(r0, r1) for c in range(c0, c1))
        backgrounds = [rect for rect in page.rects if rect.get("fill")
                       and rect["x0"] <= box[0]+1 and rect["x1"] >= box[2]-1
                       and rect["top"] <= box[1]+1 and rect["bottom"] >= box[3]-1]
        if backgrounds:
            background = min(backgrounds, key=lambda rect: rect["width"]*rect["height"])
            color = background.get("non_stroking_color")
            if isinstance(color, (tuple, list)) and len(color) == 3:
                shading = OxmlElement("w:shd")
                shading.set(qn("w:fill"), "".join(f"{max(0, min(255, round(v*255))):02X}" for v in color))
                cell._tc.get_or_add_tcPr().append(shading)
        cropped = page.filter(lambda obj: obj.get("object_type") != "char" or inside(obj, box))
        lines = text_lines(cropped, [])
        for index, line in enumerate(sorted(lines, key=lambda v: (v["top"], v["x0"]))):
            p = cell.paragraphs[0] if index == 0 else cell.add_paragraph()
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.line_spacing = Pt(max(w["size"] for w in line["words"]) * scale)
            if abs((line["x0"]+line["x1"])-(box[0]+box[2])) < 4:
                p.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.CENTER
            elif box[2]-line["x1"] < 3 and line["x0"]-box[0] > 5:
                p.paragraph_format.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            write_words(p, line["words"], scale)
        if page_image is not None:
            for image in page.images:
                if is_scanned_background(page, image) or not contains_box(box, (image["x0"], image["top"], image["x1"], image["bottom"])):
                    continue
                image_box = (max(box[0], image["x0"]), max(box[1], image["top"]),
                             min(box[2], image["x1"]), min(box[3], image["bottom"]))
                if image_box[2]-image_box[0] <= 3 or image_box[3]-image_box[1] <= 3:
                    continue
                stream = io.BytesIO()
                region = page_image.crop(tuple(round((v-page.bbox[i % 2])*2) for i, v in enumerate(image_box)))
                region.save(stream, format="PNG")
                region.close()
                stream.seek(0)
                paragraph = cell.paragraphs[0] if not lines else cell.add_paragraph()
                paragraph.paragraph_format.line_spacing = Pt((image_box[3]-image_box[1])*scale)
                paragraph.paragraph_format.space_after = Pt(0)
                paragraph.add_run().add_picture(stream, width=Pt((image_box[2]-image_box[0])*scale), height=Pt((image_box[3]-image_box[1])*scale))
    if rows:
        header_chars = [c for c in page.chars if inside(c, (source.bbox[0], ys[0], source.bbox[2], ys[1]))]
        if header_chars and sum("bold" in c.get("fontname", "").lower() for c in header_chars) > len(header_chars)/2:
            repeat = OxmlElement("w:tblHeader")
            table.rows[0]._tr.get_or_add_trPr().append(repeat)
    return table


def position_paragraph(paragraph, box, page, scale):
    """Use editable Word frames for content beside tables or over artwork."""
    frame = OxmlElement("w:framePr")
    values = {"hAnchor": "page", "vAnchor": "page", "wrap": "none",
              "x": str(round((box[0]-page.bbox[0])*scale*20)),
              "y": str(round((box[1]-page.bbox[1])*scale*20)),
              "w": str(round((box[2]-box[0])*scale*20)),
              "hRule": "auto"}
    for name, value in values.items():
        frame.set(qn("w:" + name), value)
    paragraph._p.get_or_add_pPr().append(frame)
    paragraph.paragraph_format.space_before = Pt(0)
    paragraph.paragraph_format.space_after = Pt(0)
    paragraph.paragraph_format.line_spacing = 1


def positioned_text(document, lines, page, scale):
    for line in lines:
        p = document.add_paragraph()
        # Small allowance absorbs font substitution without moving the frame.
        width = min(page.bbox[2], line["x1"] + max(12, (line["x1"]-line["x0"])*.08))
        position_paragraph(p, (line["x0"], line["top"], width, line["bottom"]), page, scale)
        p.paragraph_format.line_spacing = Pt(max(w["size"] for w in line["words"]) * scale)
        write_words(p, line["words"], scale)


def artwork_image(page, annotations=False, images_only=False):
    """Render graphics without native text, for backgrounds and table images."""
    stream = page.pdf.stream
    offset = stream.tell()
    stream.seek(0)
    source = pdfium.PdfDocument(stream)
    try:
        pdf_page = source[page.page_number-1]
        try:
            hidden = [pdfium.raw.FPDF_PAGEOBJ_TEXT] + ([pdfium.raw.FPDF_PAGEOBJ_PATH] if images_only else [])
            for obj in pdf_page.get_objects(filter=hidden):
                if not pdfium.raw.FPDFPageObj_SetIsActive(obj, False):
                    raise RuntimeError("Cannot separate artwork from text")
            bitmap = pdf_page.render(scale=2, draw_annots=annotations)
            try:
                image = bitmap.to_pil().copy()
            finally:
                bitmap.close()
        finally:
            pdf_page.close()
    finally:
        source.close()
        stream.seek(offset)
    return image


def positioned_picture(document, image, box, page, scale, image_format="PNG"):
    data = io.BytesIO()
    image.save(data, format=image_format)
    data.seek(0)
    paragraph = document.add_paragraph()
    paragraph.paragraph_format.space_after = Pt(0)
    paragraph.paragraph_format.line_spacing = Pt(1)
    inline = paragraph.add_run().add_picture(
        data, width=Pt((box[2]-box[0])*scale), height=Pt((box[3]-box[1])*scale),
    )._inline
    anchor = OxmlElement("wp:anchor")
    for key, value in {"distT":"0", "distB":"0", "distL":"0", "distR":"0", "simplePos":"0", "relativeHeight":"0", "behindDoc":"1", "locked":"0", "layoutInCell":"1", "allowOverlap":"1"}.items():
        anchor.set(key, value)
    simple = OxmlElement("wp:simplePos")
    simple.set("x", "0")
    simple.set("y", "0")
    anchor.append(simple)
    for axis, coordinate in zip(("H", "V"), (box[0]-page.bbox[0], box[1]-page.bbox[1])):
        pos = OxmlElement("wp:position" + axis)
        pos.set("relativeFrom", "page")
        value = OxmlElement("wp:posOffset")
        value.text = str(Pt(coordinate*scale))
        pos.append(value)
        anchor.append(pos)
    anchor.append(inline.extent)
    anchor.append(OxmlElement("wp:wrapNone"))
    for child in list(inline):
        anchor.append(child)
    inline.getparent().replace(inline, anchor)


def artwork_background(document, page, scale, **options):
    """Render artwork alone, retaining native PDF text as editable Word frames."""
    with artwork_image(page, **options) as image:
        positioned_picture(document, image, page.bbox, page, scale)


def position_picture_regions(document, image, page, boxes, scale):
    x_scale, y_scale = image.width / page.width, image.height / page.height
    for box in boxes:
        region = tuple(round((v-page.bbox[i % 2])*(x_scale, y_scale)[i % 2]) for i, v in enumerate(box))
        with image.crop(region) as picture:
            positioned_picture(document, picture, box, page, scale)


def erase_specks(mask, cell):
    """Erase isolated dots, which would otherwise chain distant rows into page-wide marks."""
    with mask.reduce(cell) as small:
        width = small.width
        pending = {(index % width, index // width) for index, value in enumerate(small.tobytes()) if value}
    draw = ImageDraw.Draw(mask)
    while pending:
        found = [pending.pop()]
        for x, y in found:
            for near in ((x+dx, y+dy) for dx in (-1, 0, 1) for dy in (-1, 0, 1)):
                if near in pending:
                    pending.remove(near)
                    found.append(near)
        columns, rows = zip(*found)
        if max(columns)-min(columns) < 2 and max(rows)-min(rows) < 2:
            draw.rectangle((min(columns)*cell, min(rows)*cell, (max(columns)+1)*cell-1, (max(rows)+1)*cell-1), fill=0)


def scan_ink_regions(image, page, lines, emitted):
    """Keep every raster mark that the recognized text does not account for on a scan.

    A few localized marks (stamps, signatures) become pictures of their own. Anything
    larger or more numerous is kept as one transparent layer, so nothing disappears.
    """
    left, top, right, bottom = page.bbox
    x_scale, y_scale = image.width / (right-left), image.height / (bottom-top)
    def to_pixels(box):
        return tuple(round((v-(left, top)[i % 2])*(x_scale, y_scale)[i % 2]) for i, v in enumerate(box))
    gray = image.convert("L")
    histogram = gray.histogram()
    paper = max(range(256), key=histogram.__getitem__)
    dark = max(100, min(200, paper - 45))
    mask = gray.point(lambda p: 255 if p < dark else 0)
    # The faintest values are paper grain; they would only bloat the picture.
    alpha = gray.point(lambda p: 0 if (dark+35-p)*4 < 48 else min(255, (dark+35-p)*4))
    gray.close()
    excluded = list(emitted)
    for line in lines:
        # OCR boxes hug the baseline; leave room for accents and descenders.
        margin = max(2, (line["bottom"]-line["top"])*.3)
        excluded.append((line["x0"]-2, line["top"]-margin, line["x1"]+2, line["bottom"]+margin))
    for target in (mask, alpha):
        draw = ImageDraw.Draw(target)
        # Hide editable body text and artwork already emitted as separate images.
        for box in excluded:
            draw.rectangle(to_pixels(box), fill=0)
        draw.rectangle((0, 0, image.width-1, image.height-1), outline=0, width=max(2, round(x_scale * 3)))
    erase_specks(mask, max(2, round(2*x_scale)))
    with mask.resize((1, image.height), Image.Resampling.BOX) as projection:
        rows = [y for y, ink in enumerate(projection.tobytes()) if ink]
    bands = []
    for row in rows:
        if bands and row-bands[-1][1] <= max(4, round(4*y_scale)):
            bands[-1][1] = row
        else:
            bands.append([row, row])
    marks = []
    localized = True
    for start, end in bands:
        with mask.crop((0, start, image.width, end+1)) as band:
            crop = band.getbbox()
            if not crop:
                continue
            x0, y0, x1, y1 = crop
            width, height = (x1-x0) / x_scale, (y1-y0) / y_scale
            # Exclude only dust and ruling lines.
            if width < 4 or height < 5 or band.histogram()[-1] < 32:
                continue
            localized = localized and height <= page.height*.24 and width <= page.width*.96
            marks.append((x0, start+y0, x1, start+y1))
    mask.close()
    if marks and (len(marks) > 8 or not localized):
        lefts, tops, rights, bottoms = zip(*marks)
        marks = [(min(lefts), min(tops), max(rights), max(bottoms))]
    for x0, y0, x1, y1 in marks:
        region = (max(0, x0-2), max(0, y0-2), min(image.width, x1+2), min(image.height, y1+2))
        with image.crop(region) as cropped, alpha.crop(region) as transparency:
            # Blank what is transparent anyway, so large layers stay small.
            picture = Image.new("RGBA", cropped.size, (255, 255, 255, 0))
            with transparency.point(lambda a: 255 if a else 0) as visible:
                picture.paste(cropped.convert("RGB"), mask=visible)
            picture.putalpha(transparency)
        pixels = tuple(v/(x_scale, y_scale)[i % 2]+(left, top)[i % 2] for i, v in enumerate(region))
        yield picture, pixels
    alpha.close()


def positioned_scan_images(document, page, boxes, lines, scale, exclusions=()):
    # Keep separate visual elements such as stamps in their original positions.
    # Recover localized ink that is part of the scan; never reinsert the full page.
    # Keep the additional scan render bounded on poster/oversized media boxes.
    resolution = min(144, max(1, int(3600*72 / max(page.width, page.height))))
    with page.to_image(resolution=resolution).original as image:
        position_picture_regions(document, image, page, boxes, scale)
        for picture, box in scan_ink_regions(image, page, lines, [*boxes, *exclusions]):
            with picture:
                positioned_picture(document, picture, box, page, scale)


def contains_box(outer, inner):
    return outer[0] <= inner[0] and outer[1] <= inner[1] and outer[2] >= inner[2] and outer[3] >= inner[3]


def is_scanned_background(page, image):
    return (image["x1"]-image["x0"])*(image["bottom"]-image["top"]) > page.width*page.height*.7 and bool(page.chars)


def graphics(page, tables):
    boxes = []
    for image in page.images:
        box = (image["x0"], image["top"], image["x1"], image["bottom"])
        if is_scanned_background(page, image):
            # Scanned background is replaced by editable OCR text, not duplicated.
            continue
        if box[2]-box[0] > 3 and box[3]-box[1] > 3:
            boxes.append(box)
    # Preserve vector artwork as image regions; table rules remain editable.
    for curve in page.curves:
        if curve["width"] > 8 and curve["height"] > 8 and not any(inside(curve, t.bbox) for t in tables):
            boxes.append((curve["x0"], curve["top"], curve["x1"], curve["bottom"]))
    # Pen trails may be encoded as successive move/line instructions, not curves.
    # Horizontal form rules and vertical column rules remain excluded.
    for line in page.lines:
        if line["width"] > 3 and line["height"] > 3 and not any(inside(line, t.bbox) for t in tables):
            boxes.append((line["x0"]-1, line["top"]-1, line["x1"]+1, line["bottom"]+1))
    merged = []
    for box in boxes:
        matches = [b for b in merged if not (box[2] < b[0]-2 or box[0] > b[2]+2 or box[3] < b[1]-2 or box[1] > b[3]+2)]
        for b in matches:
            merged.remove(b)
            box = (min(box[0], b[0]), min(box[1], b[1]), max(box[2], b[2]), max(box[3], b[3]))
        merged.append(box)
    return merged


def emit(parent, events, page, left, right, scale, page_image, cell_image=None):
    previous = None
    paragraph = None
    for event in sorted(events, key=lambda e: (round(e["top"] / 3), e["x0"])):
        gap = max(0, event["top"] - (previous["bottom"] if previous else page.bbox[1]))
        if event["kind"] == "table":
            if previous and gap > 0:
                spacer = parent.add_paragraph()
                spacer.paragraph_format.space_after = Pt(0)
                spacer.paragraph_format.line_spacing = Pt(max(1, gap * scale))
                spacer.add_run().font.size = Pt(1)
            put_table(parent, event, page, scale, cell_image)
            paragraph = None
        elif event["kind"] == "image":
            p = parent.add_paragraph()
            p.paragraph_format.space_after = Pt(0)
            p.paragraph_format.space_before = Pt(gap * scale if previous else 0)
            p.paragraph_format.left_indent = Pt(max(0, event["x0"]-left)*scale)
            stream = io.BytesIO()
            page_image.crop((round((event["x0"]-page.bbox[0])*2), round((event["top"]-page.bbox[1])*2),
                             round((event["x1"]-page.bbox[0])*2), round((event["bottom"]-page.bbox[1])*2))).save(stream, format="PNG")
            stream.seek(0)
            p.add_run().add_picture(stream, width=Pt((event["x1"]-event["x0"])*scale))
            paragraph = None
        else:
            size = median(w["size"] for w in event["words"])
            join = (paragraph is not None and previous and previous["kind"] == "text"
                    and gap <= size*.6 and abs(event["x0"]-previous["x0"]) < size
                    and abs(size-median(w["size"] for w in previous["words"])) < 1
                    and previous["x1"] > right-size*4)
            if not join:
                paragraph = parent.add_paragraph()
                fmt = paragraph.paragraph_format
                fmt.space_before = Pt(gap*scale if previous else 0)
                fmt.space_after = Pt(0)
                fmt.line_spacing = 1
                fmt.widow_control = False
                fmt.left_indent = Pt(max(0, event["x0"]-left)*scale)
                if abs((event["x0"]+event["x1"])/2-(left+right)/2) < 5 and event["x1"]-event["x0"] < (right-left)*.8:
                    fmt.alignment = WD_ALIGN_PARAGRAPH.CENTER
                    fmt.left_indent = Pt(0)
            write_words(paragraph, event["words"], scale, continuation=join)
        previous = event


def emit_columns(document, events, page, left, middle, right, scale, page_image, cell_image=None):
    if not events:
        return
    left_events = [e for e in events if e["x1"] <= middle]
    right_events = [e for e in events if e["x0"] >= middle]
    if not left_events or not right_events:
        emit(document, events, page, left, right, scale, page_image, cell_image)
        return
    columns = document.add_table(rows=1, cols=2)
    columns.autofit = False
    for cell, items, a, b in [(columns.cell(0, 0), left_events, left, middle),
                              (columns.cell(0, 1), right_events, middle, right)]:
        cell.width = Pt((b-a)*scale)
        emit(cell, items, page, a, b, scale, page_image, cell_image)
        first = cell.paragraphs[0]
        if not first.text:
            first._element.getparent().remove(first._element)


def image_page_note(document, page, scale):
    """Say on the page itself that part of it could not be turned into text."""
    paragraph = document.add_paragraph()
    position_paragraph(paragraph, (page.bbox[0] + 6, page.bbox[1] + 3, page.bbox[2] - 6, page.bbox[1] + 15), page, scale)
    run = paragraph.add_run("Página mantida como imagem: parte do conteúdo não foi reconhecida como texto.")
    run.font.size = Pt(7)
    # Highlighted so it stays readable over a photograph.
    run.font.highlight_color = WD_COLOR_INDEX.YELLOW


def page_as_image(document, page, scale):
    """Keep a page whose scan was not read, with any native text still editable."""
    with artwork_image(page, annotations=True) as image, image.convert("RGB") as colored:
        # Whole photographic pages as PNG would quickly exceed the output limit.
        positioned_picture(document, colored, page.bbox, page, scale, "JPEG")
    positioned_text(document, text_lines(page, []), page, scale)
    image_page_note(document, page, scale)


def export_word(pdf, output_path, image_pages=frozenset(), backdrop_pages=frozenset()):
    document = Document()
    document.core_properties.author = "PerfectUtilitares"
    document.core_properties.title = "Documento convertido"
    normal = document.styles["Normal"]
    normal.font.name = "Arial"
    normal.font.size = Pt(11)
    normal.paragraph_format.space_after = Pt(0)
    count = 0
    for index, original in enumerate(pdf.pages):
        page = original.crop(original.cropbox, strict=False) if original.cropbox else original
        section = document.sections[0] if index == 0 else document.add_section(WD_SECTION_START.NEW_PAGE)
        # PDF headers/footers remain body content. Creating empty Word headers
        # would reserve extra space and displace content near the page edge.
        section.header_distance = Pt(0)
        section.footer_distance = Pt(0)
        scale = min(1, 1500 / max(page.width, page.height))
        section.page_width = Pt(page.width * scale)
        section.page_height = Pt(page.height * scale)
        if index + 1 in image_pages:
            section.left_margin = section.right_margin = Pt(0)
            section.top_margin = section.bottom_margin = Pt(0)
            page_as_image(document, page, scale)
            if page is not original:
                page.close()
            original.close()
            continue
        # A letterhead or slide picture stays whole behind the text; only a scan is taken apart.
        backdrop = index + 1 in backdrop_pages
        scanned = not backdrop and any(is_scanned_background(page, image) for image in page.images)
        tables = find_tables(page, scanned)
        boxes = graphics(page, tables)
        cell_images = [box for box in boxes if any(
            contains_box(cell, box)
            for table in tables for cell in table.cells)]
        boxes = [box for box in boxes if box not in cell_images]
        # Decorative frames spanning a page must not swallow editable text.
        artwork = not tables and page.chars and any((b[2]-b[0])*(b[3]-b[1]) > page.width*page.height*.6 for b in boxes)
        # A localized stamp or graphic can also overlap editable native text.
        overlay = bool(boxes) and not tables and not artwork and not scanned and any(
            inside(char, box) for char in page.chars for box in boxes
        )
        if artwork or overlay or (scanned or backdrop) and not tables:
            section.left_margin = section.right_margin = Pt(0)
            section.top_margin = section.bottom_margin = Pt(0)
            lines = text_lines(page, [])
            if artwork or backdrop:
                artwork_background(document, page, scale, annotations=backdrop)
            elif overlay:
                with artwork_image(page) as image:
                    position_picture_regions(document, image, page, boxes, scale)
            else:
                positioned_scan_images(document, page, boxes, lines, scale)
            positioned_text(document, lines, page, scale)
            if page is not original:
                page.close()
            original.close()
            continue
        if backdrop:
            # Table rules are rebuilt by Word; only the pictures go behind them.
            artwork_background(document, page, scale, annotations=True, images_only=True)
        lines = text_lines(page, [cell for t in tables for cell in t.cells] + boxes)
        events = lines + [{"kind": "table", "table": t, "x0": t.bbox[0], "top": t.bbox[1], "x1": t.bbox[2], "bottom": t.bbox[3]} for t in tables]
        events += [{"kind": "image", "x0": b[0], "top": b[1], "x1": b[2], "bottom": b[3]} for b in boxes]
        left = min((e["x0"] for e in events), default=page.bbox[0]+24)
        right = max((e["x1"] for e in events), default=page.bbox[2]-24)
        top = min((e["top"] for e in events), default=page.bbox[1]+24)
        section.left_margin = Pt(max(0, left-page.bbox[0])*scale)
        # Do not constrain flowing Word text to the exact width of PDF glyphs:
        # font substitutions otherwise wrap even single words onto extra lines.
        section.right_margin = Pt(min(36, max(0, page.bbox[2]-right))*scale)
        section.top_margin = Pt(max(0, top-page.bbox[1])*scale)
        section.bottom_margin = Pt(8)
        page_image = page.to_image(resolution=144).original if boxes else None
        cell_image = artwork_image(page) if cell_images else None
        # A stable central gutter becomes two independently editable columns.
        middle = (left+right)/2
        cross = [e for e in events if e["x0"] < middle < e["x1"]]
        left_events = [e for e in events if e["x1"] <= middle]
        right_events = [e for e in events if e["x0"] >= middle]
        if tables and any(any(e["top"] < t.bbox[3] and e["bottom"] > t.bbox[1] for t in tables) for e in lines):
            # Floating tables and text frames preserve parallel annotations.
            for t in tables:
                table = put_table(document, {"table": t}, page, scale, cell_image)
                position = OxmlElement("w:tblpPr")
                for key, value in {"horzAnchor":"page", "vertAnchor":"page", "tblpX":str(round((t.bbox[0]-page.bbox[0])*scale*20)), "tblpY":str(round((t.bbox[1]-page.bbox[1])*scale*20)), "leftFromText":"0", "rightFromText":"0", "topFromText":"0", "bottomFromText":"0"}.items():
                    position.set(qn("w:"+key), value)
                table._tbl.tblPr.append(position)
            positioned_text(document, lines, page, scale)
            emit(document, [e for e in events if e["kind"] == "image"], page, left, right, scale, page_image)
        elif len(left_events) >= 3 and len(right_events) >= 3 and len(cross) <= max(2, len(events) * .15):
            remaining = left_events + right_events
            for spanning in sorted(cross, key=lambda e: e["top"]):
                band = [e for e in remaining if e["top"] < spanning["top"]]
                remaining = [e for e in remaining if e["top"] >= spanning["top"]]
                emit_columns(document, band, page, left, middle, right, scale, page_image, cell_image)
                emit(document, [spanning], page, left, right, scale, page_image, cell_image)
            emit_columns(document, remaining, page, left, middle, right, scale, page_image, cell_image)
        else:
            emit(document, events, page, left, right, scale, page_image, cell_image)
        if scanned and tables:
            # Exclude the words and rules already rebuilt, not the whole table: it may hold unread marks.
            rules = [(e["x0"]-2, e["top"]-2, e["x1"]+2, e["bottom"]+2) for e in page.edges]
            positioned_scan_images(document, page, [], text_lines(page, []), scale,
                                   [*boxes, *cell_images, *rules])
        count += len(tables)
        if page_image:
            page_image.close()
        if cell_image:
            cell_image.close()
        if page is not original:
            page.close()
        original.close()
    document.save(output_path)
    return {"pages": len(pdf.pages), "tables": count}
