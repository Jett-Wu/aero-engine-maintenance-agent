"""原子事实联合抽取管线（ATOM/EDC 的最小实现）。

设计取舍（奥卡姆）：
- 一个页面/记录块只调用一次多模态 base model，一次性产出“原子事实 + 实体 + 关系”；
- 规范化只做一次批量 EDC canonicalize + 确定性同名/同关系定义合并，不做逐实体 LLM 判定；
- 向量只用于存储与后续检索，不参与抽取链路。

PAGE-RAG 的页面级证据单元在这里对应到“页/记录块”，保留页码/行号，便于后续证据回溯。
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import sqlite3
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

import analysis
from embeddings import EmbeddingClient
from llm import LLMClient, LLMError
from prompts import ATOM_CANONICALIZE, ATOM_EXTRACT, ATOM_EXTRACT_HISTORY, render

ProgressFn = Callable[[str, int], None]

BOILERPLATE = re.compile(
    r"(Proprietary(?: Information)?|subject to restrictions|All rights reserved|Copyright|"
    r"trademarks? of |export control|Unauthorized export|reproduced without|"
    r"仅供|版权所有|商标|合资公司|复制|出口管制|未经授权|保密|免责声明|法律声明)",
    re.IGNORECASE,
)
#: 非封面页的会议/页码/文档编号属于页眉元信息，不作为工程事实。
META_FACT = re.compile(
    r"(\b(?:meeting|symposium)\b|会议|演讲者|报告人|页码|文档编号|页面标题|本页标题|标题为|文档标题)",
    re.IGNORECASE,
)
#: “labeled as / annotated with”是图注元信息，不是工程关系；事实仍保留，图边不落库。
LABEL_RELATIONS = {"labeled as", "labelled as", "annotated with", "annotated as"}
#: 短事实不一律丢弃：带句末标点、数字、否定/状态词的小事实通常是有效事件（如“灭火系统未激活。”）。
SHORT_FACT_HINT = re.compile(
    r"[。.!?；;]|\d|未|不|无|没有|泄漏|渗漏|裂纹|故障|失效|损伤|起火|激活|关闭|打开|拆除|安装"
    r"|\b(?:not|no|without|failed|failure|leak|fault|crack|damage|removed|installed|activated|inactive)\b",
    re.IGNORECASE,
)
#: 页级短标题判断不能把页脚页码当成有效事实信号。
PAGE_FACT_HINT = re.compile(
    r"[。.!?；;]|未|不|无|没有|泄漏|渗漏|裂纹|故障|失效|损伤|起火|激活|关闭|打开|拆除|安装"
    r"|\b(?:not|no|without|failed|failure|leak|fault|crack|damage|removed|installed|activated|inactive)\b",
    re.IGNORECASE,
)
#: 视觉页渲染分辨率；普通 PDF 保持 100，Word 转 PDF 的截图页用更高 DPI 读准件号和小字。
PAGE_IMAGE_DPI = 100
WORD_PAGE_IMAGE_DPI = 200
WORKERS = 16
#: 单次 canonicalize 的实体 JSON 上限；超过才分批，普通文档仍是一次调用。
CANONICALIZE_MAX_CHARS = 40000
#: Excel 只按“字符预算”切记录块，不按固定行数/块数截断；所有非空 sheet、所有行都处理。
EXCEL_UNIT_MAX_CHARS = 40000


@dataclass
class Unit:
    text: str
    page: int
    source: str
    kind: str = "technical"
    image: bytes | None = None


@dataclass
class Atom:
    fact: str
    page: int
    source: str
    kind: str
    applicability: list[str]
    entities: list[dict]
    triples: list[dict]
    ordinal: int = 0
    entity_ids: list[str] = field(default_factory=list)


@dataclass
class Result:
    facts: list[dict]
    entities: list[dict]
    relations: list[dict]
    triples: list[dict]
    embeddings: list[dict]
    aliases: list[dict]
    stats: dict


def _clean(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").replace("\u00ad", " ").replace("\ufffd", " ")).strip()


def _normalize_relation_name(name: str) -> str:
    """只消除大小写、下划线和连字符造成的格式差异；不做同义词/schema 归并。"""
    value = _clean(name).casefold().replace("_", " ").replace("-", " ")
    return re.sub(r"\s+", " ", value).strip()


def _relation_key(name: str, definition: str) -> str:
    return f"{_normalize_relation_name(name)}|{_normalize_relation_name(definition or name)}"


def _is_informative_fact(fact: str) -> bool:
    value = _clean(fact)
    if len(value) < 4:
        return False
    if len(value) < 12 and not SHORT_FACT_HINT.search(value):
        return False
    if BOILERPLATE.search(value):
        return False
    if re.match(r"^(该页|本页)", value):
        return False
    return True


def _dedupe_atoms(atoms: list[Atom]) -> list[Atom]:
    """同一页内的近重复事实只保留信息更完整的一条；跨页保留证据。"""
    result: list[Atom] = []
    for atom in atoms:
        norm = re.sub(r"[^0-9a-z\u4e00-\u9fff]", "", atom.fact.casefold())
        duplicate = False
        for existing in result:
            if existing.page != atom.page:
                continue
            other = re.sub(r"[^0-9a-z\u4e00-\u9fff]", "", existing.fact.casefold())
            if not norm or not other:
                continue
            shorter, longer = (norm, other) if len(norm) <= len(other) else (other, norm)
            if shorter in longer and len(shorter) >= 0.82 * len(longer):
                duplicate = True
                break
        if not duplicate:
            result.append(atom)
    return result


def _nonempty_cells(row: list[str]) -> list[str]:
    return [cell.strip() for cell in row if cell.strip()]


def _excel_row_line(row_index: int, values: list[str], headers: list[str]) -> str:
    """按“字段：值”输出，并略去同一行里重复的长文本（不丢信息，只去重）。"""
    seen: set[str] = set()
    parts: list[str] = []
    for index, value in enumerate(values):
        value = value.strip()
        if not value:
            continue
        if len(value) >= 16 and value in seen:
            continue
        seen.add(value)
        field = headers[index].strip() if index < len(headers) and headers[index].strip() else f"列{index + 1}"
        parts.append(f"{field}：{value}")
    return f"第{row_index}行：" + " | ".join(parts)


def _excel_layout(rows: list[list[str]]) -> tuple[list[list[str]], list[list[str]], int]:
    """识别表头前的标题行、连续表头行和真实数据起点；识别失败时回退首行表头。"""
    if not rows:
        return [], [], 0
    width = max((len(row) for row in rows), default=1)
    start = 0
    title_rows: list[list[str]] = []
    while start < len(rows):
        nonempty = _nonempty_cells(rows[start])
        if 0 < len(nonempty) <= max(1, width // 5):
            title_rows.append(rows[start])
            start += 1
            continue
        break

    header_rows: list[list[str]] = []
    min_cells = 1 if width <= 2 else max(2, int(width * 0.5))
    # 表头带常见为 1–2 行；最多识别 2 行，第三行起按数据保留，避免把短数据行吞成表头。
    for row in rows[start : start + 2]:
        nonempty = _nonempty_cells(row)
        if len(nonempty) < min_cells:
            break
        lengths = [len(cell) for cell in nonempty]
        if sum(lengths) / len(lengths) > 40 or max(lengths) > 120:
            break
        header_rows.append(row)
    if not header_rows:
        header_rows = [rows[start]] if start < len(rows) else []
    data_start = start + len(header_rows)
    return title_rows, header_rows, data_start


def _build_units(path: Path, file_name: str, *, image_dpi: int = PAGE_IMAGE_DPI) -> list[Unit]:
    suffix = Path(file_name).suffix.lower()
    if suffix in {".doc", ".docx"}:
        pdf_path = analysis.convert_word_to_pdf(path)
        if pdf_path is not None:
            print(f"[word-pdf] converted {path.name} -> {pdf_path}", flush=True)
            try:
                return _build_units(
                    pdf_path,
                    f"{Path(file_name).stem}.pdf",
                    image_dpi=WORD_PAGE_IMAGE_DPI,
                )
            finally:
                shutil.rmtree(pdf_path.parent, ignore_errors=True)
        print(f"[word-pdf] conversion failed, fallback to text: {path.name}", flush=True)
    if suffix == ".xlsx":
        sheets = analysis._xlsx_rows(path)
        if not sheets:
            return []
        units: list[Unit] = []
        for sheet_name, rows in sheets:
            if not rows:
                continue
            title_rows, header_rows, data_start = _excel_layout(rows)
            data_rows = [
                (row_index, [str(cell).strip() for cell in row])
                for row_index, row in enumerate(rows[data_start:], start=data_start + 1)
            ]
            if not data_rows:
                continue
            print(
                f"[xlsx-layout] {sheet_name} title={len(title_rows)} "
                f"header={len(header_rows)} data_start={data_start}",
                flush=True,
            )
            base = [f"工作表：{sheet_name}"]
            if title_rows:
                base.append(
                    "标题：" + " / ".join(
                        " | ".join(_nonempty_cells(row)) for row in title_rows
                    )
                )
            for header_index, header in enumerate(header_rows, start=1):
                label = "表头：" if len(header_rows) == 1 else f"表头{header_index}："
                base.append(label + " | ".join(str(cell).strip() for cell in header))
            base.append("记录：")
            field_headers = (
                [str(cell).strip() for cell in header_rows[-1]] if header_rows else []
            )
            lines: list[str] = []
            first_row = 0
            last_row = 0
            for row_index, values in data_rows:
                line = _excel_row_line(row_index, values, field_headers)
                candidate = "\n".join(base + lines + [line])
                if lines and len(candidate) > EXCEL_UNIT_MAX_CHARS:
                    units.append(
                        Unit(
                            text="\n".join(base + lines),
                            page=0,
                            source=f"{sheet_name} 第{first_row}-{last_row}行",
                            kind="history",
                        )
                    )
                    lines = []
                    first_row = 0
                if not lines:
                    first_row = row_index
                lines.append(line)
                last_row = row_index
            if lines:
                units.append(
                    Unit(
                        text="\n".join(base + lines),
                        page=0,
                        source=f"{sheet_name} 第{first_row}-{last_row}行",
                        kind="history",
                    )
                )
        print(f"[xlsx-units] sheets={len(sheets)} units={len(units)}", flush=True)
        return units

    pages = analysis.extract_pages(path, file_name)
    if suffix != ".pdf":
        text = _clean("\n".join(page_text for _page, page_text in pages))
        return [Unit(text=text, page=0, source="文档")] if len(text) >= 40 else []

    try:
        import pymupdf
    except Exception:
        return []

    units: list[Unit] = []
    document = pymupdf.open(str(path))
    try:
        page_info = []
        for page_no, page_text in pages:
            if page_no < 1 or page_no > document.page_count:
                continue
            text = _clean(page_text)
            page = document[page_no - 1]
            has_visual = bool(page.get_images(full=True)) or len(page.get_drawings()) >= 60
            page_info.append(
                {
                    "page_no": page_no,
                    "text": text,
                    "page": page,
                    "has_visual": has_visual,
                }
            )

        # 图页自身是独立调用，不占同一上下文：视觉页全部送入，不做文档级数量截断。
        visual_pages = {info["page_no"] for info in page_info if info["has_visual"]}
        print(f"[parse-images] visual={len(visual_pages)}", flush=True)

        for info in page_info:
            page_no = info["page_no"]
            text = info["text"]
            image = None
            if page_no in visual_pages:
                image = info["page"].get_pixmap(dpi=image_dpi).tobytes("png")
            if image is None and len(text) < 120 and not PAGE_FACT_HINT.search(text):
                # 章节标题页/致谢页：无句末标点或状态词时跳过；短但有效的事实页保留。
                continue
            units.append(
                Unit(
                    text=text or "（本页文字层为空，请以页面图为准）",
                    page=page_no,
                    source=f"第 {page_no} 页",
                    image=image,
                )
            )
    finally:
        document.close()
    return units


def _extract_unit(client: LLMClient, unit: Unit) -> list[dict]:
    template = ATOM_EXTRACT_HISTORY if unit.kind == "history" else ATOM_EXTRACT
    prompt = render(template, text=unit.text)
    if unit.image is not None:
        prompt += "\n\n（本次输入附有该页整页图，请结合图中可见信息抽取。）"
    payload = client.complete_multimodal_json(
        prompt,
        unit.image,
        reasoning_effort="none",
    )
    if isinstance(payload, dict):
        atoms = payload.get("atoms")
    elif isinstance(payload, list):
        atoms = payload
    else:
        atoms = None
    if not isinstance(atoms, list):
        raise LLMError(f"{unit.source} 返回结构不是 atoms 数组")
    result = [atom for atom in atoms if isinstance(atom, dict)]
    if unit.kind == "history":
        # 历史表格只保留事实检索价值，不把每条记录变成图谱实体/关系。
        for atom in result:
            atom["entities"] = []
            atom["triples"] = []
    return result


def _split_history_unit(unit: Unit) -> list[Unit]:
    """Excel 记录块 JSON 失败时，按“第N行”记录边界拆成两半，保留标题/表头前缀。"""
    lines = unit.text.split("\n")
    data_indexes = [index for index, line in enumerate(lines) if re.match(r"^第\d+行：", line)]
    if len(data_indexes) < 2:
        return []
    prefix = lines[: data_indexes[0]]
    data_lines = [lines[index] for index in data_indexes]
    total = sum(len(line) for line in data_lines)
    running = 0
    split_at = len(data_lines) // 2
    for index, line in enumerate(data_lines):
        running += len(line)
        if running >= total / 2:
            split_at = index + 1
            break
    split_at = max(1, min(len(data_lines) - 1, split_at))
    sheet = unit.source.rsplit(" 第", 1)[0] if " 第" in unit.source else unit.source

    def make(part: list[str]) -> Unit:
        first = re.match(r"^第(\d+)行：", part[0])
        last = re.match(r"^第(\d+)行：", part[-1])
        return Unit(
            text="\n".join(prefix + part),
            page=unit.page,
            source=f"{sheet} 第{first.group(1) if first else '?'}-{last.group(1) if last else '?'}行",
            kind=unit.kind,
        )

    return [make(data_lines[:split_at]), make(data_lines[split_at:])]


def _extract_unit_with_split(client: LLMClient, unit: Unit, depth: int = 0) -> list[dict]:
    try:
        return _extract_unit(client, unit)
    except LLMError as exc:
        if "JSON 解析失败" not in str(exc) and "截断" not in str(exc):
            raise
        if depth >= 2:
            raise
        parts = _split_history_unit(unit)
        if not parts:
            raise
        print(
            f"[parse-split] {unit.source} -> {len(parts)} sub-units (depth={depth})",
            flush=True,
        )
        atoms: list[dict] = []
        for part in parts:
            atoms.extend(_extract_unit_with_split(client, part, depth + 1))
        return atoms
    prompt = render(ATOM_EXTRACT, text=unit.text)
    if unit.image is not None:
        prompt += "\n\n（本次输入附有该页整页图，请结合图中可见信息抽取。）"
    payload = client.complete_multimodal_json(
        prompt,
        unit.image,
        reasoning_effort="none",
    )
    if isinstance(payload, dict):
        atoms = payload.get("atoms")
    elif isinstance(payload, list):
        atoms = payload
    else:
        atoms = None
    if not isinstance(atoms, list):
        raise LLMError(f"{unit.source} 返回结构不是 atoms 数组")
    return [atom for atom in atoms if isinstance(atom, dict)]


def _canonicalize_batches(values: list[dict]) -> list[list[dict]]:
    """按实体 JSON 体积分批；普通文档仍只有一批。"""
    batches: list[list[dict]] = []
    current: list[dict] = []
    size = 2
    for item in values:
        part = json.dumps(item, ensure_ascii=False)
        addition = len(part) + 2
        if current and size + addition > CANONICALIZE_MAX_CHARS:
            batches.append(current)
            current = []
            size = 2
        current.append(item)
        size += addition
    if current:
        batches.append(current)
    return batches


def _request_canonicalize(
    client: LLMClient,
    values: list[dict],
) -> tuple[dict[str, str], set[str]] | None:
    try:
        payload = client.complete_json(
            render(
                ATOM_CANONICALIZE,
                entities=json.dumps(values, ensure_ascii=False, indent=1),
            ),
            reasoning_effort="none",
        )
    except LLMError:
        return None
    if not isinstance(payload, dict):
        return None
    dropped = {str(item).strip().casefold() for item in payload.get("dropped") or []}
    mapping: dict[str, str] = {}
    for group in payload.get("groups") or []:
        if not isinstance(group, dict):
            continue
        canonical = _clean(str(group.get("canonical") or ""))
        if not canonical:
            continue
        for member in group.get("members") or []:
            mapping[str(member).strip().casefold()] = canonical
    return mapping, dropped


def _canonicalize_atoms(client: LLMClient, atoms: list[Atom], progress: ProgressFn) -> None:
    """EDC 的 canonicalize：批量归并文档内实体，超长文档自动分批并二次合并。"""
    names: dict[str, dict] = {}
    for atom in atoms:
        for item in atom.entities:
            name = _clean(str(item.get("name") or ""))
            if not name:
                continue
            key = name.casefold()
            names.setdefault(
                key,
                {
                    "name": name,
                    "type": _clean(str(item.get("type") or "")),
                    "description": _clean(str(item.get("description") or "")),
                },
            )
    if len(names) < 2:
        return

    batches = _canonicalize_batches(list(names.values()))
    mapping: dict[str, str] = {}
    dropped: set[str] = set()
    for batch in batches:
        result = _request_canonicalize(client, batch)
        if result:
            batch_mapping, batch_dropped = result
            mapping.update({key: value for key, value in batch_mapping.items() if key in names})
            dropped.update(batch_dropped & set(names))
    if len(batches) > 1:
        print(f"[canonicalize] entities={len(names)} batches={len(batches)}", flush=True)
        # 分批后可能拆开跨批别名：用首批 canonical 再做一次小批量归并。
        canonical_items: dict[str, dict] = {}
        for key, item in names.items():
            if key in dropped:
                continue
            canonical = mapping.get(key, item["name"])
            canonical_items.setdefault(
                canonical.casefold(),
                {"name": canonical, "type": item["type"], "description": item["description"]},
            )
        if (
            1 < len(canonical_items)
            and len(json.dumps(list(canonical_items.values()), ensure_ascii=False))
            <= CANONICALIZE_MAX_CHARS
        ):
            result = _request_canonicalize(client, list(canonical_items.values()))
            if result:
                second_mapping, second_dropped = result
                for key, item in names.items():
                    if key in dropped:
                        continue
                    canonical = mapping.get(key, item["name"])
                    if canonical.casefold() in second_dropped:
                        dropped.add(key)
                        continue
                    mapping[key] = second_mapping.get(canonical.casefold(), canonical)

    if not mapping and not dropped:
        return
    for atom in atoms:
        updated_entities: list[dict] = []
        present: dict[str, str] = {}
        for item in atom.entities:
            old = _clean(str(item.get("name") or ""))
            key = old.casefold()
            if key in dropped:
                continue
            canonical = mapping.get(key, old)
            canon_key = canonical.casefold()
            if canon_key not in present:
                present[canon_key] = canonical
                updated_entities.append(
                    {
                        "name": canonical,
                        "type": _clean(str(item.get("type") or "")),
                        "description": _clean(str(item.get("description") or "")),
                    }
                )
        updated_triples: list[dict] = []
        for item in atom.triples:
            subject_raw = _clean(str(item.get("subject") or ""))
            object_raw = _clean(str(item.get("object") or ""))
            subject = subject_raw.casefold()
            obj = object_raw.casefold()
            if subject in dropped or obj in dropped:
                continue
            subject_name = mapping.get(subject, subject_raw)
            object_name = mapping.get(obj, object_raw)
            if subject_name not in present.values() or object_name not in present.values():
                continue
            updated_triples.append(
                {
                    "subject": subject_name,
                    "relation": _clean(str(item.get("relation") or "")),
                    "object": object_name,
                    "relation_definition": _clean(str(item.get("relation_definition") or "")),
                }
            )
        atom.entities = updated_entities
        atom.triples = updated_triples
    progress("实体规范化", 72)


def _extract_units(units: list[Unit], client: LLMClient, progress: ProgressFn) -> list[Atom]:
    total = len(units)
    atoms: list[Atom] = []
    errors: list[str] = []
    completed = 0

    def _one(unit: Unit) -> tuple[Unit, list[dict], str]:
        try:
            return unit, _extract_unit_with_split(client, unit), ""
        except LLMError as exc:
            return unit, [], str(exc)

    with ThreadPoolExecutor(max_workers=min(WORKERS, total)) as pool:
        futures = {pool.submit(_one, unit): unit for unit in units}
        for future in as_completed(futures):
            unit, raw_atoms, error = future.result()
            if error:
                errors.append(f"{unit.source}: {error}")
            else:
                for raw in raw_atoms:
                    fact = _clean(str(raw.get("fact") or ""))
                    if not _is_informative_fact(fact):
                        continue
                    if unit.page > 1 and META_FACT.search(fact):
                        continue
                    raw_entities = raw.get("entities")
                    raw_triples = raw.get("triples")
                    entities = [
                        item
                        for item in (raw_entities if isinstance(raw_entities, list) else [])
                        if isinstance(item, dict) and _clean(str(item.get("name") or ""))
                    ]
                    triples = [
                        item
                        for item in (raw_triples if isinstance(raw_triples, list) else [])
                        if isinstance(item, dict)
                        and _clean(str(item.get("subject") or ""))
                        and _clean(str(item.get("object") or ""))
                        and _clean(str(item.get("relation") or ""))
                    ]
                    applicability = [
                        str(value).strip()
                        for value in (raw.get("applicability") or [])
                        if str(value).strip()
                    ] if isinstance(raw.get("applicability"), list) else []
                    atoms.append(
                        Atom(
                            fact=fact,
                            page=unit.page,
                            source=unit.source,
                            kind=unit.kind,
                            applicability=applicability,
                            entities=entities,
                            triples=triples,
                        )
                    )
            completed += 1
            progress(f"知识抽取 {completed}/{total}", 20 + int((completed / total) * 45))

    if errors:
        # 不静默丢页：任一页面抽取失败都让本次解析失败，用户可重试。
        raise LLMError("页面抽取失败：" + errors[0])
    return atoms


def _load_existing(conn: sqlite3.Connection) -> tuple[dict, dict, dict, dict]:
    entities = {
        row["entity_id"]: {
            "entity_id": row["entity_id"],
            "name": row["name"],
            "type": row["type"],
            "description": row["description"],
        }
        for row in conn.execute("SELECT entity_id, name, type, description FROM entities")
    }
    exact_entity = {entity["name"].casefold(): eid for eid, entity in entities.items()}
    for row in conn.execute("SELECT entity_id, alias FROM entity_aliases"):
        exact_entity.setdefault(row["alias"].casefold(), row["entity_id"])
    relations = {
        row["relation_id"]: (row["name"], row["definition"])
        for row in conn.execute("SELECT relation_id, name, definition FROM relations")
    }
    exact_relation = {}
    for rid, (name, definition) in relations.items():
        exact_relation.setdefault(_relation_key(name, definition), rid)
    return entities, exact_entity, relations, exact_relation


def _canonicalize(conn: sqlite3.Connection, atoms: list[Atom]) -> tuple[list[dict], list[dict], list[dict], list[dict]]:
    existing_entities, exact_entity, existing_relations, exact_relation = _load_existing(conn)
    entities: dict[str, dict] = dict(existing_entities)
    entity_ids: dict[str, str] = {}
    relations: dict[str, dict] = {}
    triples: dict[str, dict] = {}
    seen_facts: set[str] = set()
    facts: list[dict] = []

    for atom in atoms:
        fact_key = re.sub(r"[^a-z0-9\u4e00-\u9fff]", "", atom.fact.casefold())
        if not fact_key or fact_key in seen_facts:
            continue
        seen_facts.add(fact_key)
        atom.ordinal = len(facts) + 1
        local: dict[str, str] = {}
        for item in atom.entities:
            name = _clean(str(item.get("name") or ""))
            if not name:
                continue
            key = name.casefold()
            matched = exact_entity.get(key)
            if matched:
                local[key] = matched
                continue
            entity_id = "e-" + hashlib.sha1(key.encode("utf-8")).hexdigest()[:12]
            if entity_id not in entities:
                entities[entity_id] = {
                    "entity_id": entity_id,
                    "name": name,
                    "type": _clean(str(item.get("type") or "")),
                    "description": _clean(str(item.get("description") or "")) or atom.fact[:160],
                }
                exact_entity[key] = entity_id
            local[key] = entity_id
        atom.entity_ids = list(dict.fromkeys(local.values()))
        for item in atom.triples:
            subject = local.get(_clean(str(item.get("subject") or "")).casefold())
            obj = local.get(_clean(str(item.get("object") or "")).casefold())
            relation_name = _clean(str(item.get("relation") or ""))
            if not subject or not obj or not relation_name:
                continue
            if subject == obj:
                continue
            if _normalize_relation_name(relation_name) in LABEL_RELATIONS:
                continue
            definition = _clean(str(item.get("relation_definition") or "")) or relation_name
            relation_key = _relation_key(relation_name, definition)
            relation_id = exact_relation.get(relation_key)
            if not relation_id:
                relation_id = "r-" + hashlib.sha1(relation_key.encode("utf-8")).hexdigest()[:12]
                if relation_id not in existing_relations:
                    relations[relation_id] = {
                        "relation_id": relation_id,
                        "name": relation_name,
                        "definition": definition,
                    }
                    existing_relations[relation_id] = (relation_name, definition)
                exact_relation[relation_key] = relation_id
            triple_key = f"{subject}|{relation_id}|{obj}"
            triple = triples.setdefault(
                triple_key,
                {
                    "triple_id": "t-" + hashlib.sha1(triple_key.encode("utf-8")).hexdigest()[:14],
                    "subject_id": subject,
                    "relation_id": relation_id,
                    "object_id": obj,
                    "evidence": [],
                },
            )
            if atom.ordinal not in triple["evidence"]:
                triple["evidence"].append(atom.ordinal)
        facts.append(
            {
                "fact": atom.fact,
                "kind": atom.kind,
                "page": atom.page,
                "source": atom.source,
                "ordinal": atom.ordinal,
                "entity_ids": atom.entity_ids,
            }
        )

    used_entities = {eid for fact in facts for eid in (fact.get("entity_ids") or [])}
    used_relations = {triple["relation_id"] for triple in triples.values()}
    relation_rows = [
        {"relation_id": rid, "name": name, "definition": definition}
        for rid, (name, definition) in existing_relations.items()
        if rid in used_relations
    ]
    relation_rows += [
        relation for rid, relation in relations.items() if rid in used_relations
    ]
    deduped_relations: dict[str, dict] = {}
    for relation in relation_rows:
        deduped_relations.setdefault(relation["relation_id"], relation)
    return (
        facts,
        [entity for eid, entity in entities.items() if eid in used_entities],
        list(deduped_relations.values()),
        list(triples.values()),
    )


def _embed_all(
    facts: list[dict],
    entities: list[dict],
    relations: list[dict],
    code: str,
) -> list[dict]:
    embedder = EmbeddingClient()
    texts = [fact["fact"] for fact in facts]
    texts += [f"{entity['name']}；类型：{entity['type']}；描述：{entity['description']}" for entity in entities]
    texts += [f"{relation['name']}：{relation['definition']}" for relation in relations]
    vectors = embedder.embed_texts(texts)
    result: list[dict] = []
    cursor = 0
    for fact in facts:
        result.append({"owner_kind": "atomic", "owner_id": f"a-{code}-{fact['ordinal']:03d}", "vector": vectors[cursor]})
        cursor += 1
    for entity in entities:
        result.append({"owner_kind": "entity", "owner_id": entity["entity_id"], "vector": vectors[cursor]})
        cursor += 1
    for relation in relations:
        result.append({"owner_kind": "relation", "owner_id": relation["relation_id"], "vector": vectors[cursor]})
        cursor += 1
    return result


def run_extraction(conn: sqlite3.Connection, code: str, path: Path, file_name: str, progress: ProgressFn) -> Result:
    client = LLMClient()
    progress("解析页面与图像", 8)
    units = _build_units(path, file_name)
    if not units:
        raise LLMError("没有可解析的页面/记录")
    progress(f"文档解析完成：{len(units)} 个页面/记录块", 20)
    atoms = _extract_units(units, client, progress)
    if not atoms:
        raise LLMError("LLM 未抽到有效原子事实")
    atoms.sort(key=lambda atom: (atom.page, atom.source))
    atoms = _dedupe_atoms(atoms)
    _canonicalize_atoms(client, atoms, progress)
    progress("知识抽取完成，开始构建知识图谱", 75)
    facts, entities, relations, triples = _canonicalize(conn, atoms)
    progress("计算证据向量", 82)
    embeddings = _embed_all(facts, entities, relations, code)
    progress("写入图谱", 92)
    stats = {"units": len(units), "atoms": len(facts), "entities": len(entities), "relations": len(relations), "triples": len(triples)}
    return Result(
        facts=facts,
        entities=entities,
        relations=relations,
        triples=triples,
        embeddings=embeddings,
        aliases=[],
        stats=stats,
    )
