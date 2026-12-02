"""Aero-Engine Maintenance Agent — 轻量文档解析与原文提取。

只使用 Python 标准库；PDF 若环境有 pymupdf / pypdf / pdftotext 会优先使用，
否则回退到内置的简单文本流提取。旧版 .doc 通过本机 Word COM 读文本。
"""

from __future__ import annotations

import os
import re
import shutil
import subprocess
import tempfile
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
S_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

def _clean(text: str) -> str:
    text = text.replace("\u00ad", "").replace("\ufffd", " ")
    text = re.sub(r"[\u2018\u2019\u201c\u201d]", "'", text)
    return re.sub(r"\s+", " ", text).strip()






def _pdf_with_pymupdf(path: Path) -> list[tuple[int, str]]:
    try:
        import pymupdf  # type: ignore
    except Exception:
        return []
    try:
        document = pymupdf.open(str(path))
        pages = [(index + 1, page.get_text("text")) for index, page in enumerate(document)]
        document.close()
        return pages
    except Exception:
        return []


def _pdf_with_pypdf(path: Path) -> list[tuple[int, str]]:
    try:
        from pypdf import PdfReader  # type: ignore
    except Exception:
        return []
    try:
        reader = PdfReader(str(path))
        return [(index + 1, page.extract_text() or "") for index, page in enumerate(reader.pages)]
    except Exception:
        return []


