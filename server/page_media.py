"""证据页图像：按需从原 PDF 渲染页面图像，供前端核验和多模态推理。

只处理 PDF；Word/Excel 仍返回原文链接，不在此处做临时格式转换。
"""

from __future__ import annotations

import sqlite3
import hashlib
import threading
from pathlib import Path

try:
    import pymupdf
except ModuleNotFoundError:  # pragma: no cover - environment fallback
    pymupdf = None  # type: ignore[assignment]

ROOT = Path(__file__).resolve().parent
UPLOAD_DIR = ROOT.parent / "upload"
CACHE_DIR = ROOT / "data" / "page_images"
DPI = 120
_RENDER_LOCK = threading.RLock()
_VISUAL_CACHE: dict[tuple, dict] = {}


def _document_path(conn: sqlite3.Connection, code: str) -> Path | None:
    row = conn.execute(
        "SELECT stored_name, file_name, pages FROM documents WHERE code = ?", (code,)
    ).fetchone()
    if row is None:
        return None
    stored = str(row["stored_name"] or "").strip()
    if not stored:
        return None
    path = (UPLOAD_DIR / stored).resolve()
    try:
        path.relative_to(UPLOAD_DIR.resolve())
    except ValueError:
        return None
    return path if path.is_file() else None


def page_image_path(conn: sqlite3.Connection, code: str, page: int) -> Path | None:
    if pymupdf is None or page <= 0:
        return None
    source = _document_path(conn, code)
    if source is None or source.suffix.lower() != ".pdf":
        return None
    stat = source.stat()
    stamp = hashlib.sha256(f'{source}|{stat.st_size}|{stat.st_mtime_ns}|{DPI}|1'.encode()).hexdigest()[:20]
    cached = CACHE_DIR / code / stamp / f"{page:04d}.png"
    if cached.is_file() and cached.stat().st_size > 0:
        return cached
    with _RENDER_LOCK:
        if cached.is_file() and cached.stat().st_size > 0:
            return cached
        try:
            document = pymupdf.open(source)
            try:
                if page > len(document):
                    return None
                pixmap = document[page - 1].get_pixmap(dpi=DPI, alpha=False)
                if pixmap.width <= 0 or pixmap.height <= 0:
                    return None
                cached.parent.mkdir(parents=True, exist_ok=True)
                temp = cached.with_suffix(".tmp.png")
                pixmap.save(str(temp))
                temp.replace(cached)
            finally:
                document.close()
        except Exception:  # noqa: BLE001
            return None
    return cached if cached.is_file() else None


def page_visual_info(conn: sqlite3.Connection, code: str, page: int) -> dict:
    """Measure useful page graphics, ignoring small decoration and backgrounds."""
    empty={'visual_area':0.,'text_chars':0}
    if pymupdf is None or page <= 0:
        return empty
    source = _document_path(conn, code)
    if source is None or source.suffix.lower() != ".pdf":
        return empty
    stat=source.stat();key=(str(source),stat.st_size,stat.st_mtime_ns,page)
    if key in _VISUAL_CACHE:return dict(_VISUAL_CACHE[key])
    try:
        document = pymupdf.open(source)
        try:
            if page > len(document):
                return empty
            target = document[page - 1]
            bounds=target.rect;area=bounds.width*bounds.height;boxes=[]
            for info in target.get_image_info():boxes.append((pymupdf.Rect(info['bbox']),False,None,0))
            for drawing in target.get_drawings():
                boxes.append((drawing['rect'],True,drawing.get('fill'),len(drawing.get('items',[]))))
            useful=[]
            for box,vector,fill,parts in boxes:
                ratio=box.get_area()/max(1,area)
                if not .15*bounds.height<(box.y0+box.y1)/2<.9*bounds.height:continue
                if ratio<.02 or box.height<.07*bounds.height or box.width<.04*bounds.width:continue
                if vector and ratio>.65 and (parts<=1 or fill and all(v>.95 for v in fill)):continue
                useful.append(ratio)
            body=target.get_textbox(pymupdf.Rect(0,.16*bounds.height,bounds.width,.9*bounds.height))
            result={'visual_area':round(min(1.,max(useful,default=0.)),4),'text_chars':len(body.strip())}
            if len(_VISUAL_CACHE)>=256:_VISUAL_CACHE.clear()
            _VISUAL_CACHE[key]=result
            return dict(result)
        finally:
            document.close()
    except Exception:  # noqa: BLE001
        return empty



def image_url(code: str, page: int, version: str = '') -> str:
    return f"/api/kg/page-image?code={code}&page={page}" + (f'&v={version}' if version else '')
