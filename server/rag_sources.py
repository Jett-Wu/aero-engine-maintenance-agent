"""Local, deterministic original-source cache. No model calls or KG migrations.

PDF/Word evidence is a complete page; spreadsheets retain actual XML row numbers.
The source file fingerprint invalidates both disk and in-memory derived data.
"""
from __future__ import annotations

import hashlib
import json
import re
import shutil
import sqlite3
import tempfile
import threading
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

try:
    import analysis
except ImportError:
    from server import analysis

ROOT = Path(__file__).resolve().parent.parent
UPLOAD = ROOT / 'upload'
CACHE = ROOT / 'server/data/source_text'
VERSION = 1
_LOCK = threading.RLock()
_MEMORY: dict[str, tuple[str, dict]] = {}
_NS = {'s': 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'}
_RID = re.compile(r'(?<![A-Z0-9])[A-Z]{2,8}[-_]?[0-9*]{8,}(?![A-Z0-9*])', re.I)
_HYPHENS = str.maketrans({'–':'-', '—':'-', '‑':'-', '−':'-', '－':'-'})
_MODEL = re.compile(r'(?<![A-Z0-9])(?:CFM\s*56(?:\s*-\s*\d+[A-Z]?)?|LEAP(?:\s*-\s*1[ABC](?:\d{2})?)?|GEnx(?:\s*-\s*\d+[A-Z0-9/-]*)?|GE90(?:\s*-\s*\d+[A-Z0-9]*)?|TRENT\s*(?:XWB(?:\s*-\s*\d+)?|\d+[A-Z0-9]*)|PW(?:1100G(?:-JM)?|1500G|1900G|4000)|V2500)(?![A-Z0-9])', re.I)


def models(text: str) -> tuple[str, ...]:
    return tuple(dict.fromkeys(re.sub(r'\s+', '', m.group()).upper() for m in _MODEL.finditer((text or '').translate(_HYPHENS))))


def model_matches(left: str, right: str) -> bool:
    """Family/subtype compatibility for retrieval, not engineering applicability."""
    def family(model):return re.sub(r'^(LEAP-1[ABC])\d{2}$',r'\1',model)
    return (left == right or left==family(right) or right==family(left) or
            (left in {'LEAP', 'CFM56'} and right.startswith(left + '-')) or
            (right in {'LEAP', 'CFM56'} and left.startswith(right + '-')))


def path_for(row: dict) -> Path | None:
    stored = str(row.get('stored_name') or '')
    if not stored:
        return None
    path = (UPLOAD / stored).resolve()
    return path if path.is_relative_to(UPLOAD.resolve()) and path.is_file() else None


def fingerprint(row: dict) -> str:
    path = path_for(row)
    if path is None:
        return 'missing'
    stat = path.stat()
    version = VERSION + (4 if path.suffix.lower()=='.xlsx' else 0)
    return hashlib.sha256(f'{version}|{path}|{stat.st_size}|{stat.st_mtime_ns}'.encode()).hexdigest()


def _xlsx(path: Path) -> list[dict]:
    """Keep XML row/cell references, including gaps, without inferred row offsets."""
    records: list[dict] = []
    with zipfile.ZipFile(path) as archive:
        strings = analysis._xlsx_shared_strings(archive)
        book = ET.fromstring(archive.read('xl/workbook.xml'))
        rels = ET.fromstring(archive.read('xl/_rels/workbook.xml.rels'))
        targets = {x.get('Id'): x.get('Target', '') for x in rels}
        for sheet in book.findall('s:sheets/s:sheet', _NS):
            name = sheet.get('name') or 'Sheet1'
            rid = sheet.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
            target = targets.get(rid, '')
            target = target.lstrip('/') if target.startswith('/') else 'xl/' + target
            if target not in archive.namelist():
                continue
            rows = ET.fromstring(archive.read(target))
            headers: dict[str, str] = {}
            for row in rows.findall('s:sheetData/s:row', _NS):
                cells: dict[str, str] = {}
                for cell in row.findall('s:c', _NS):
                    ref = cell.get('r', '')
                    col = re.sub(r'\d', '', ref)
                    value = cell.findtext('s:v', '', _NS)
                    if cell.get('t') == 's':
                        value = strings[int(value)] if value.isdigit() and int(value) < len(strings) else ''
                    elif cell.get('t') == 'inlineStr':
                        value = ''.join(x.text or '' for x in cell.findall('.//s:t', _NS))
                    if value.strip():
                        cells[col] = value.strip()
                if not cells:
                    continue
                if any(label in ('报告编号','编号','标题','报告描述','处理结论','机型','机号') for label in cells.values()) and all(len(value)<40 for value in cells.values()):
                    headers = cells
                    continue
                number=int(row.get('r') or 0)
                lines=[]
                descriptions={headers.get(col): (col,value) for col,value in cells.items() if headers.get(col) in ('报告描述','原始报告描述')}
                same_descriptions=(len(descriptions)==2 and descriptions['报告描述'][1]==descriptions['原始报告描述'][1])
                for col,value in cells.items():
                    label=headers.get(col,'')
                    if any(word in label for word in ('报告人','处理人','评估人','填写人','邮箱','电话','联系方式')):continue
                    if same_descriptions and label=='原始报告描述':continue
                    ref=f'{col}{number}'
                    if same_descriptions and label=='报告描述':
                        ref+=f"/{descriptions['原始报告描述'][0]}{number}"
                        label='报告描述/原始报告描述'
                    lines.append(ref+(f' ({label})' if label else '')+f': {value}')
                text='\n'.join(lines)
                # Only the key column identifies this report. IDs cited inside
                # a description/response belong to other reports.
                primary = next((value for col,value in cells.items() if headers.get(col)=='报告编号'), '')
                title = next((value for col,value in cells.items() if headers.get(col)=='标题'), '')
                records.append({'sheet': name, 'row': number, 'text': text,
                                'ids': _RID.findall(primary), 'title': title})
    return records


def load(row: dict) -> dict:
    code = str(row['code']); stamp = fingerprint(row)
    with _LOCK:
        cached = _MEMORY.get(code)
        if cached and cached[0] == stamp:
            return cached[1]
        result = {'pages': {}, 'records': [], 'fingerprint': stamp}
        path = path_for(row)
        if path is None:
            return result
        disk = CACHE / (hashlib.sha256(code.encode()).hexdigest()[:24] + '.json')
        try:
            saved = json.loads(disk.read_text(encoding='utf-8'))
            if saved.get('fingerprint') == stamp:
                _MEMORY[code] = (stamp, saved)
                return saved
        except (OSError, ValueError):
            pass
        try:
            if path.suffix.lower() == '.xlsx':
                result['records'] = _xlsx(path)
            else:
                converted = None
                if path.suffix.lower() in {'.doc', '.docx'}:
                    converted = analysis.convert_word_to_pdf(path)
                try:
                    pages = analysis.extract_pages(converted or path, 'source.pdf' if converted else path.name)
                    result['pages'] = {str(page): text.strip() for page, text in pages if text.strip()}
                finally:
                    if converted:
                        temp_dir = converted.parent.resolve()
                        if temp_dir.is_relative_to(Path(tempfile.gettempdir()).resolve()) and temp_dir.name.startswith('engine-maintenance-word-'):
                            shutil.rmtree(temp_dir)
            CACHE.mkdir(parents=True, exist_ok=True)
            temp = disk.with_suffix('.tmp')
            temp.write_text(json.dumps(result, ensure_ascii=False), encoding='utf-8')
            temp.replace(disk)
        except Exception as exc:
            # Never present a failed extraction as original source or leak document contents.
            result['error'] = type(exc).__name__
        if not result.get('error'):
            _MEMORY[code] = (stamp, result)
        return result


def original(source: dict, page: int, fact: str) -> tuple[str, str]:
    if page > 0:
        text = source.get('pages', {}).get(str(page), '')
        return text, f'第 {page} 页' if text else ''
    identifiers = set(_RID.findall(fact))
    if identifiers:
        if '_id_index' not in source:
            index: dict[str, list[dict]] = {}
            for record in source.get('records', []):
                for identifier in record['ids']:
                    index.setdefault(identifier, []).append(record)
            source['_id_index'] = index
        matches = []
        for identifier in identifiers:
            for record in source['_id_index'].get(identifier, []):
                if record not in matches:matches.append(record)
        if len(matches) == 1:
            record = matches[0]
            return record['text'], f"{record['sheet']} 第{record['row']}行"
    # Do not guess a record or page from a broad chunk/semantic similarity.
    return '', ''


def scope(text: str, hint: str = '') -> tuple[str, ...]:
    """Single-page scope, never document-wide model frequency."""
    found = models(text)
    explicit = models(hint)
    if len(found) > 1 and explicit:
        matching = tuple(x for x in explicit if x in found)
        if matching:
            return matching
    return found


def scoped_text(text: str, target: str) -> str:
    """Bind statements to local model headings, rather than unioning a page.

    On a single-model page the scope is unambiguous. On mixed pages a model
    mention starts a block; a new model replaces it. Ambiguous shared blocks
    cannot establish a subtype's own numeric rule.
    """
    text = '\n'.join(line for line in text.splitlines()
                     if not re.search(r'trademarks?|proprietary|subject to restrictions',line,re.I))
    found = models(text)
    # A symposium family header plus its sole concrete subtype is one scope.
    concrete=tuple(m for m in found if m not in {'CFM56','LEAP'})
    if len(concrete)==1 and all(m==concrete[0] or
            (m in {'CFM56','LEAP'} and concrete[0].startswith(m+'-')) for m in found):
        found=concrete
    def applies(model):
        return model == target or (target in {'LEAP','CFM56'} and model.startswith(target+'-'))
    if len(found) <= 1:
        return text if found and applies(found[0]) else ''
    active = (); result = []
    for part in re.split(r'[\n；;。]',text):
        local = models(part)
        heading=_MODEL.match(part.strip().translate(_HYPHENS))
        field=re.match(r'\s*(?:model|engine|applicability|适用机型|型号)\s*[:：=]',part,re.I)
        if local and (heading or field):active = local
        if active and all(applies(m) for m in active):result.append(part)
    return '\n'.join(result)


def signature(conn: sqlite3.Connection) -> str:
    rows = conn.execute("SELECT code, stored_name FROM documents WHERE status='ready' ORDER BY code").fetchall()
    return hashlib.sha256('|'.join(f"{r['code']}:{fingerprint(dict(r))}" for r in rows).encode()).hexdigest()[:20]