def _pdf_with_pdftotext(path: Path) -> list[tuple[int, str]]:
    tool = shutil.which("pdftotext")
    if not tool:
        return []
    try:
        result = subprocess.run(
            [tool, "-layout", "-enc", "UTF-8", str(path), "-"],
            capture_output=True,
            text=True,
            timeout=45,
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
    except (OSError, subprocess.SubprocessError):
        return []
    if result.returncode != 0 or not result.stdout.strip():
        return []
    return [(index + 1, page) for index, page in enumerate(result.stdout.split("\f"))]


def _pdf_with_basic_streams(path: Path) -> list[tuple[int, str]]:
    """最后兜底：解压内容流并抓 Tj/TJ 字符串，适合部分文本型 PDF。"""
    import zlib

    data = path.read_bytes()
    chunks: list[str] = []
    for match in re.finditer(rb"stream\r?\n(.*?)\r?\nendstream", data, re.DOTALL):
        raw = match.group(1)
        try:
            raw = zlib.decompress(raw)
        except zlib.error:
            continue
        for text_match in re.finditer(rb"\((?:[^()\\]|\\.)*\)", raw):
            value = text_match.group(0)[1:-1]
            value = re.sub(rb"\\([()\\])", rb"\1", value)
            try:
                chunks.append(value.decode("latin-1"))
            except UnicodeDecodeError:
                continue
        for text_match in re.finditer(rb"<([0-9A-Fa-f]+)>\s*Tj", raw):
            try:
                chunks.append(bytes.fromhex(text_match.group(1).decode()).decode("utf-16-be", "ignore"))
            except (ValueError, UnicodeDecodeError):
                continue
    return [(1, " ".join(chunks))] if chunks else []


def extract_pages(path: Path, file_name: str) -> list[tuple[int, str]]:
    suffix = Path(file_name).suffix.lower()
    if suffix == ".pdf":
        for extractor in (
            _pdf_with_pymupdf,
            _pdf_with_pypdf,
            _pdf_with_pdftotext,
            _pdf_with_basic_streams,
        ):
            pages = extractor(path)
            if any(text.strip() for _, text in pages):
                return pages
        raise ValueError("PDF 中未提取到可用文本")
    if suffix == ".docx":
        return [(0, "\n".join(extract_docx_paragraphs(path)))]
    if suffix == ".doc":
        return [(0, extract_legacy_doc_text(path))]
    raise ValueError(f"暂不支持解析 {suffix or '该格式'} 文件")


def convert_word_to_pdf(path: Path) -> Path | None:
    """用本机 Word 将 .doc/.docx 转成临时 PDF；失败返回 None，由调用方回退纯文本。"""
    if os.name != "nt":
        return None
    temp_dir = Path(tempfile.mkdtemp(prefix="engine-maintenance-word-"))
    output = temp_dir / "document.pdf"
    script = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Open($env:WORD_PDF_SRC, $false, $true)
  try { $doc.ExportAsFixedFormat($env:WORD_PDF_OUT, 17) } finally { $doc.Close($false) }
} finally { $word.Quit() }
"""
    env = dict(os.environ)
    env["WORD_PDF_SRC"] = str(path.resolve())
    env["WORD_PDF_OUT"] = str(output.resolve())
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=90,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        result = None
    if result is None or result.returncode != 0 or not output.exists() or output.stat().st_size < 1024:
        shutil.rmtree(temp_dir, ignore_errors=True)
        return None
    return output


def extract_docx_paragraphs(path: Path) -> list[str]:
    try:
        with zipfile.ZipFile(path) as archive:
            root = ET.fromstring(archive.read("word/document.xml"))
    except (KeyError, ET.ParseError, zipfile.BadZipFile, OSError):
        return []
    paragraphs: list[str] = []
    for paragraph in root.iter(f"{W_NS}p"):
        text = "".join(node.text or "" for node in paragraph.iter(f"{W_NS}t")).strip()
        if text:
            paragraphs.append(text)
    return paragraphs


def extract_legacy_doc_text(path: Path) -> str:
    if os.name != "nt":
        return ""
    script = r"""
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Open($env:ANALYZE_SRC, $false, $true)
  try { Write-Output $doc.Content.Text } finally { $doc.Close($false) }
} finally { $word.Quit() }
"""
    env = dict(os.environ)
    env["ANALYZE_SRC"] = str(path.resolve())
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            env=env,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=40,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return result.stdout if result.returncode == 0 else ""


def _xlsx_shared_strings(archive: zipfile.ZipFile) -> list[str]:
    if "xl/sharedStrings.xml" not in archive.namelist():
        return []
    root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
    return [
        "".join(node.text or "" for node in item.iter(f"{S_NS}t"))
        for item in root.iter(f"{S_NS}si")
    ]


def _xlsx_rows(path: Path) -> list[tuple[str, list[list[str]]]]:
    try:
        with zipfile.ZipFile(path) as archive:
            shared = _xlsx_shared_strings(archive)
            workbook = ET.fromstring(archive.read("xl/workbook.xml"))
            rels = {}
            if "xl/_rels/workbook.xml.rels" in archive.namelist():
                rel_root = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
                rels = {rel.get("Id"): rel.get("Target") for rel in rel_root}
            sheets = []
            for sheet in workbook.iter(f"{S_NS}sheet"):
                name = sheet.get("name") or "Sheet1"
                rel_id = sheet.get(f"{R_NS}id")
                target = rels.get(rel_id) or "worksheets/sheet1.xml"
                target = target.lstrip("/") if target.startswith("/") else f"xl/{target}"
                if target not in archive.namelist():
                    continue
                root = ET.fromstring(archive.read(target))
                rows: list[list[str]] = []
                for row in root.iter(f"{S_NS}row"):
                    values: dict[int, str] = {}
                    for cell in row.findall(f"{S_NS}c"):
                        reference = cell.get("r") or ""
                        letters = re.match(r"[A-Z]+", reference)
                        column = 0
                        if letters:
                            for char in letters.group(0):
                                column = column * 26 + ord(char) - 64
                            column -= 1
                        if column >= 40:
                            continue
                        cell_type = cell.get("t")
                        if cell_type == "inlineStr":
                            inline = cell.find(f"{S_NS}is")
                            value = (
                                "".join(node.text or "" for node in inline.iter(f"{S_NS}t"))
                                if inline is not None
                                else ""
                            )
                        else:
                            raw = cell.find(f"{S_NS}v")
                            raw_text = raw.text if raw is not None and raw.text else ""
                            if cell_type == "s" and raw_text.isdigit():
                                index = int(raw_text)
                                value = shared[index] if index < len(shared) else ""
                            elif cell_type == "b":
                                value = "TRUE" if raw_text == "1" else "FALSE"
                            else:
                                value = raw_text
                        if value:
                            values[column] = value
                    if values:
                        rows.append([values.get(i, "") for i in range(min(40, max(values) + 1))])
                sheets.append((name, rows))
            return sheets
    except (KeyError, ET.ParseError, zipfile.BadZipFile, OSError):
        return []
