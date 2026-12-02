"""Aero-Engine Maintenance Agent API。

仅用 Python 标准库：
  GET  /api/kg/health            健康检查 + 规模
  GET  /api/kg/stats             文档列表 + 规模
  GET  /api/kg/graph             图谱节点/边
  GET  /api/library/folders      文件夹列表
  POST /api/library/folders      新建文件夹
  PATCH /api/library/folders/{id} 重命名/移动
  DELETE /api/library/folders/{id} 删除空文件夹

默认存在系统文件夹「未分类」（不可删除、不可移动、不可改名）。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import re
import secrets
import shutil
import sqlite3
import struct
import subprocess
import threading
import time
import zipfile
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse
from xml.etree import ElementTree as ET

try:
    from atom_pipeline import run_extraction
except ModuleNotFoundError:  # python -m server.app
    from server.atom_pipeline import run_extraction

try:
    from llm import USAGE as LLM_USAGE
except ModuleNotFoundError:  # python -m server.app
    from server.llm import USAGE as LLM_USAGE

try:
    from rag import answer_query as answer_query_rag, preload_index
except ModuleNotFoundError:  # python -m server.app
    from server.rag import answer_query as answer_query_rag, preload_index

try:
    import page_media
except ModuleNotFoundError:  # python -m server.app
    from server import page_media

ROOT = Path(__file__).resolve().parent
DATA_DIR = ROOT / "data"
DB_PATH = DATA_DIR / "kg.sqlite"
UPLOAD_DIR = ROOT.parent / "upload"
MANIFEST_PATH = UPLOAD_DIR / "manifest.json"

UNCATEGORIZED_ID = "uncategorized"

MIME_TYPES = {
    ".pdf": "application/pdf",
    ".doc": "application/msword",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xls": "application/vnd.ms-excel",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
}

W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
S_NS = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R_NS = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"

PARSING_ACTIVE: set[str] = set()
PARSING_LOCK = threading.Lock()
PARSING_BATCH_ACTIVE = False

SCHEMA = """
CREATE TABLE IF NOT EXISTS folders (
    id         TEXT PRIMARY KEY,
    name       TEXT NOT NULL,
    parent_id  TEXT,
    is_system  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS documents (
    code         TEXT PRIMARY KEY,
    file_name    TEXT NOT NULL,
    stored_name  TEXT NOT NULL DEFAULT '',
    pages        INTEGER NOT NULL DEFAULT 0,
    atomic_count INTEGER NOT NULL DEFAULT 0,
    folder_id    TEXT NOT NULL DEFAULT 'uncategorized',
    status       TEXT NOT NULL DEFAULT 'pending',
    size_bytes   INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL DEFAULT '',
    progress      INTEGER NOT NULL DEFAULT 0,
    stage         TEXT NOT NULL DEFAULT '',
    parsed_at     TEXT NOT NULL DEFAULT '',
    entity_count  INTEGER NOT NULL DEFAULT 0,
    relation_count INTEGER NOT NULL DEFAULT 0,
    error         TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS atomic_knowledge (
    atomic_id   TEXT PRIMARY KEY,
    document_id TEXT NOT NULL,
    fact        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'technical',
    ordinal     INTEGER NOT NULL DEFAULT 0,
    page        INTEGER NOT NULL DEFAULT 0,
    source      TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS entities (
    entity_id   TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    type        TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS atomic_entities (
    atomic_id TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    PRIMARY KEY (atomic_id, entity_id)
);
CREATE TABLE IF NOT EXISTS embeddings (
    owner_kind TEXT NOT NULL,
    owner_id   TEXT NOT NULL,
    dim        INTEGER NOT NULL,
    vector     BLOB NOT NULL,
    PRIMARY KEY (owner_kind, owner_id)
);
CREATE TABLE IF NOT EXISTS entity_aliases (
    entity_id TEXT NOT NULL,
    alias     TEXT NOT NULL,
    PRIMARY KEY (entity_id, alias)
);
CREATE TABLE IF NOT EXISTS relations (
    relation_id TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    definition  TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS triples (
    triple_id   TEXT PRIMARY KEY,
    subject_id  TEXT NOT NULL,
    relation_id TEXT NOT NULL,
    object_id   TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS triple_evidence (
    triple_id TEXT NOT NULL,
    atomic_id TEXT NOT NULL,
    PRIMARY KEY (triple_id, atomic_id)
);
CREATE TABLE IF NOT EXISTS records (
    record_id TEXT PRIMARY KEY,
    summary   TEXT NOT NULL DEFAULT ''
);
"""

GRAPH_KEYS = (
    "documents",
    "atomic_knowledge",
    "entity_aliases",
    "entities",
    "relations",
    "triples",
    "triple_evidence",
    "records",
)


class ApiError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


def connect() -> sqlite3.Connection:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA busy_timeout=5000")
    conn.executescript(SCHEMA)
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(documents)")}
    for name, ddl in (
        ("folder_id", "TEXT NOT NULL DEFAULT 'uncategorized'"),
        ("stored_name", "TEXT NOT NULL DEFAULT ''"),
        ("status", "TEXT NOT NULL DEFAULT 'pending'"),
        ("size_bytes", "INTEGER NOT NULL DEFAULT 0"),
        ("progress", "INTEGER NOT NULL DEFAULT 0"),
        ("stage", "TEXT NOT NULL DEFAULT ''"),
        ("parsed_at", "TEXT NOT NULL DEFAULT ''"),
        ("entity_count", "INTEGER NOT NULL DEFAULT 0"),
        ("relation_count", "INTEGER NOT NULL DEFAULT 0"),
        ("error", "TEXT NOT NULL DEFAULT ''"),
    ):
        if name not in columns:
            conn.execute(f"ALTER TABLE documents ADD COLUMN {name} {ddl}")
    atomic_columns = {row["name"] for row in conn.execute("PRAGMA table_info(atomic_knowledge)")}
    if "page" not in atomic_columns:
        conn.execute("ALTER TABLE atomic_knowledge ADD COLUMN page INTEGER NOT NULL DEFAULT 0")
    if "source" not in atomic_columns:
        conn.execute("ALTER TABLE atomic_knowledge ADD COLUMN source TEXT NOT NULL DEFAULT ''")
    conn.execute(
        "INSERT OR IGNORE INTO folders (id, name, parent_id, is_system, created_at) "
        "VALUES (?, '未分类', NULL, 1, datetime('now'))",
        (UNCATEGORIZED_ID,),
    )
    conn.commit()
    return conn


INVALID_FILENAME_CHARS = '<>:"/\\|?*'
WINDOWS_RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}


def safe_stored_name(original: str, fallback: str) -> str:
    """磁盘上用原始文件名（只清理 Windows 非法字符），保留扩展名。"""
    name = Path(str(original or "")).name.strip()
    name = "".join("_" if ch in INVALID_FILENAME_CHARS or ord(ch) < 32 else ch for ch in name)
    name = name.rstrip(" .")
    suffix = Path(name).suffix
    stem = Path(name).stem.rstrip(" .")
    if not stem:
        stem = fallback
    if stem.upper() in WINDOWS_RESERVED_NAMES:
        stem = f"_{stem}"
    if len(stem) > 120:
        stem = stem[:120]
    return f"{stem}{suffix}"


def unique_stored_name(
    name: str,
    used: set[str] | None = None,
    directory: Path | None = None,
) -> str:
    target_dir = directory or UPLOAD_DIR
    target_dir.mkdir(parents=True, exist_ok=True)
    reserved = used or set()
    if name not in reserved and not (target_dir / name).exists():
        return name
    stem = Path(name).stem
    suffix = Path(name).suffix
    index = 2
    while True:
        candidate = f"{stem} ({index}){suffix}"
        if candidate not in reserved and not (target_dir / candidate).exists():
            return candidate
        index += 1


def safe_folder_component(name: str) -> str:
    """把用户文件夹名转换为可安全落盘的目录名。"""
    component = str(name or "").strip()
    component = "".join(
        "_" if ch in INVALID_FILENAME_CHARS or ord(ch) < 32 else ch for ch in component
    )
    component = component.strip(" .")
    if not component or component in {".", ".."}:
        component = "未命名"
    if component.upper() in WINDOWS_RESERVED_NAMES:
        component = f"_{component}"
    return component[:80]


def folder_path_parts(conn: sqlite3.Connection, folder_id: str) -> list[str]:
    parts: list[str] = []
    current = folder_id
    seen: set[str] = set()
    while current:
        if current in seen:
            raise ApiError(409, "文件夹层级异常")
        seen.add(current)
        row = conn.execute(
            "SELECT name, parent_id, is_system FROM folders WHERE id = ?", (current,)
        ).fetchone()
        if row is None:
            raise ApiError(404, "文件夹不存在")
        fallback = "未分类" if row["is_system"] else "未命名"
        name = str(row["name"] or "").strip() or fallback
        parts.append(safe_folder_component(name))
        current = row["parent_id"]
    return list(reversed(parts))


def folder_path(conn: sqlite3.Connection, folder_id: str) -> Path:
    return UPLOAD_DIR.joinpath(*folder_path_parts(conn, folder_id))


def folder_directory(conn: sqlite3.Connection, folder_id: str) -> Path:
    path = folder_path(conn, folder_id)
    path.mkdir(parents=True, exist_ok=True)
    return path


def relative_upload_path(path: Path) -> str:
    try:
        return path.resolve().relative_to(UPLOAD_DIR.resolve()).as_posix()
    except ValueError as exc:
        raise ApiError(400, "资料路径超出 upload 目录") from exc


def prune_empty_upload_dirs(start: Path) -> None:
    current = start
    root = UPLOAD_DIR.resolve()
    while current != root and current.is_relative_to(root):
        try:
            current.rmdir()
        except OSError:
            break
        current = current.parent


def count_pdf_pages(data: bytes) -> int:
    pages = len(re.findall(rb"/Type\s*/Page(?![a-zA-Z])", data))
    if pages:
        return pages
    counts = [int(value) for value in re.findall(rb"/Count\s+(\d+)", data)]
    return max(counts) if counts else 0


WORD_EXTENSIONS = {".doc", ".docx"}


def count_word_pages(path: Path) -> int:
    """用本机 Word 排版引擎计算页数；没有 Word / 非 Windows 时返回 0。"""
    if os.name != "nt" or not path.exists():
        return 0
    script = r"""
$ErrorActionPreference = 'Stop'
$word = New-Object -ComObject Word.Application
$word.Visible = $false
$word.DisplayAlerts = 0
try {
  $doc = $word.Documents.Open($env:WORD_PAGE_FILE, $false, $true)
  try { Write-Output ([int]$doc.ComputeStatistics(2)) } finally { $doc.Close($false) }
} finally { $word.Quit() }
"""
    env = dict(os.environ)
    env["WORD_PAGE_FILE"] = str(path.resolve())
    try:
        result = subprocess.run(
            ["powershell", "-NoProfile", "-NonInteractive", "-Command", script],
            env=env,
            capture_output=True,
            text=True,
            timeout=30,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    except (OSError, subprocess.SubprocessError):
        return 0
    if result.returncode != 0:
        return 0
    for line in reversed(result.stdout.splitlines()):
        value = line.strip()
        if value.isdigit():
            return int(value)
    return 0


def count_saved_pages(data: bytes, suffix: str, path: Path) -> int:
    if suffix == ".pdf":
        return count_pdf_pages(data)
    if suffix in WORD_EXTENSIONS:
        return count_word_pages(path)
    return 0


def backfill_page_counts(conn: sqlite3.Connection) -> None:
    rows = conn.execute(
        "SELECT code, file_name, stored_name FROM documents WHERE pages = 0"
    ).fetchall()
    for row in rows:
        suffix = Path(row["file_name"]).suffix.lower()
        if suffix != ".pdf" and suffix not in WORD_EXTENSIONS:
            continue
        stored = (row["stored_name"] or "").strip()
        if not stored:
            continue
        path = UPLOAD_DIR / stored
        if not path.exists():
            continue
        pages = (
            count_pdf_pages(path.read_bytes())
            if suffix == ".pdf"
            else count_word_pages(path)
        )
        if pages:
            conn.execute("UPDATE documents SET pages = ? WHERE code = ?", (pages, row["code"]))
    conn.commit()


def write_manifest(conn: sqlite3.Connection) -> None:
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    rows = conn.execute(
        "SELECT code, file_name, stored_name, folder_id, status, size_bytes, created_at "
        "FROM documents ORDER BY created_at, code"
    ).fetchall()
    files = {}
    for row in rows:
        files[row["code"]] = {
            "file_name": row["file_name"],
            "stored_name": row["stored_name"],
            "folder_id": row["folder_id"],
            "status": row["status"],
            "size_bytes": row["size_bytes"],
            "uploaded_at": row["created_at"],
        }
    payload = {
        "updated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "files": files,
    }
    temp_path = MANIFEST_PATH.with_suffix(".json.tmp")
    temp_path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    temp_path.replace(MANIFEST_PATH)


def migrate_uploads(conn: sqlite3.Connection) -> None:
    """把旧版扁平/legacy 文件迁移到 upload/<文件夹层级>/ 下，并生成 manifest。"""
    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    rows = conn.execute(
        "SELECT code, file_name, stored_name, folder_id FROM documents ORDER BY created_at, code"
    ).fetchall()
    for row in rows:
        code = row["code"]
        suffix = Path(row["file_name"]).suffix.lower() or ".bin"
        current = (row["stored_name"] or "").strip()
        current_path = UPLOAD_DIR / current if current else None
        legacy_path = DATA_DIR / "files" / f"{code}{suffix}"
        source = (
            current_path
            if current_path is not None and current_path.exists()
            else legacy_path if legacy_path.exists() else None
        )
        if source is None:
            continue

        target_dir = folder_directory(conn, row["folder_id"])
        if source.parent.resolve() == target_dir.resolve():
            target = source
        else:
            filename = Path(current).name if current else ""
            if not filename:
                filename = safe_stored_name(row["file_name"], code)
            target_name = unique_stored_name(filename, directory=target_dir)
            target = target_dir / target_name
            shutil.move(str(source), str(target))

        stored_name = relative_upload_path(target)
        if row["stored_name"] != stored_name:
            conn.execute(
                "UPDATE documents SET stored_name = ? WHERE code = ?",
                (stored_name, code),
            )
    conn.commit()
    backfill_page_counts(conn)
    write_manifest(conn)


def graph_stats(conn: sqlite3.Connection) -> dict[str, int]:
    counts = {key: 0 for key in GRAPH_KEYS}
    for key in GRAPH_KEYS:
        if key == "triple_evidence":
            row = conn.execute("SELECT COUNT(*) AS n FROM triple_evidence").fetchone()
        else:
            row = conn.execute(f"SELECT COUNT(*) AS n FROM {key}").fetchone()
        counts[key] = int(row["n"])
    counts["technical_atomic"] = int(
        conn.execute(
            "SELECT COUNT(*) AS n FROM atomic_knowledge WHERE kind = 'technical'"
        ).fetchone()["n"]
    )
    counts["history_atomic"] = int(
        conn.execute(
            "SELECT COUNT(*) AS n FROM atomic_knowledge WHERE kind = 'history'"
        ).fetchone()["n"]
    )
    return counts


def list_documents(conn: sqlite3.Connection, folder_id: str | None = None) -> list[dict]:
    query = (
        "SELECT code, file_name, stored_name, pages, atomic_count, folder_id, status, "
        "progress, stage, parsed_at, entity_count, relation_count, error, size_bytes, created_at "
        "FROM documents"
    )
    params: tuple[str, ...] = ()
    if folder_id and folder_id != "all":
        query += " WHERE folder_id = ?"
        params = (folder_id,)
    query += " ORDER BY created_at DESC, code DESC"
    rows = conn.execute(query, params).fetchall()
    return [dict(row) for row in rows]


ALLOWED_UPLOAD_EXTENSIONS = {".pdf", ".doc", ".docx", ".xls", ".xlsx"}
MAX_UPLOAD_BYTES = 25 * 1024 * 1024


def create_document(
    conn: sqlite3.Connection,
    file_name: str,
    folder_id: str | None,
    data: bytes,
    replace: bool = False,
) -> str:
    name = Path(str(file_name or "")).name.strip()
    if not name:
        raise ApiError(400, "文件名不能为空")
    suffix = Path(name).suffix.lower()
    if suffix not in ALLOWED_UPLOAD_EXTENSIONS:
        raise ApiError(400, "仅支持 PDF / Word / Excel 文件")
    if not data:
        raise ApiError(400, "文件内容为空")
    if len(data) > MAX_UPLOAD_BYTES:
        raise ApiError(413, "单个文件不能超过 25MB")
    target_folder = folder_id if folder_id not in (None, "", "all") else UNCATEGORIZED_ID
    folder_row(conn, target_folder)

    existing = conn.execute(
        "SELECT code, stored_name FROM documents "
        "WHERE folder_id = ? AND file_name = ? COLLATE NOCASE",
        (target_folder, name),
    ).fetchone()
    if existing and not replace:
        raise ApiError(409, "同名资料已存在")

    UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
    target_dir = folder_directory(conn, target_folder)

    if existing:
        code = existing["code"]
        current = (existing["stored_name"] or "").strip()
        current_path = UPLOAD_DIR / current if current else None
        if current_path is not None and current_path.exists() and current_path.parent.resolve() == target_dir.resolve():
            target = current_path
        else:
            current_name = Path(current).name if current else safe_stored_name(name, code)
            target_name = unique_stored_name(current_name, directory=target_dir)
            target = target_dir / target_name
            if current_path is not None and current_path.exists() and current_path != target:
                shutil.move(str(current_path), str(target))
        target.write_bytes(data)
        stored_name = relative_upload_path(target)
        pages = count_saved_pages(data, suffix, target)
        conn.execute(
            "UPDATE documents SET file_name = ?, stored_name = ?, pages = ?, "
            "atomic_count = 0, status = 'pending', progress = 0, stage = '', "
            "parsed_at = '', entity_count = 0, relation_count = 0, error = '', "
            "size_bytes = ?, created_at = datetime('now', 'localtime') WHERE code = ?",
            (name, stored_name, pages, len(data), code),
        )
        clear_document_analysis(conn, code, commit=False)
        conn.commit()
        write_manifest(conn)
        return code

    code = f"d-{secrets.token_hex(6)}"
    target_name = unique_stored_name(safe_stored_name(name, code), directory=target_dir)
    target = target_dir / target_name
    target.write_bytes(data)
    stored_name = relative_upload_path(target)
    pages = count_saved_pages(data, suffix, target)
    conn.execute(
        "INSERT INTO documents "
        "(code, file_name, stored_name, pages, atomic_count, folder_id, status, size_bytes, created_at) "
        "VALUES (?, ?, ?, ?, 0, ?, 'pending', ?, datetime('now', 'localtime'))",
        (code, name, stored_name, pages, target_folder, len(data)),
    )
    conn.commit()
    write_manifest(conn)
    return code


def list_folders(conn: sqlite3.Connection) -> list[dict]:
    rows = conn.execute(
        """
        SELECT f.id, f.name, f.parent_id, f.is_system,
               (SELECT COUNT(*) FROM documents d WHERE d.folder_id = f.id) AS document_count
        FROM folders f
        ORDER BY f.is_system DESC, f.name COLLATE NOCASE, f.id
        """
    ).fetchall()
    return [dict(row) for row in rows]



def folder_row(conn: sqlite3.Connection, folder_id: str) -> sqlite3.Row:
    row = conn.execute(
        "SELECT id, name, parent_id, is_system FROM folders WHERE id = ?", (folder_id,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "文件夹不存在")
    return row


def descendant_ids(conn: sqlite3.Connection, folder_id: str) -> set[str]:
    result: set[str] = set()
    frontier = [folder_id]
    while frontier:
        parent = frontier.pop()
        rows = conn.execute("SELECT id FROM folders WHERE parent_id = ?", (parent,)).fetchall()
        for row in rows:
            child = row["id"]
            if child not in result:
                result.add(child)
                frontier.append(child)
    return result


def clean_name(raw: object) -> str:
    name = str(raw or "").strip()
    if not name:
        raise ApiError(400, "文件夹名不能为空")
    if len(name) > 60:
        raise ApiError(400, "文件夹名过长")
    return name


def ensure_unique_name(
    conn: sqlite3.Connection, name: str, parent_id: str | None, exclude_id: str | None = None
) -> None:
    if parent_id is None:
        row = conn.execute(
            "SELECT id FROM folders WHERE parent_id IS NULL AND name = ? COLLATE NOCASE",
            (name,),
        ).fetchone()
    else:
        row = conn.execute(
            "SELECT id FROM folders WHERE parent_id = ? AND name = ? COLLATE NOCASE",
            (parent_id, name),
        ).fetchone()
    if row is not None and row["id"] != exclude_id:
        raise ApiError(409, "同级已有同名文件夹")


def ensure_parent(conn: sqlite3.Connection, parent_id: str | None) -> None:
    if parent_id is None:
        return
    folder_row(conn, parent_id)


def create_folder(conn: sqlite3.Connection, name: str, parent_id: str | None) -> None:
    name = clean_name(name)
    ensure_parent(conn, parent_id)
    ensure_unique_name(conn, name, parent_id)
    folder_id = f"f-{secrets.token_hex(6)}"
    conn.execute(
        "INSERT INTO folders (id, name, parent_id, is_system, created_at) "
        "VALUES (?, ?, ?, 0, datetime('now'))",
        (folder_id, name, parent_id),
    )
    conn.commit()
    folder_directory(conn, folder_id)


def relocate_folder_directory(
    conn: sqlite3.Connection, old_dir: Path, new_dir: Path
) -> None:
    """移动文件夹目录，并同步其下所有资料的 stored_name 相对路径。"""
    old_dir = old_dir.resolve()
    new_dir = new_dir.resolve()
    if old_dir == new_dir:
        return
    if old_dir.exists():
        new_dir.parent.mkdir(parents=True, exist_ok=True)
        if new_dir.exists():
            raise ApiError(409, "目标文件夹目录已存在")
        shutil.move(str(old_dir), str(new_dir))

    old_prefix = relative_upload_path(old_dir).rstrip("/")
    new_prefix = relative_upload_path(new_dir).rstrip("/")
    if not old_prefix or not new_prefix:
        return
    rows = conn.execute("SELECT code, stored_name FROM documents").fetchall()
    for row in rows:
        stored = (row["stored_name"] or "").strip()
        if stored == old_prefix:
            updated = new_prefix
        elif stored.startswith(old_prefix + "/"):
            updated = new_prefix + stored[len(old_prefix):]
        else:
            continue
        conn.execute(
            "UPDATE documents SET stored_name = ? WHERE code = ?",
            (updated, row["code"]),
        )


def rename_folder(conn: sqlite3.Connection, folder_id: str, name: str) -> None:
    row = folder_row(conn, folder_id)
    if row["is_system"]:
        raise ApiError(409, "系统文件夹不能改名")
    name = clean_name(name)
    ensure_unique_name(conn, name, row["parent_id"], exclude_id=folder_id)
    old_dir = folder_path(conn, folder_id)
    conn.execute("UPDATE folders SET name = ? WHERE id = ?", (name, folder_id))
    try:
        relocate_folder_directory(conn, old_dir, folder_path(conn, folder_id))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    write_manifest(conn)


def move_folder(conn: sqlite3.Connection, folder_id: str, parent_id: str | None) -> None:
    row = folder_row(conn, folder_id)
    if row["is_system"]:
        raise ApiError(409, "系统文件夹不能移动")
    if parent_id == folder_id:
        raise ApiError(400, "不能移动到自身")
    ensure_parent(conn, parent_id)
    if parent_id is not None and parent_id in descendant_ids(conn, folder_id):
        raise ApiError(400, "不能移动到自己的子文件夹")
    ensure_unique_name(conn, row["name"], parent_id, exclude_id=folder_id)
    old_dir = folder_path(conn, folder_id)
    conn.execute("UPDATE folders SET parent_id = ? WHERE id = ?", (parent_id, folder_id))
    try:
        relocate_folder_directory(conn, old_dir, folder_path(conn, folder_id))
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    write_manifest(conn)


def delete_folder(conn: sqlite3.Connection, folder_id: str) -> None:
    row = folder_row(conn, folder_id)
    if row["is_system"]:
        raise ApiError(409, "系统文件夹不能删除")
    children = conn.execute(
        "SELECT COUNT(*) AS n FROM folders WHERE parent_id = ?", (folder_id,)
    ).fetchone()["n"]
    docs = conn.execute(
        "SELECT COUNT(*) AS n FROM documents WHERE folder_id = ?", (folder_id,)
    ).fetchone()["n"]
    if children or docs:
        raise ApiError(409, "文件夹不为空，不能删除")
    directory = folder_path(conn, folder_id)
    conn.execute("DELETE FROM folders WHERE id = ?", (folder_id,))
    conn.commit()
    try:
        directory.rmdir()
    except OSError:
        pass
    prune_empty_upload_dirs(directory.parent)


def delete_document(conn: sqlite3.Connection, code: str) -> None:
    row = conn.execute(
        "SELECT file_name, stored_name FROM documents WHERE code = ?", (code,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "资料不存在")
    stored_name = (row["stored_name"] or "").strip()
    prune_from: Path | None = None
    if stored_name:
        path = (UPLOAD_DIR / stored_name).resolve()
        if path.is_relative_to(UPLOAD_DIR.resolve()):
            prune_from = path.parent
        else:
            path = None
    else:
        suffix = Path(row["file_name"]).suffix.lower()
        path = DATA_DIR / "files" / f"{code}{suffix}"
    if path is not None and path.exists():
        path.unlink()
    clear_document_analysis(conn, code, commit=False)
    conn.execute("DELETE FROM documents WHERE code = ?", (code,))
    conn.commit()
    if prune_from is not None:
        prune_empty_upload_dirs(prune_from)
    write_manifest(conn)


def move_document(conn: sqlite3.Connection, code: str, folder_id: str) -> None:
    row = conn.execute(
        "SELECT file_name, stored_name, folder_id FROM documents WHERE code = ?", (code,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "资料不存在")
    folder_row(conn, folder_id)
    duplicate = conn.execute(
        "SELECT code FROM documents WHERE folder_id = ? AND file_name = ? COLLATE NOCASE AND code != ?",
        (folder_id, row["file_name"], code),
    ).fetchone()
    if duplicate is not None:
        raise ApiError(409, "目标文件夹已有同名资料")

    stored = (row["stored_name"] or "").strip()
    source = (UPLOAD_DIR / stored).resolve() if stored else None
    if source is None or not source.exists():
        suffix = Path(row["file_name"]).suffix.lower()
        legacy = DATA_DIR / "files" / f"{code}{suffix}"
        source = legacy if legacy.exists() else None
    if source is None:
        raise ApiError(404, "资料文件不存在")
    if not source.is_relative_to(UPLOAD_DIR.resolve()):
        raise ApiError(400, "资料路径异常")

    target_dir = folder_directory(conn, folder_id)
    if source.parent.resolve() == target_dir.resolve():
        target = source
    else:
        target = target_dir / source.name
        if target.exists():
            target = target_dir / unique_stored_name(source.name, directory=target_dir)
        shutil.move(str(source), str(target))
    new_stored = relative_upload_path(target)
    conn.execute(
        "UPDATE documents SET folder_id = ?, stored_name = ? WHERE code = ?",
        (folder_id, new_stored, code),
    )
    conn.commit()
    prune_empty_upload_dirs(source.parent)
    write_manifest(conn)


def document_row(conn: sqlite3.Connection, code: str) -> sqlite3.Row:
    row = conn.execute(
        "SELECT code, file_name, stored_name, folder_id FROM documents WHERE code = ?",
        (code,),
    ).fetchone()
    if row is None:
        raise ApiError(404, "资料不存在")
    return row


def document_path(row: sqlite3.Row) -> Path:
    stored_name = (row["stored_name"] or "").strip()
    if not stored_name:
        raise ApiError(404, "资料文件不存在")
    path = (UPLOAD_DIR / stored_name).resolve()
    if not path.is_relative_to(UPLOAD_DIR.resolve()) or not path.exists():
        raise ApiError(404, "资料文件不存在")
    return path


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
        if len(paragraphs) >= 5000:
            break
    return paragraphs


def column_index(reference: str) -> int:
    letters = re.match(r"[A-Z]+", reference)
    if not letters:
        return 0
    value = 0
    for char in letters.group(0):
        value = value * 26 + ord(char) - 64
    return max(0, value - 1)


def extract_xlsx_sheets(path: Path) -> list[dict]:
    try:
        with zipfile.ZipFile(path) as archive:
            shared: list[str] = []
            if "xl/sharedStrings.xml" in archive.namelist():
                shared_root = ET.fromstring(archive.read("xl/sharedStrings.xml"))
                for item in shared_root.iter(f"{S_NS}si"):
                    shared.append(
                        "".join(node.text or "" for node in item.iter(f"{S_NS}t"))
                    )

            workbook = ET.fromstring(archive.read("xl/workbook.xml"))
            first_sheet = next(workbook.iter(f"{S_NS}sheet"), None)
            if first_sheet is None:
                return []
            sheet_name = first_sheet.get("name") or "Sheet1"
            relationship_id = first_sheet.get(f"{R_NS}id")

            target = "xl/worksheets/sheet1.xml"
            if relationship_id and "xl/_rels/workbook.xml.rels" in archive.namelist():
                rels = ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))
                for relation in rels:
                    if relation.get("Id") == relationship_id:
                        raw_target = relation.get("Target") or ""
                        target = (
                            raw_target.lstrip("/")
                            if raw_target.startswith("/")
                            else f"xl/{raw_target}"
                        )
                        break
            sheet_root = ET.fromstring(archive.read(target))
    except (KeyError, ET.ParseError, zipfile.BadZipFile, OSError):
        return []

    rows: list[list[str]] = []
    for row_node in sheet_root.iter(f"{S_NS}row"):
        values: dict[int, str] = {}
        for cell in row_node.findall(f"{S_NS}c"):
            index = column_index(cell.get("r") or "")
            if index >= 40:
                continue
            cell_type = cell.get("t")
            if cell_type == "inlineStr":
                inline = cell.find(f"{S_NS}is")
                text = (
                    "".join(node.text or "" for node in inline.iter(f"{S_NS}t"))
                    if inline is not None
                    else ""
                )
            else:
                raw = cell.find(f"{S_NS}v")
                raw_text = raw.text if raw is not None and raw.text else ""
                if cell_type == "s" and raw_text.isdigit():
                    position = int(raw_text)
                    text = shared[position] if 0 <= position < len(shared) else ""
                elif cell_type == "b":
                    text = "TRUE" if raw_text == "1" else "FALSE"
                else:
                    text = raw_text
            if text:
                values[index] = text
        if values:
            width = min(40, max(values) + 1)
            rows.append([values.get(index, "") for index in range(width)])
        if len(rows) >= 300:
            break

    while rows and not any(row for row in rows[-1]):
        rows.pop()
    return [{"name": sheet_name, "rows": rows}] if rows else []


def preview_payload(conn: sqlite3.Connection, code: str) -> dict:
    row = document_row(conn, code)
    path = document_path(row)
    suffix = path.suffix.lower()
    if suffix == ".pdf":
        return {"ok": True, "preview": {"kind": "pdf"}}
    if suffix == ".docx":
        paragraphs = extract_docx_paragraphs(path)
        if paragraphs:
            return {"ok": True, "preview": {"kind": "docx", "paragraphs": paragraphs}}
        return {"ok": True, "preview": {"kind": "unsupported", "reason": "无法解析该 Word 文件"}}
    if suffix == ".xlsx":
        sheets = extract_xlsx_sheets(path)
        if sheets:
            return {"ok": True, "preview": {"kind": "xlsx", "sheets": sheets}}
        return {"ok": True, "preview": {"kind": "unsupported", "reason": "无法解析该 Excel 文件"}}
    return {
        "ok": True,
        "preview": {
            "kind": "unsupported",
            "reason": "旧版 .doc / .xls 暂不支持内嵌预览，请下载后打开",
        },
    }


def clear_document_analysis(conn: sqlite3.Connection, code: str, commit: bool = True) -> None:
    atomic_ids = [
        row["atomic_id"]
        for row in conn.execute(
            "SELECT atomic_id FROM atomic_knowledge WHERE document_id = ?", (code,)
        ).fetchall()
    ]
    if atomic_ids:
        placeholders = ",".join("?" for _ in atomic_ids)
        conn.execute(
            f"DELETE FROM triple_evidence WHERE atomic_id IN ({placeholders})",
            atomic_ids,
        )
        conn.execute(
            f"DELETE FROM atomic_entities WHERE atomic_id IN ({placeholders})",
            atomic_ids,
        )
        conn.execute(
            f"DELETE FROM embeddings WHERE owner_kind = 'atomic' AND owner_id IN ({placeholders})",
            atomic_ids,
        )
    conn.execute("DELETE FROM atomic_knowledge WHERE document_id = ?", (code,))
    conn.execute(
        "DELETE FROM triples WHERE triple_id NOT IN (SELECT DISTINCT triple_id FROM triple_evidence)"
    )
    conn.execute(
        "DELETE FROM relations WHERE relation_id NOT IN (SELECT DISTINCT relation_id FROM triples)"
    )
    conn.execute(
        "DELETE FROM entity_aliases WHERE entity_id NOT IN "
        "(SELECT subject_id FROM triples UNION SELECT object_id FROM triples "
        "UNION SELECT entity_id FROM atomic_entities)"
    )
    conn.execute(
        "DELETE FROM entities WHERE entity_id NOT IN "
        "(SELECT subject_id FROM triples UNION SELECT object_id FROM triples "
        "UNION SELECT entity_id FROM atomic_entities)"
    )
    conn.execute(
        "DELETE FROM embeddings WHERE owner_kind IN ('entity','relation') AND owner_id NOT IN "
        "(SELECT entity_id FROM entities UNION SELECT relation_id FROM relations)"
    )
    if commit:
        conn.commit()


def analysis_summary(conn: sqlite3.Connection) -> dict:
    status_rows = conn.execute(
        "SELECT status, COUNT(*) AS n FROM documents GROUP BY status"
    ).fetchall()
    counts = {row["status"]: int(row["n"]) for row in status_rows}
    return {
        "documents": sum(counts.values()),
        "ready": counts.get("ready", 0),
        "parsing": counts.get("parsing", 0),
        "pending": counts.get("pending", 0),
        "error": counts.get("error", 0),
        "atomic_knowledge": int(
            conn.execute("SELECT COUNT(*) AS n FROM atomic_knowledge").fetchone()["n"]
        ),
        "entities": int(
            conn.execute("SELECT COUNT(*) AS n FROM entities").fetchone()["n"]
        ),
        "relations": int(
            conn.execute("SELECT COUNT(*) AS n FROM relations").fetchone()["n"]
        ),
        "triples": int(conn.execute("SELECT COUNT(*) AS n FROM triples").fetchone()["n"]),
    }


def analysis_payload(conn: sqlite3.Connection, code: str) -> dict:
    row = conn.execute(
        "SELECT code, file_name, status, progress, stage, error, parsed_at, "
        "pages, atomic_count, entity_count, relation_count, size_bytes, created_at "
        "FROM documents WHERE code = ?",
        (code,),
    ).fetchone()
    if row is None:
        raise ApiError(404, "资料不存在")
    facts = [
        dict(fact)
        for fact in conn.execute(
            "SELECT atomic_id, fact, kind, ordinal, page, source FROM atomic_knowledge "
            "WHERE document_id = ? ORDER BY ordinal",
            (code,),
        ).fetchall()
    ]
    entities = [
        dict(entity)
        for entity in conn.execute(
            """
            SELECT DISTINCT e.entity_id AS id, e.name, e.type, e.description
            FROM atomic_entities ae
            JOIN entities e ON e.entity_id = ae.entity_id
            JOIN atomic_knowledge a ON a.atomic_id = ae.atomic_id
            WHERE a.document_id = ?
            ORDER BY e.type, e.name
            """,
            (code,),
        ).fetchall()
    ]
    relations = [
        dict(relation)
        for relation in conn.execute(
            """
            SELECT DISTINCT s.name AS subject, r.name AS relation, o.name AS object,
                   r.definition, t.triple_id
            FROM atomic_knowledge a
            JOIN triple_evidence te ON te.atomic_id = a.atomic_id
            JOIN triples t ON t.triple_id = te.triple_id
            JOIN relations r ON r.relation_id = t.relation_id
            JOIN entities s ON s.entity_id = t.subject_id
            JOIN entities o ON o.entity_id = t.object_id
            WHERE a.document_id = ?
            ORDER BY s.name, r.name, o.name
            """,
            (code,),
        ).fetchall()
    ]
    return {
        "document": dict(row),
        "facts": facts,
        "entities": entities,
        "relations": relations,
    }


def set_parse_progress(
    conn: sqlite3.Connection, code: str, progress: int, stage: str, error: str = ""
) -> None:
    conn.execute(
        "UPDATE documents SET status = 'parsing', progress = ?, stage = ?, error = ? WHERE code = ?",
        (progress, stage, error, code),
    )
    conn.commit()


def persist_analysis(
    conn: sqlite3.Connection,
    code: str,
    facts: list[dict],
    entities: list[dict],
    relations: list[dict],
    triples: list[dict],
    embeddings: list[dict] | None = None,
    aliases: list[dict] | None = None,
) -> None:
    clear_document_analysis(conn, code, commit=False)
    for fact in facts:
        ordinal = int(fact.get("ordinal", 0))
        atomic_id = f"a-{code}-{ordinal:03d}"
        fact["atomic_id"] = atomic_id
        conn.execute(
            "INSERT OR REPLACE INTO atomic_knowledge "
            "(atomic_id, document_id, fact, kind, ordinal, page, source) VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                atomic_id,
                code,
                fact["fact"],
                fact.get("kind", "technical"),
                ordinal,
                int(fact.get("page", 0)),
                fact.get("source", ""),
            ),
        )
        for entity_id in fact.get("entity_ids") or []:
            conn.execute(
                "INSERT OR IGNORE INTO atomic_entities (atomic_id, entity_id) VALUES (?, ?)",
                (atomic_id, entity_id),
            )
    for entity in entities:
        conn.execute(
            "INSERT INTO entities (entity_id, name, type, description) VALUES (?, ?, ?, ?) "
            "ON CONFLICT(entity_id) DO UPDATE SET type = excluded.type, description = excluded.description",
            (
                entity["entity_id"],
                entity["name"],
                entity.get("type", ""),
                entity.get("description", ""),
            ),
        )
    for relation in relations:
        conn.execute(
            "INSERT OR REPLACE INTO relations (relation_id, name, definition) VALUES (?, ?, ?)",
            (
                relation["relation_id"],
                relation["name"],
                relation.get("definition", ""),
            ),
        )
    for triple in triples:
        conn.execute(
            "INSERT OR REPLACE INTO triples (triple_id, subject_id, relation_id, object_id) "
            "VALUES (?, ?, ?, ?)",
            (
                triple["triple_id"],
                triple["subject_id"],
                triple["relation_id"],
                triple["object_id"],
            ),
        )
        for ordinal in triple.get("evidence", []):
            conn.execute(
                "INSERT OR IGNORE INTO triple_evidence (triple_id, atomic_id) VALUES (?, ?)",
                (triple["triple_id"], f"a-{code}-{int(ordinal):03d}"),
            )
    for alias in aliases or []:
        conn.execute(
            "INSERT OR IGNORE INTO entity_aliases (entity_id, alias) VALUES (?, ?)",
            (alias["entity_id"], alias["alias"]),
        )
    for embedding in embeddings or []:
        vector = embedding.get("vector") or []
        if not vector:
            continue
        conn.execute(
            "INSERT OR REPLACE INTO embeddings (owner_kind, owner_id, dim, vector) VALUES (?, ?, ?, ?)",
            (
                embedding["owner_kind"],
                embedding["owner_id"],
                len(vector),
                struct.pack(f"<{len(vector)}f", *[float(value) for value in vector]),
            ),
        )
    conn.execute(
        "UPDATE documents SET status = 'ready', progress = 100, stage = '解析完成', "
        "atomic_count = ?, entity_count = ?, relation_count = ?, error = '', "
        "parsed_at = datetime('now', 'localtime') WHERE code = ?",
        (len(facts), len(entities), len(triples), code),
    )
    conn.commit()


def _parse_worker(code: str) -> None:
    conn = None
    usage_before = LLM_USAGE.as_dict()
    try:
        conn = connect()
        row = document_row(conn, code)
        path = document_path(row)

        # 重新解析时先清掉该资料的旧派生产物；LLM 规范化不应把本资料旧实体当作候选。
        clear_document_analysis(conn, code, commit=False)
        conn.execute(
            "UPDATE documents SET status = 'parsing', progress = 3, stage = '准备解析', "
            "atomic_count = 0, entity_count = 0, relation_count = 0, error = '' WHERE code = ?",
            (code,),
        )
        conn.commit()

        def progress(stage: str, percent: int) -> None:
            set_parse_progress(conn, code, max(1, min(99, percent)), stage)

        result = run_extraction(conn, code, path, row["file_name"], progress)
        if not result.facts:
            raise ValueError("LLM 未抽到可用的原子事实")
        persist_analysis(
            conn,
            code,
            result.facts,
            result.entities,
            result.relations,
            result.triples,
            embeddings=result.embeddings,
            aliases=result.aliases,
        )
    except Exception as exc:  # noqa: BLE001
        if conn is not None:
            conn.execute(
                "UPDATE documents SET status = 'error', progress = 0, stage = '解析失败', "
                "error = ? WHERE code = ?",
                (str(exc)[:300], code),
            )
            conn.commit()
    finally:
        usage_after = LLM_USAGE.as_dict()
        print(
            "[parse-usage] code=%s calls=%s prompt_tokens=%s completion_tokens=%s"
            % (
                code,
                usage_after["calls"] - usage_before["calls"],
                usage_after["prompt_tokens"] - usage_before["prompt_tokens"],
                usage_after["completion_tokens"] - usage_before["completion_tokens"],
            ),
            flush=True,
        )
        if conn is not None:
            conn.close()
        with PARSING_LOCK:
            PARSING_ACTIVE.discard(code)


def delete_analysis_batch(codes: list[str]) -> dict:
    normalized: list[str] = []
    for code in codes:
        value = str(code or "").strip()
        if value and value not in normalized:
            normalized.append(value)
    if not normalized:
        conn = connect()
        try:
            documents = list_documents(conn)
        finally:
            conn.close()
        return {"deleted": [], "skipped": [], "count": 0, "documents": documents}
    conn = connect()
    try:
        with PARSING_LOCK:
            if PARSING_BATCH_ACTIVE or any(code in PARSING_ACTIVE for code in normalized):
                raise ApiError(409, "资料正在解析，请等待完成后再删除解析数据")
            deleted: list[str] = []
            skipped: list[str] = []
            for code in normalized:
                row = conn.execute(
                    "SELECT status FROM documents WHERE code = ?", (code,)
                ).fetchone()
                if row is None or row["status"] not in ("ready", "error"):
                    skipped.append(code)
                    continue
                clear_document_analysis(conn, code, commit=False)
                conn.execute(
                    "UPDATE documents SET status = 'pending', progress = 0, stage = '', "
                    "atomic_count = 0, entity_count = 0, relation_count = 0, "
                    "parsed_at = '', error = '' WHERE code = ?",
                    (code,),
                )
                deleted.append(code)
            conn.commit()
            documents = list_documents(conn)
        return {
            "deleted": deleted,
            "skipped": skipped,
            "count": len(deleted),
            "documents": documents,
        }
    finally:
        conn.close()


def start_parse(code: str) -> bool:
    conn = connect()
    try:
        document_row(conn, code)
        with PARSING_LOCK:
            if PARSING_BATCH_ACTIVE:
                raise ApiError(409, "批量建图进行中，请等待完成")
            if code in PARSING_ACTIVE:
                return False
            PARSING_ACTIVE.add(code)
        conn.execute(
            "UPDATE documents SET status = 'parsing', progress = 3, stage = '准备解析', "
            "error = '' WHERE code = ?",
            (code,),
        )
        conn.commit()
    finally:
        conn.close()
    thread = threading.Thread(target=_parse_worker, args=(code,), daemon=True)
    thread.start()
    return True


def _parse_batch_worker(codes: list[str]) -> None:
    global PARSING_BATCH_ACTIVE
    try:
        for code in codes:
            conn = connect()
            try:
                row = conn.execute(
                    "SELECT code, status FROM documents WHERE code = ?", (code,)
                ).fetchone()
                if row is None or row["status"] not in ("pending", "error"):
                    continue
                conn.execute(
                    "UPDATE documents SET status = 'parsing', progress = 3, stage = '准备解析', "
                    "error = '' WHERE code = ?",
                    (code,),
                )
                conn.commit()
            finally:
                conn.close()
            with PARSING_LOCK:
                if code in PARSING_ACTIVE:
                    continue
                PARSING_ACTIVE.add(code)
            _parse_worker(code)
    finally:
        with PARSING_LOCK:
            PARSING_BATCH_ACTIVE = False


def start_parse_batch(codes: list[str]) -> dict:
    global PARSING_BATCH_ACTIVE
    normalized: list[str] = []
    for code in codes:
        value = str(code or "").strip()
        if value and value not in normalized:
            normalized.append(value)
    if not normalized:
        return {"started": False, "count": 0, "codes": []}

    conn = connect()
    try:
        placeholders = ",".join("?" for _ in normalized)
        rows = conn.execute(
            f"SELECT code, status FROM documents WHERE code IN ({placeholders})",
            normalized,
        ).fetchall()
    finally:
        conn.close()
    status_by_code = {row["code"]: row["status"] for row in rows}
    eligible = [
        code
        for code in normalized
        if status_by_code.get(code) in ("pending", "error")
    ]
    if not eligible:
        return {"started": False, "count": 0, "codes": []}

    with PARSING_LOCK:
        if PARSING_BATCH_ACTIVE:
            raise ApiError(409, "已有批量建图任务在运行")
        if PARSING_ACTIVE:
            raise ApiError(409, "已有资料正在解析，请等待完成")
        PARSING_BATCH_ACTIVE = True
    thread = threading.Thread(target=_parse_batch_worker, args=(eligible,), daemon=True)
    thread.start()
    return {"started": True, "count": len(eligible), "codes": eligible}


def recover_interrupted_parses(conn: sqlite3.Connection) -> None:
    conn.execute(
        "UPDATE documents SET status = 'pending', progress = 0, stage = '' WHERE status = 'parsing'"
    )
    conn.commit()


def entity_evidence_payload(conn: sqlite3.Connection, entity_id: str, limit: int = 12) -> dict:
    entity = conn.execute(
        "SELECT entity_id AS id, name, type, description FROM entities WHERE entity_id = ?",
        (entity_id,),
    ).fetchone()
    if entity is None:
        raise ApiError(404, "实体不存在")
    rows = conn.execute(
        """
        SELECT a.atomic_id, a.fact, a.page, a.source,
               d.code AS document_code, d.file_name AS document_name
        FROM atomic_entities ae
        JOIN atomic_knowledge a ON a.atomic_id = ae.atomic_id
        JOIN documents d ON d.code = a.document_id
        WHERE ae.entity_id = ?
        ORDER BY d.file_name, a.ordinal
        LIMIT ?
        """,
        (entity_id, max(1, min(limit, 50))),
    ).fetchall()
    documents: list[dict] = []
    seen_documents: set[str] = set()
    facts: list[dict] = []
    for row in rows:
        if row["document_code"] not in seen_documents:
            seen_documents.add(row["document_code"])
            documents.append(
                {"code": row["document_code"], "file_name": row["document_name"]}
            )
        facts.append(dict(row))
    return {"ok": True, "entity": dict(entity), "documents": documents, "facts": facts}



def graph_payload(conn: sqlite3.Connection, limit: int, code: str | None = None) -> dict:
    if code:
        document_row(conn, code)
        nodes = conn.execute(
            """
            SELECT DISTINCT e.entity_id AS id, e.name AS label, e.type, e.description
            FROM entities e
            JOIN atomic_entities ae ON ae.entity_id = e.entity_id
            JOIN atomic_knowledge a ON a.atomic_id = ae.atomic_id
            WHERE a.document_id = ?
            ORDER BY e.name
            LIMIT ?
            """,
            (code, limit),
        ).fetchall()
        raw_edges = conn.execute(
            """
            SELECT t.triple_id AS id, t.subject_id AS source, t.object_id AS target,
                   r.name AS label, r.definition,
                   COUNT(DISTINCT te.atomic_id) AS evidence
            FROM triples t
            JOIN relations r ON r.relation_id = t.relation_id
            LEFT JOIN triple_evidence te ON te.triple_id = t.triple_id
            WHERE t.triple_id IN (
                SELECT te2.triple_id FROM triple_evidence te2
                JOIN atomic_knowledge a ON a.atomic_id = te2.atomic_id
                WHERE a.document_id = ?
            )
            GROUP BY t.triple_id
            ORDER BY evidence DESC, t.triple_id
            LIMIT ?
            """,
            (code, max(limit * 8, 2000)),
        ).fetchall()
    else:
        nodes = conn.execute(
            "SELECT entity_id AS id, name AS label, type, description FROM entities "
            "ORDER BY entity_id LIMIT ?",
            (limit,),
        ).fetchall()
        raw_edges = conn.execute(
            """
            SELECT t.triple_id AS id, t.subject_id AS source, t.object_id AS target,
                   r.name AS label, r.definition,
                   COUNT(DISTINCT te.atomic_id) AS evidence
            FROM triples t
            JOIN relations r ON r.relation_id = t.relation_id
            LEFT JOIN triple_evidence te ON te.triple_id = t.triple_id
            GROUP BY t.triple_id
            ORDER BY evidence DESC, t.triple_id
            LIMIT ?
            """,
            (max(limit * 8, 2000),),
        ).fetchall()
    node_ids = {row["id"] for row in nodes}
    edges = [
        row
        for row in raw_edges
        if row["source"] in node_ids and row["target"] in node_ids
    ][:limit]
    return {
        "ok": True,
        "nodes": [dict(row) for row in nodes],
        "edges": [dict(row) for row in edges],
        "graph": graph_stats(conn),
    }


class Handler(BaseHTTPRequestHandler):
    server_version = "Aero-Engine-Maintenance-Agent/0.2"
    protocol_version = "HTTP/1.1"

    def _json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _body(self, max_bytes: int = 2 * 1024 * 1024) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > max_bytes:
            raise ApiError(413, "请求体过大")
        raw = self.rfile.read(length)
        try:
            value = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ApiError(400, "请求体不是合法 JSON") from exc
        if not isinstance(value, dict):
            raise ApiError(400, "请求体必须是对象")
        return value

    def _ndjson_event(self, payload: dict) -> None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8") + b"\n"
        self.wfile.write(f"{len(data):X}\r\n".encode("ascii") + data + b"\r\n")
        self.wfile.flush()

    def _stream_answer(self, query: str, mode: str, fresh: bool, context: dict | None, images: list | None) -> None:
        self.send_response(200)
        self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        conn = connect()
        try:
            def progress(phase: str, label: str) -> None:
                self._ndjson_event({"type": "phase", "phase": phase, "label": label})

            try:
                result = answer_query_rag(conn, query, mode, fresh=fresh, context=context, images=images, progress=progress)
            except ValueError as exc:
                self._ndjson_event({"type": "error", "error": str(exc)})
            except Exception as exc:  # noqa: BLE001
                self._ndjson_event({"type": "error", "error": f"分析失败：{type(exc).__name__}"})
            else:
                self._ndjson_event({"type": "result", "data": result})
        finally:
            conn.close()
            try:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except OSError:
                pass
            self.close_connection = True

    def _folders_response(self, status: int = 200) -> None:
        conn = connect()
        try:
            self._json(status, {"ok": True, "folders": list_folders(conn)})
        finally:
            conn.close()

    def _handle_error(self, exc: Exception) -> None:
        if isinstance(exc, ApiError):
            self._json(exc.status, {"ok": False, "error": exc.message})
        else:
            self._json(500, {"ok": False, "error": str(exc)})

    def _send_file(self, path: Path, content_type: str, filename: str, inline: bool) -> None:
        data = path.read_bytes()
        total = len(data)
        start = 0
        end = total - 1
        status = 200
        range_header = self.headers.get("Range")
        if range_header:
            match = re.fullmatch(r"bytes=(\d*)-(\d*)", range_header.strip())
            if match:
                if match.group(1):
                    start = int(match.group(1))
                    end = int(match.group(2)) if match.group(2) else total - 1
                elif match.group(2):
                    start = max(0, total - int(match.group(2)))
                end = min(end, total - 1)
                if start >= total or start > end:
                    self.send_response(416)
                    self.send_header("Content-Range", f"bytes */{total}")
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                status = 206

        body = data[start : end + 1]
        disposition = "inline" if inline else "attachment"
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Cache-Control", "private, max-age=300")
        self.send_header(
            "Content-Disposition",
            f"{disposition}; filename*=UTF-8''{quote(filename)}",
        )
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{total}")
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:  # noqa: N802
        url = urlparse(self.path)
        query = parse_qs(url.query)
        try:
            conn = connect()
            try:
                doc_prefix = "/api/library/documents/"
                if url.path.startswith(doc_prefix):
                    rest = url.path[len(doc_prefix):]
                    if rest.endswith("/file"):
                        code = rest[:-5]
                        row = document_row(conn, code)
                        path = document_path(row)
                        content_type = MIME_TYPES.get(
                            path.suffix.lower(), "application/octet-stream"
                        )
                        download = (query.get("download") or ["0"])[0] == "1"
                        return self._send_file(
                            path, content_type, row["file_name"], inline=not download
                        )
                    if rest.endswith("/preview"):
                        code = rest[:-8]
                        return self._json(200, preview_payload(conn, code))
                    if rest.endswith("/analysis"):
                        code = rest[:-9]
                        return self._json(200, {"ok": True, **analysis_payload(conn, code)})
                if url.path == "/api/library/analysis/summary":
                    return self._json(200, {"ok": True, "summary": analysis_summary(conn)})
                if url.path == "/api/kg/health":
                    return self._json(
                        200,
                        {
                            "ok": True,
                            "graph": graph_stats(conn),
                            "service": "aero-engine-maintenance-agent",
                        },
                    )
                if url.path == "/api/kg/stats":
                    return self._json(
                        200,
                        {
                            "ok": True,
                            "documents": list_documents(conn),
                            "graph": graph_stats(conn),
                            "retrievals": [],
                        },
                    )
                if url.path == "/api/kg/evidence":
                    entity_id = (query.get("entityId") or [""])[0]
                    if not entity_id:
                        return self._json(400, {"ok": False, "error": "entityId required"})
                    return self._json(200, entity_evidence_payload(conn, entity_id))
                if url.path == "/api/kg/page-image":
                    code = (query.get("code") or [""])[0]
                    try:
                        page = int((query.get("page") or ["0"])[0])
                    except ValueError:
                        page = 0
                    image_path = page_media.page_image_path(conn, code, page)
                    if image_path is None:
                        return self._json(404, {"ok": False, "error": "page image not found"})
                    body = image_path.read_bytes()
                    self.send_response(200)
                    self.send_header("Content-Type", "image/png")
                    self.send_header("Content-Length", str(len(body)))
                    self.send_header("Cache-Control", "public, max-age=3600")
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if url.path == "/api/kg/graph":
                    limit = int(query.get("limit", ["2000"])[0])
                    code = (query.get("code") or [None])[0]
                    return self._json(
                        200, graph_payload(conn, max(1, min(limit, 5000)), code)
                    )
                if url.path == "/api/library/folders":
                    return self._json(200, {"ok": True, "folders": list_folders(conn)})
                if url.path == "/api/library/documents":
                    folder_id = (query.get("folderId") or ["all"])[0]
                    return self._json(
                        200,
                        {"ok": True, "documents": list_documents(conn, folder_id)},
                    )
                if url.path == "/api/kg/document":
                    code = (query.get("code") or [""])[0]
                    row = conn.execute(
                        "SELECT code, file_name, pages, atomic_count, folder_id "
                        "FROM documents WHERE code = ?",
                        (code,),
                    ).fetchone()
                    if row is None:
                        return self._json(404, {"ok": False, "error": "document not found"})
                    return self._json(200, {"ok": True, "document": dict(row), "atoms": []})
                return self._json(404, {"ok": False, "error": "not found"})
            finally:
                conn.close()
        except Exception as exc:  # noqa: BLE001
            return self._handle_error(exc)

    def do_POST(self) -> None:  # noqa: N802
        try:
            path = urlparse(self.path).path
            doc_prefix = "/api/library/documents/"
            if path == "/api/library/analysis/delete-batch":
                body = self._body()
                codes = body.get("codes") or []
                if not isinstance(codes, list):
                    raise ApiError(400, "codes 必须是资料 code 数组")
                result = delete_analysis_batch([str(code) for code in codes][:200])
                return self._json(200, {"ok": True, **result})
            if path == "/api/library/parse-batch":
                body = self._body()
                codes = body.get("codes") or []
                if not isinstance(codes, list):
                    raise ApiError(400, "codes 必须是资料 code 数组")
                result = start_parse_batch([str(code) for code in codes][:200])
                return self._json(202, {"ok": True, **result})
            if path.startswith(doc_prefix) and path.endswith("/parse"):
                code = path[len(doc_prefix):-6]
                started = start_parse(code)
                return self._json(202, {"ok": True, "started": started})
            if self.path == "/api/library/documents":
                body = self._body(max_bytes=40 * 1024 * 1024)
                encoded = str(body.get("dataBase64") or "")
                if not encoded:
                    raise ApiError(400, "缺少文件内容")
                try:
                    data = base64.b64decode(encoded, validate=True)
                except Exception as exc:  # noqa: BLE001
                    raise ApiError(400, "文件内容不是合法 base64") from exc
                conn = connect()
                try:
                    code = create_document(
                        conn,
                        str(body.get("fileName") or ""),
                        str(body.get("folderId") or UNCATEGORIZED_ID),
                        data,
                        replace=bool(body.get("replace")),
                    )
                    documents = list_documents(conn)
                finally:
                    conn.close()
                return self._json(201, {"ok": True, "code": code, "documents": documents})
            if self.path == "/api/library/folders":
                body = self._body()
                conn = connect()
                try:
                    create_folder(conn, body.get("name", ""), body.get("parentId"))
                finally:
                    conn.close()
                return self._folders_response(201)
            if path in ("/api/kg/ask", "/api/kg/risk"):
                body = self._body()
                query = str(body.get("query") or "").strip()
                if not query:
                    raise ApiError(400, "请输入问题或事件描述")
                if len(query) > 4000:
                    raise ApiError(400, "问题或事件描述过长")
                mode = "risk" if path == "/api/kg/risk" else "ask"
                fresh = bool(body.get("fresh"))
                if body.get("stream"):
                    self._stream_answer(query, mode, fresh, body.get("context"), body.get("images"))
                    return
                conn = connect()
                try:
                    try:
                        result = answer_query_rag(conn, query, mode, fresh=fresh, context=body.get('context'), images=body.get('images'))
                    except ValueError as exc:
                        raise ApiError(400, str(exc)) from exc
                finally:
                    conn.close()
                return self._json(200, result)
            return self._json(404, {"ok": False, "error": "not found"})
        except Exception as exc:  # noqa: BLE001
            return self._handle_error(exc)

    def do_PATCH(self) -> None:  # noqa: N802
        try:
            path = urlparse(self.path).path
            doc_prefix = "/api/library/documents/"
            if path.startswith(doc_prefix):
                code = path[len(doc_prefix):]
                body = self._body()
                target = str(body.get("folderId") or "")
                if not target:
                    raise ApiError(400, "缺少目标文件夹")
                conn = connect()
                try:
                    move_document(conn, code, target)
                    documents = list_documents(conn)
                finally:
                    conn.close()
                return self._json(200, {"ok": True, "documents": documents})
            prefix = "/api/library/folders/"
            if not path.startswith(prefix):
                return self._json(404, {"ok": False, "error": "not found"})
            folder_id = path[len(prefix):]
            body = self._body()
            conn = connect()
            try:
                if "name" in body:
                    rename_folder(conn, folder_id, body.get("name", ""))
                if "parentId" in body:
                    parent_id = body.get("parentId")
                    move_folder(conn, folder_id, str(parent_id) if parent_id else None)
            finally:
                conn.close()
            return self._folders_response(200)
        except Exception as exc:  # noqa: BLE001
            return self._handle_error(exc)

    def do_DELETE(self) -> None:  # noqa: N802
        try:
            path = urlparse(self.path).path
            doc_prefix = "/api/library/documents/"
            if path.startswith(doc_prefix):
                rest = path[len(doc_prefix):]
                if rest.endswith("/analysis"):
                    code = rest[:-9]
                    with PARSING_LOCK:
                        if PARSING_BATCH_ACTIVE or code in PARSING_ACTIVE:
                            raise ApiError(409, "资料正在解析，请等待完成后再删除解析数据")
                    conn = connect()
                    try:
                        document_row(conn, code)
                        clear_document_analysis(conn, code, commit=False)
                        conn.execute(
                            "UPDATE documents SET status = 'pending', progress = 0, stage = '', "
                            "atomic_count = 0, entity_count = 0, relation_count = 0, "
                            "parsed_at = '', error = '' WHERE code = ?",
                            (code,),
                        )
                        conn.commit()
                        documents = list_documents(conn)
                    finally:
                        conn.close()
                    return self._json(200, {"ok": True, "documents": documents})
                code = rest
                conn = connect()
                try:
                    delete_document(conn, code)
                    documents = list_documents(conn)
                finally:
                    conn.close()
                return self._json(200, {"ok": True, "documents": documents})
            prefix = "/api/library/folders/"
            if not path.startswith(prefix):
                return self._json(404, {"ok": False, "error": "not found"})
            folder_id = path[len(prefix):]
            conn = connect()
            try:
                delete_folder(conn, folder_id)
            finally:
                conn.close()
            return self._folders_response(200)
        except Exception as exc:  # noqa: BLE001
            return self._handle_error(exc)

    def log_message(self, fmt: str, *args) -> None:
        print(f"[api] {self.address_string()} {fmt % args}")


def _preload_rag() -> None:
    """Read existing data in the background; do not defer this work to the user."""
    started=time.perf_counter()
    conn=None
    try:
        conn=sqlite3.connect(f'file:{DB_PATH.as_posix()}?mode=ro',uri=True)
        conn.row_factory=sqlite3.Row
        preload_index(conn)
        print(f'[rag] local index ready in {round((time.perf_counter()-started)*1000)}ms',flush=True)
    except Exception as exc:  # Queries retain their existing lazy-load fallback.
        print(f'[rag] local preload failed: {type(exc).__name__}',flush=True)
    finally:
        if conn is not None:conn.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Aero-Engine Maintenance Agent API")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--host", default="127.0.0.1")
    args = parser.parse_args()

    conn = connect()
    migrate_uploads(conn)
    recover_interrupted_parses(conn)
    stats = graph_stats(conn)
    folders = list_folders(conn)
    conn.close()
    server = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"Aero-Engine Maintenance Agent API on http://{args.host}:{args.port}")
    print(f"db: {DB_PATH}")
    print(f"uploads: {UPLOAD_DIR}")
    print(f"empty state: {json.dumps(stats, ensure_ascii=False)}")
    print(f"folders: {json.dumps(folders, ensure_ascii=False)}")
    threading.Thread(target=_preload_rag,daemon=True,name='rag-local-preload').start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nstopping…")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
