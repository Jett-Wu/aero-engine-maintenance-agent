"""基于现有原子事实的轻量 RAG、问答与风险研判。

借鉴原文优先和证据边界思想；本模块没有复现论文完整框架。
图谱当前只供展示溯源，尚不参与检索扩展。

工程取舍：
- 常规回答一次 LLM 生成；检索、原文回取、引用/数值检查与来源映射在本地完成。
- 原子事实混合召回后回取完整原页/精确记录；程序按原文步骤检索并合并同页引用。
- 查询向量与最终答案短时缓存；LLM 输出上限收紧，兼顾速度与 token。
"""

from __future__ import annotations

import base64
import copy
import io
import math
import os
import re
import sqlite3
import struct
import threading
import time
from collections import Counter
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

try:
    from PIL import Image
except ImportError:  # pragma: no cover - optional image normalization
    Image = None

try:
    from embeddings import EmbeddingClient, cosine
except ImportError:  # python -m server.app
    from server.embeddings import EmbeddingClient, cosine

try:
    from llm import LLMClient, LLMError, track_usage, ENV as LLM_ENV
except ImportError:  # python -m server.app
    from server.llm import LLMClient, LLMError, track_usage, ENV as LLM_ENV

try:
    import page_media
    import rag_sources
    import rag_checks
    import rag_conversation
except ImportError:  # python -m server.app
    from server import page_media
    from server import rag_sources, rag_checks, rag_conversation

BASE_EVIDENCE = 10
MAX_GRAPH_NODES = 32
MAX_GRAPH_EDGES = 54
ANSWER_TTL_SECONDS = 600
ANSWER_CACHE_SIZE = 64

def _decode_user_images(values: list[str] | None) -> list[bytes]:
    """Decode data-URL images supplied by the user. They are question input only."""
    if not values:
        return []
    if not isinstance(values, list):
        raise ValueError('图片格式无效')
    decoded: list[bytes] = []
    for value in values:
        if not isinstance(value, str):
            raise ValueError('图片格式无效')
        match = re.match(r'^data:image/[A-Za-z0-9.+-]+;base64,(.+)$', value, re.S)
        if not match:
            raise ValueError('图片格式无效')
        try:
            payload = base64.b64decode(match.group(1), validate=True)
        except Exception as exc:
            raise ValueError('图片编码无效') from exc
        if not payload:
            raise ValueError('图片内容为空')
        if Image is not None:
            try:
                with Image.open(io.BytesIO(payload)) as image:
                    output = io.BytesIO()
                    image.convert('RGB').save(output, format='PNG')
                    payload = output.getvalue()
            except Exception as exc:
                raise ValueError('图片格式不支持') from exc
        decoded.append(payload)
    return decoded

def _transcribe_user_images(images: list[bytes]) -> str:
    """Read visible text/labels from uploaded images before retrieval."""
    if not images:
        return ''
    try:
        return LLMClient().vision_many(
            images,
            '请转录这些图片中与航空发动机维修问题相关的文字、部件名称、数值、告警和可见标注；只转录，不解释、不回答。',
        ).strip()
    except Exception:
        return ''


_WORD_RE = re.compile(r"[a-z0-9]+(?:[._/-][a-z0-9]+)*", re.IGNORECASE)
_CJK_RE = re.compile(r"[\u3400-\u9fff]+")
_NUMBER_RE = re.compile(r"\d+(?:\.\d+)?")


def _models_in_text(text: str) -> tuple[str, ...]:
    return rag_sources.models(text)


def _target_model(profile: QueryProfile) -> str | None:
    return profile.targets[0] if len(profile.targets) == 1 else None


def _apply_applicability_guard(answer, profile, evidence, mode, query, document_models=None):
    target = _target_model(profile)
    if target and len(profile.models)>1:
        own='\n'.join(rag_sources.scoped_text(e.get('fact',''),target) for e in evidence
                      if e.get('source_verified') is not False)
        donor='\n'.join(rag_sources.scoped_text(e.get('fact',''),model) for e in evidence
                        for model in profile.models if model!=target and e.get('source_verified') is not False)
        proposed=rag_checks.quantities(query)&rag_checks.quantities(donor)
        if not own or not proposed or proposed-rag_checks.quantities(own):
            return rag_checks.boundary(mode,f'不能直接将其他机型的判据套用于 {target}',
                f'现有证据不足以确认所问判据是 {target} 自身的适用依据；需核对该机型对应条款。')
    if target and not any(target==model or (target in {'LEAP','CFM56'} and model.startswith(target+'-'))
                          for item in evidence for model in item.get('models',())):
        return rag_checks.boundary(mode, f"缺少 {target} 的适用依据，不能直接套用其他机型判据",
                                   "本次证据未确认目标机型的适用条款；需要补充对应资料或核对适用范围。")
    return answer

_CAUSE_MARKERS = ("原因", "为什么", "机理", "导致", "来源", "根因", "由于", "because", "cause", "mechanism")
_ACTION_MARKERS = ("检查", "处置", "建议", "步骤", "如何", "怎么", "维修", "排故", "拆换", "维护", "inspect", "replace", "procedure")
_ENUM_MARKERS = ("哪些", "分别", "包括", "列举", "有哪些", "几类")
_NUMERIC_QUERY_MARKERS = ("多少", "阈值", "限制", "时限", "间隔", "判据", "标准", "超过", "小于", "最大", "最小", "几天", "多长时间")
_QUERY_EXPANSIONS: dict[str, tuple[str, ...]] = {
    "滑耗": ("滑油消耗率", "oil consumption"),
    "清洗": ("cleaning", "clean"),
    "清洁": ("cleaning", "clean"),
    "试车": ("ground run", "idle run"),
    "程序": ("procedure",),
    "步骤": ("steps", "procedure"),
    "拍照": ("pictures", "photographs"),
    "车间围堵": ("shop containment",),
    "车间发现": ("shop findings",),
    "前封严": ("fwd seal", "forward seal"),
    "后碳封严": ("aft carbon seal", "carbon seal"),
    "接近旁通": ("approaching bypass",),
    "即将旁通": ("impending bypass",),
    "滑油消耗率": ("oil consumption",),
    "滑油滤": ("oil filter",),
    "金属屑": ("debris", "chip"),
    "油屑": ("oil debris",),
    "油品": ("oils",),
    "磁堵": ("chip detector", "magnetic chip detector"),
    "压差": ("differential pressure",),
    "空中停车": ("in flight shut down", "ifSD"),
    "尾喷着火": ("tailpipe fire",),
    "尾喷管着火": ("tailpipe fire",),
    "银屑": ("silver particles", "silver coating"),
    "目视检查": ("visual inspection",),
    "剥落碎屑": ("bearing spall chips",),
    "颗粒": ("particles",),
    "尺寸": ("size",),
    "性质": ("nature",),
    "原因": ("cause", "investigation"),
    "预警值": ("limits", "threshold"),
    "判据": ("criteria", "limits"),
    "排故结果不确定": ("technical support", "contact the manufacturer"),
    "无法恢复": ("technical support", "contact the manufacturer"),
}
_STOP_WORDS = {
    "a",
    "an",
    "and",
    "are",
    "as",
    "at",
    "be",
    "by",
    "for",
    "from",
    "in",
    "is",
    "it",
    "of",
    "on",
    "or",
    "that",
    "the",
    "to",
    "with",
    "什么",
    "哪些",
    "怎么",
    "如何",
    "是否",
    "以及",
    "我们",
    "这个",
    "这份",
    "根据",
    "资料",
    "依据",
    "请问",
    "需要",
    "可能",
    "相关",
    "检查", "说明", "给出", "今天", "怎么样", "请给", "什么", "问题",
}
_RETRIEVAL_LOCK = threading.RLock()
_INDEX_CACHE: tuple[tuple[int, int, int, str], "RagIndex"] | None = None
_EMBEDDING_LOCK = threading.RLock()
_EMBEDDING_CLIENT: EmbeddingClient | None = None
_QUERY_VECTOR_LOCK = threading.RLock()
_QUERY_VECTOR_CACHE: dict[str, tuple[float, ...]] = {}
_ANSWER_CACHE_LOCK = threading.RLock()
_ANSWER_CACHE: dict[tuple[tuple[int, int, int, str], str, str], tuple[float, dict]] = {}


def _terms(text: str) -> set[str]:
    lower = (text or "").lower()
    result: set[str] = set()
    for word in _WORD_RE.findall(lower):
        if len(word) >= 2 and word not in _STOP_WORDS:
            result.add(word)
            # Keep the complete identifier and its slash-separated alternatives:
            if '/' in word:
                result.update(part for part in word.split('/') if len(part)>=2 and part not in _STOP_WORDS)
    for run in _CJK_RE.findall(text or ""):
        if run in _STOP_WORDS:
            continue
        # 中文用二元组，避免单字导致大量假匹配。
        for index in range(len(run) - 1):
            pair = run[index : index + 2]
            if pair not in _STOP_WORDS:
                result.add(pair)
    return result


def _expanded_query_terms(query: str) -> set[str]:
    """中文维修术语到原文英文的确定性扩展，弥补分词/翻译召回缺口。"""
    terms = _terms(query)
    for chinese, english_terms in _QUERY_EXPANSIONS.items():
        if chinese in query:
            for english in english_terms:
                terms |= _terms(english)
    return terms


def _is_metadata_fact(fact: str) -> bool:
    """扩展上下文时过滤封面/会议/作者等元信息，避免把 32 条证据塞满噪声。"""
    markers = (
        "文档标题为",
        "会议名称为",
        "会议地点为",
        "文档作者为",
        "会议时间为",
        "页面提示",
        "封面页",
        "二维码",
        "专有信息",
    )
    return any(marker in fact for marker in markers)


@dataclass(frozen=True)
class QueryProfile:
    """Local query intent, without an additional model call."""

    numeric: bool
    cause: bool
    action: bool
    enumeration: bool
    visual: bool
    models: tuple[str, ...]
    focus: str
    targets: tuple[str, ...] = ()
    comparison: bool = False

    @property
    def requirements(self) -> tuple[str, ...]:
        result: list[str] = []
        if self.numeric:
            result.append("numeric")
        if self.cause:
            result.append("cause")
        if self.action:
            result.append("action")
        return tuple(result)


def _analyze_query(query: str, mode: str) -> QueryProfile:
    target_query=re.sub(r'此前引用（[^）]*）','',query)
    lower = query.casefold()
    numeric = bool(rag_checks.numbers(query)) or any(marker in query for marker in _NUMERIC_QUERY_MARKERS)
    cause = any(marker in lower or marker in query for marker in _CAUSE_MARKERS)
    action = any(marker in query for marker in _ACTION_MARKERS)
    enumeration = any(marker in query for marker in _ENUM_MARKERS)
    visual = False  # Compatibility field; image need is decided from evidence pages below.
    models = _models_in_text(target_query)
    focus_parts: list[str] = []
    if numeric:
        focus_parts.append("具体数值、阈值、日期或任务号")
    if cause:
        focus_parts.append("原因/机理")
    if action:
        focus_parts.append("检查或处置步骤")
    if enumeration:
        focus_parts.append("逐项列举")
    if visual:
        focus_parts.append("页面图像中的部件位置/连接关系")
    focus = "、".join(focus_parts)
    if mode == "risk":
        focus = "实测值与证据判据的逐项比较" + (f"；{focus}" if focus else "")
    return QueryProfile(
        numeric=numeric,
        cause=cause,
        action=action,
        enumeration=enumeration,
        visual=visual,
        models=models,
        focus=focus,
        targets=rag_checks.targets(target_query),
        comparison=(any(word in query for word in ('对照','对比','比较','结合','联合','综合')) or
                    (len(models)>1 and any(word in query for word in ('各自','分别','区别','差异')))),
    )


def _prepare_phrases(query):
    english=tuple(p.strip().casefold() for p in re.findall(r'[A-Za-z][A-Za-z0-9 /_-]{2,}',query)
                  if len(p.strip())>=3)
    chinese=tuple(tuple((length,tuple(run[start:start+length] for start in range(len(run)-length+1)))
                        for length in range(min(len(run),10),3,-1))
                  for run in re.findall(r'[\u3400-\u9fff]{4,}',query))
    expanded=tuple(e.casefold() for c,values in _QUERY_EXPANSIONS.items() if c in query for e in values)
    return english,chinese,expanded


def _phrase_boost(fact: FactRecord, query: str, prepared=None) -> float:
    """英文原词/中文短语的精确命中，弥补向量对任务名词不敏感。"""
    low = fact.fact.casefold()
    english,chinese,expanded=prepared if prepared is not None else _prepare_phrases(query)
    boost = .10 if any(phrase in low for phrase in english) else 0.
    # 中文长短语（4–10 字）逐级取最长命中；“滤杯保险方向”这类事件短语很关键。
    for run in chinese:
        for length,phrases in run:
            hit = any(phrase in low for phrase in phrases)
            if hit:
                boost += 0.80 if length >= 8 else (0.35 if length >= 6 else 0.18)
                break
        if boost >= 0.18:
            break
    if any(phrase in low for phrase in expanded):boost+=.10
    return min(boost, 1.0)




def _select_visual_evidence(
    conn: sqlite3.Connection,
    evidence: list[dict],
    profile: QueryProfile,
    mode: str,
    query: str = '',
) -> list[dict]:
    """选有用图形的相关原页：显式读图或文字稀疏时1张，跨图比较最多2张。"""
    if not evidence:
        return []
    query_terms=_expanded_query_terms(query)
    groups: dict[tuple[str, int], dict] = {}
    for item in evidence:
        if item["page"] <= 0 or not item["document_name"].lower().endswith(".pdf"):
            continue
        key = (item["document_code"], int(item["page"]))
        group = groups.setdefault(
            key,
            {
                "document_code": item["document_code"],
                "document_name": item["document_name"],
                "page": int(item["page"]),
                "evidence_ids": [],
            },
        )
        if item["id"] not in group["evidence_ids"]:
            group["evidence_ids"].append(item["id"])
    candidates=[]
    for (code, page), group in groups.items():
        info=page_media.page_visual_info(conn,code,page)
        area=info['visual_area']
        # Images are selected from the evidence pages themselves, not from
        # visual words in the user's question. Keep meaningful graphics:
        # either a large figure/table or a sparse page where the figure carries
        # information that the text layer likely cannot express.
        meaningful=area>=.20 and (info['text_chars']<450 or area>=.30)
        if not meaningful:continue
        local=[e for e in evidence if e['id'] in group['evidence_ids']]
        context='\n'.join(e['fact']+'\n'+'\n'.join(e.get('index_facts',[])) for e in local)
        relevance=len(query_terms&_terms(context))
        candidates.append(((relevance,max(e.get('score',0) for e in local),area),group))
    visual: list[dict] = []
    for _,group in sorted(candidates,key=lambda pair:pair[0],reverse=True):
        code,page=group['document_code'],group['page']
        image_path = page_media.page_image_path(conn, code, page)
        if image_path is None:
            continue
        visual.append(
            {
                **group,
                "image_url": page_media.image_url(code, page, image_path.parent.name),
                "_image_path": str(image_path),
            }
        )
    return visual


def _normalize(vector: list[float] | tuple[float, ...]) -> tuple[float, ...]:
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 0:
        return tuple(0.0 for _ in vector)
    return tuple(value / norm for value in vector)


@dataclass(frozen=True)
class FactRecord:
    atomic_id: str
    document_code: str
    document_name: str
    fact: str
    kind: str
    page: int
    ordinal: int
    source: str
    vector: tuple[float, ...] | None
    terms: frozenset[str]
    numbers: frozenset[str]
    models: tuple[str, ...] = ()
    source_text: str = ''
    source_location: str = ''
    retrieval_origin: str = 'atomic'
    primary_ids: frozenset[str] = frozenset()


@dataclass
class RagIndex:
    signature: tuple[int, int, int, str]
    facts: list[FactRecord]
    by_page: dict[tuple[str, int], list[FactRecord]]
    document_models: dict[str, frozenset[str]]
    sources: dict[str, dict] = field(default_factory=dict)
    original_records: list[FactRecord] = field(default_factory=list)
    record_idf: dict[str, float] = field(default_factory=dict)
    created_at: float = field(default_factory=time.monotonic)


def _index_signature(conn: sqlite3.Connection) -> tuple[int, int, int, str]:
    facts = conn.execute(
        "SELECT COUNT(*), COALESCE(SUM(LENGTH(fact)), 0) FROM atomic_knowledge"
    ).fetchone()
    docs = conn.execute(
        "SELECT COUNT(*), COALESCE(MAX(parsed_at), '') FROM documents WHERE status = 'ready'"
    ).fetchone()
    return (
        int(facts[0] or 0),
        int(facts[1] or 0),
        int(docs[0] or 0),
        str(docs[1] or "") + '|sources-v2-records|' + rag_sources.signature(conn),
    )


def _load_index(conn: sqlite3.Connection) -> RagIndex:
    global _INDEX_CACHE
    signature = _index_signature(conn)
    with _RETRIEVAL_LOCK:
        if _INDEX_CACHE and _INDEX_CACHE[0] == signature:
            previous=_INDEX_CACHE[1]
            if not any(s.get('error') for s in previous.sources.values()) or time.monotonic()-previous.created_at<30:
                return previous
        rows = conn.execute(
            """
            SELECT a.atomic_id, a.fact, a.kind, a.page, a.ordinal, a.source,
                   d.code AS document_code, d.file_name AS document_name,
                   e.dim, e.vector
            FROM atomic_knowledge a
            JOIN documents d ON d.code = a.document_id
            LEFT JOIN embeddings e
              ON e.owner_kind = 'atomic' AND e.owner_id = a.atomic_id
            WHERE d.status = 'ready'
            ORDER BY d.file_name, a.ordinal
            """
        ).fetchall()
        document_rows = list(conn.execute("SELECT code, file_name, stored_name FROM documents WHERE status='ready'"))
        sources = {
            row['code']: rag_sources.load(dict(row))
            for row in document_rows
        }
        facts: list[FactRecord] = []
        for row in rows:
            vector: tuple[float, ...] | None = None
            raw = row["vector"]
            dim = int(row["dim"] or 0)
            if isinstance(raw, (bytes, bytearray)) and dim > 0 and len(raw) == dim * 4:
                try:
                    vector = _normalize(struct.unpack(f"<{dim}f", raw))
                except struct.error:
                    vector = None
            fact = str(row["fact"] or "")
            original, location = rag_sources.original(sources.get(row['document_code'], {}), int(row['page'] or 0), fact)
            facts.append(
                FactRecord(
                    atomic_id=str(row["atomic_id"]),
                    document_code=str(row["document_code"]),
                    document_name=str(row["document_name"]),
                    fact=fact,
                    kind=str(row["kind"] or "technical"),
                    page=int(row["page"] or 0),
                    ordinal=int(row["ordinal"] or 0),
                    source=str(row["source"] or ""),
                    vector=vector,
                    terms=frozenset(_terms(fact)),
                    numbers=frozenset(_NUMBER_RE.findall(fact)),
                    models=rag_sources.scope(original, fact) if original else (),
                    source_text=original,
                    source_location=location,
                    primary_ids=frozenset(
                        identifier
                        for cell in re.findall(r'^\w+\d+ \(报告编号\):[ \t]*(.+)$', original, re.M)
                        for identifier in rag_sources._RID.findall(cell)
                    ),
                )
            )
        by_page: dict[tuple[str, int], list[FactRecord]] = {}
        for record in facts:
            by_page.setdefault((record.document_code, record.page), []).append(record)
        # No document-majority inference: a document may discuss several engines.
        document_models: dict[str, frozenset[str]] = {}
        for page_facts in by_page.values():
            page_facts.sort(key=lambda item: item.ordinal)
        original_records=[]
        for document in document_rows:
            for record in sources.get(document['code'],{}).get('records',[]):
                text=record['text'];location=f"{record['sheet']} 第{record['row']}行"
                key=f"record:{document['code']}:{record['sheet']}:{record['row']}"
                original_records.append(FactRecord(key,document['code'],document['file_name'],text,'history',0,record['row'],location,None,
                    frozenset(_terms(text)),frozenset(_NUMBER_RE.findall(text)),rag_sources.models(text),text,location,'record',frozenset(record.get('ids',[]))))
        record_df=Counter(term for record in original_records for term in record.terms)
        index = RagIndex(
            signature=signature,
            facts=facts,
            by_page=by_page,
            document_models=document_models,
            sources=sources,
            original_records=original_records,
            record_idf={term:math.log((len(original_records)+1)/(df+1)) for term,df in record_df.items()},
        )
        _INDEX_CACHE = (signature, index)
        return index


def _get_embedding_client() -> EmbeddingClient | None:
    global _EMBEDDING_CLIENT
    with _EMBEDDING_LOCK:
        if _EMBEDDING_CLIENT is None:
            try:
                _EMBEDDING_CLIENT = EmbeddingClient()
            except Exception as exc:  # noqa: BLE001
                print(f"[rag] embedding unavailable: {type(exc).__name__}", flush=True)
                return None
        return _EMBEDDING_CLIENT


def _query_vector(query: str) -> tuple[tuple[float, ...] | None, bool]:
    cache_key = query.strip().casefold()
    with _QUERY_VECTOR_LOCK:
        cached = _QUERY_VECTOR_CACHE.get(cache_key)
    if cached is not None:
        return cached, True
    client = _get_embedding_client()
    if client is None:
        return None, False
    try:
        vectors = client.embed_texts([query.replace('滑耗','滑油消耗率')])
        if not vectors or len(vectors[0]) != 1024:
            return None, False
        vector = _normalize(vectors[0])
        with _QUERY_VECTOR_LOCK:
            if len(_QUERY_VECTOR_CACHE) >= 256:
                _QUERY_VECTOR_CACHE.clear()
            _QUERY_VECTOR_CACHE[cache_key] = vector
        return vector, True
    except Exception as exc:  # noqa: BLE001
        print(f"[rag] query embedding failed: {type(exc).__name__}: {str(exc)[:160]}", flush=True)
        return None, False


def preload_index(conn):
    """Load the existing local index; query retrieval/expansion still runs fresh."""
    _load_index(conn)


def _add_procedure_pages(selected, index, query):
    """Resolve whole numbered procedures from original text, including unnamed documents."""
    if not any(marker in query.casefold() for marker in ("procedure", "步骤", "程序", "试车", "清洗", "清洁", "ground run")):
        return selected
    codes = re.findall(r"(?<![A-Za-z0-9])[a-z]\d{2}(?![A-Za-z0-9])", query, re.I)
    documents = {fact.document_code for _, fact in selected[:5]}
    terms = _expanded_query_terms(query)
    candidates = []
    for (code, page), facts in index.by_page.items():
        if not facts or page <= 0:continue
        if codes:
            if not any(re.search(r"\b"+re.escape(c)+r"\b", facts[0].document_name, re.I) for c in codes):continue
        elif code not in documents:continue
        text = index.sources.get(code, {}).get("pages", {}).get(str(page), "")
        steps = len(re.findall(r"(?:^|\n)\s*\d+[.)、]", text))
        if steps < 3:continue
        overlap = len(terms & _terms(text)) / max(1,len(terms))
        if not codes and overlap < .04:continue
        candidates.append((overlap, page, facts))
    result = [];seen = set()
    for score, _, facts in sorted(candidates, key=lambda x:(-x[0],x[1]))[:4]:
        for fact in facts:
            if fact.atomic_id not in seen:
                result.append((score+.5,fact));seen.add(fact.atomic_id)
    result.extend((score,fact) for score,fact in selected if fact.atomic_id not in seen)
    return result


def _page_body(text):
    """Remove repeating slide furniture for ranking only; evidence stays intact."""
    return '\n'.join(line for line in text.splitlines() if line.strip() and not re.search(
        r'Proprietary|restrictions on|trademarks?|(?i:\b(?:meeting|symposium)\b)|^\s*\d+\s*/|^Thank [Yy]ou',line))


def _expand_source_pages(selected, index, query, mode, requested_codes, anchors=()):
    """Expand seed pages to original-page neighbours and complementary evidence.

    Expansion is local to a retrieved source; it does not use answer caches or
    graph display nodes. Full pages remain the units selected under the budget.
    """
    pages={};rows=[]
    for score,f in selected:
        if f.page>0 and f.source_text:
            key=(f.document_code,f.page)
            if key not in pages:pages[key]=(score,f)
        else:rows.append((score,f))
    if not pages:return selected
    terms=_expanded_query_terms(query);profile=_analyze_query(query,mode)
    seeds=list(pages.values())[:6]
    source_order=list(dict.fromkeys([*requested_codes,*[f.document_code for _,f in seeds]]))
    # A locally retrieved source gets complementary original pages even when
    # their short atom summaries did not contain the question's wording.
    for code in source_order:
        local=[(s,f) for s,f in pages.values() if f.document_code==code]
        if not local:continue
        seed_score,seed=max(local,key=lambda x:x[0])
        if seed_score<.5 and code not in requested_codes:continue
        source=index.sources.get(code,{}).get('pages',{})
        for number,text in source.items():
            page=int(number);key=(code,page);body=_page_body(text)
            facts=index.by_page.get(key,[])
            if not facts:continue
            if len(body)<90 and len(text)-len(body)>40 and not any(len(f.fact)>75 for f in facts):continue
            overlap=len(terms & _terms(body))/max(1,len(terms))
            heading=' '.join(body.splitlines()[:2])
            seed_heading=' '.join(_page_body(seed.source_text).splitlines()[:2])
            shared_heading=len(_terms(heading)&_terms(seed_heading))>=3
            adjacent=abs(page-seed.page)<=1
            roles=bool(mode=='risk' and re.search(r'criteria|threshold|operation logic|feedback|visual inspection|investigation|root cause|control plan|containment',heading,re.I))
            reason_role=bool(profile.cause and re.search(r'background|investigation|root cause|manufacturing improvements',heading,re.I))
            numeric_role=bool(profile.numeric and re.search(r'exceeds|greater than|less than|maximum serviceable|thresholds|no later than',body,re.I))
            if not (shared_heading or adjacent or roles or reason_role or numeric_role or overlap>=.04):continue
            base=pages.get(key,(0.,None))[0]
            score=max(base,seed_score*.72)+min(.16,overlap*.5)
            if shared_heading:score+=.12
            if roles:score+=.12
            if reason_role or numeric_role:score+=.25
            pages[key]=(score,pages[key][1] if key in pages else facts[0])
    # Parent scores use the original text rather than repetitions of atoms.
    ranked=[]
    for score,f in pages.values():
        body=_page_body(f.source_text)
        if len(body)<90 and len(f.source_text)-len(body)>40 and not any(
                len(a.fact)>75 for a in index.by_page.get((f.document_code,f.page),[f])):continue
        coverage=len(terms&_terms(body))/max(1,len(terms))
        ranked.append((score+min(.18,coverage*.6),f))
    ranked.extend(rows)
    ranked.sort(key=lambda x:(bool(set(anchors)&(x[1].terms|_terms(x[1].source_text))),x[0]),reverse=True)
    # Keep exact raw-record anchors; shared document scheduling follows below.
    if rows and selected and selected[0][1].retrieval_origin=='record':
        front=[pair for pair in rows if pair[1].retrieval_origin=='record'][:3]
        ids={f.atomic_id for _,f in front}
        ranked=front+[pair for pair in ranked if pair[1].atomic_id not in ids]
    expanded=[]
    for score,fact in ranked:
        expanded.append((score,fact))
        if fact.page>0:
            expanded.extend((score,a) for a in index.by_page.get((fact.document_code,fact.page),[])
                            if a.atomic_id!=fact.atomic_id)
    return expanded


def _complete_task_context(selected, index, query):
    """Follow explicit released-task references on measurement-relevant pages.

    Only same-source, exact task matches; publication never proves aircraft
    applicability. This completes original evidence, without a new ranker.
    """
    units={u for _,u in rag_checks.quantities(query)}-{'fh','fc','h','cy','day','min'}
    query_tasks=set(rag_checks._TASK.findall(query));front=[];seen=set();front_ids=set()
    for score,seed in selected:
        key=(seed.document_code,seed.page)
        if seed.page<=0 or key in seen:continue
        seen.add(key);text=seed.source_text
        if not (query_tasks&set(rag_checks._TASK.findall(text)) or units&{u for _,u in rag_checks.quantities(text)}):continue
        tasks={task for line in text.splitlines()
               if re.search(r'released|published|available\s+since|已发布|已生效',line,re.I)
               and not re.search(r'\b(?:not(?:\s+yet)?|will(?:\s+be)?|to\s+be)\s+(?:released|published|available)|\bplanned\b|尚未|未发布|拟|计划',line,re.I)
               for task in rag_checks._TASK.findall(line)}
        if query_tasks:tasks&=query_tasks
        if not tasks:continue
        for (code,page),facts in index.by_page.items():
            if code!=seed.document_code:continue
            if facts and tasks&set(rag_checks._TASK.findall(facts[0].source_text)):
                for fact in facts:
                    if fact.atomic_id not in front_ids:
                        front.append((score,fact));front_ids.add(fact.atomic_id)
    records=[]
    for pair in selected:
        if pair[1].retrieval_origin!='record':break
        records.append(pair)
    leading_ids=front_ids|{f.atomic_id for _,f in records}
    return records+front+[pair for pair in selected if pair[1].atomic_id not in leading_ids]


def _materialize_evidence(selected, profile, mode, preferred_codes=(), query=''):
    """One source page/row per citation; never repeat its full text for every atom."""
    groups = {};order = [];query_terms=_expanded_query_terms(query)
    for score, fact in selected:
        if _is_metadata_fact(fact.fact):continue
        if not fact.source_text:continue
        if (profile.targets and fact.models and not profile.comparison and fact.document_code not in preferred_codes
                and not any(rag_sources.model_matches(t,m) for t in profile.targets for m in fact.models)):continue
        key = (fact.document_code, fact.source_location or fact.atomic_id)
        if key not in groups:
            groups[key] = {"atomic_id":fact.atomic_id, "atomic_ids":[], "fact":fact.source_text or fact.fact,
                           "index_facts":[], "kind":fact.kind,"page":fact.page,
                           "source":fact.source_location or fact.source,"document_code":fact.document_code,
                           "document_name":fact.document_name,"models":list(fact.models),
                           "source_verified":bool(fact.source_text),"score":round(score,4),
                           "retrieval_origin":fact.retrieval_origin}
            groups[key]['report_ids']=sorted(fact.primary_ids)
            order.append(key)
        group=groups[key]
        group["atomic_ids"].append(fact.atomic_id)
        if fact.fact not in group['index_facts']:group['index_facts'].append(fact.fact)
        group["models"]=sorted(set(group["models"])|set(fact.models))
    # Preserve the upstream procedure/record priorities and alternate explicitly
    # requested sources. Page similarity is not evidence equivalence.
    if len(preferred_codes)>1:
        by_source={code:[key for key in order if key[0]==code] for code in preferred_codes}
        front=[keys[rank] for rank in range(max(map(len,by_source.values()),default=0))
               for keys in by_source.values() if rank<len(keys)]
        front_set=set(front);order=front+[key for key in order if key not in front_set]
    evidence=[];used=0;budget=10000;seen_text=set()
    for key in order:
        if len(evidence)>=BASE_EVIDENCE:break
        item=groups[key];size=len(item["fact"])
        fingerprint=((item['document_code'],item['source']) if item['kind']=='history' else '', ' '.join(_page_body(item['fact']).split()))
        if key[0] in preferred_codes:fingerprint=(key[0],fingerprint)
        if fingerprint in seen_text:continue
        item['index_facts']=sorted(item['index_facts'],key=lambda text:len(query_terms&_terms(text)),reverse=True)[:3]
        if used+size>budget:continue
        item["id"]=f"E{len(evidence)+1}";evidence.append(item);used+=size
        seen_text.add(fingerprint)
    return evidence

def _lexical_score(query: str, query_terms: set[str], fact: FactRecord) -> float:
    if not query_terms or not fact.terms:
        return 0.0
    overlap = query_terms & fact.terms
    if not overlap:
        return 0.0
    coverage = len(overlap) / max(1, len(query_terms))
    phrase = query.strip().lower()
    phrase_bonus = 0.18 if len(phrase) >= 4 and phrase in fact.fact.lower() else 0.0
    return min(1.0, coverage + phrase_bonus)


def _record_score(query_terms, fact, idf, unseen_weight=None, weighted_query=None):
    """IDF-weighted query coverage; common table headings carry zero weight."""
    if not idf:return len(query_terms & fact.terms)/max(1,len(query_terms))
    unseen=unseen_weight if unseen_weight is not None else max(idf.values(),default=1.)
    weights,total=weighted_query if weighted_query is not None else (
        {term:idf.get(term,unseen) for term in query_terms},sum(idf.get(term,unseen) for term in query_terms))
    return (sum(weights[term] for term in query_terms & fact.terms)/total if total
            else len(query_terms & fact.terms)/max(1,len(query_terms)))


def _graph_payload(conn: sqlite3.Connection, atomic_ids: list[str], query_terms: set[str]) -> dict:
    if not atomic_ids:
        return {"nodes": [], "edges": [], "focus": None}
    placeholders = ",".join("?" for _ in atomic_ids)
    rows = conn.execute(
        f"""
        SELECT e.entity_id, e.name, e.type, e.description,
               COUNT(*) AS hits
        FROM atomic_entities ae
        JOIN entities e ON e.entity_id = ae.entity_id
        WHERE ae.atomic_id IN ({placeholders})
        GROUP BY e.entity_id
        ORDER BY hits DESC, e.name
        LIMIT ?
        """,
        (*atomic_ids, MAX_GRAPH_NODES),
    ).fetchall()
    nodes: dict[str, dict] = {}
    hits: dict[str, int] = {}
    for row in rows:
        entity_id = str(row["entity_id"])
        nodes[entity_id] = {
            "id": entity_id,
            "label": str(row["name"]),
            "type": str(row["type"] or ""),
            "description": str(row["description"] or ""),
        }
        hits[entity_id] = int(row["hits"] or 0)
    # 补充与问题直接同名/别名的实体，避免只在证据中出现的实体过少。
    if query_terms:
        entity_rows = conn.execute(
            "SELECT entity_id, name, type, description FROM entities"
        ).fetchall()
        for row in entity_rows:
            entity_id = str(row["entity_id"])
            if entity_id in nodes:
                continue
            name_terms = _terms(str(row["name"] or ""))
            if query_terms & name_terms:
                nodes[entity_id] = {
                    "id": entity_id,
                    "label": str(row["name"]),
                    "type": str(row["type"] or ""),
                    "description": str(row["description"] or ""),
                }
                hits[entity_id] = 1
                if len(nodes) >= MAX_GRAPH_NODES:
                    break
    if not nodes:
        return {"nodes": [], "edges": [], "focus": None}
    node_ids = list(nodes)
    node_placeholders = ",".join("?" for _ in node_ids)
    edge_rows = conn.execute(
        f"""
        SELECT t.triple_id AS id, t.subject_id AS source, t.object_id AS target,
               r.name AS label, r.definition,
               COUNT(DISTINCT te.atomic_id) AS evidence
        FROM triples t
        JOIN relations r ON r.relation_id = t.relation_id
        LEFT JOIN triple_evidence te ON te.triple_id = t.triple_id
        WHERE t.subject_id IN ({node_placeholders})
          AND t.object_id IN ({node_placeholders})
        GROUP BY t.triple_id
        ORDER BY evidence DESC, t.triple_id
        LIMIT ?
        """,
        (*node_ids, *node_ids, MAX_GRAPH_EDGES),
    ).fetchall()
    edges = [
        {
            "id": str(row["id"]),
            "source": str(row["source"]),
            "target": str(row["target"]),
            "label": str(row["label"] or ""),
            "definition": str(row["definition"] or ""),
            "evidence": int(row["evidence"] or 0),
        }
        for row in edge_rows
    ]

    adjacency: dict[str, set[str]] = {entity_id: set() for entity_id in nodes}
    for edge in edges:
        adjacency.setdefault(edge["source"], set()).add(edge["target"])
        adjacency.setdefault(edge["target"], set()).add(edge["source"])

    def relevance(entity_id: str) -> tuple[int, int, int, int, str]:
        node = nodes[entity_id]
        label_terms = _terms(f"{node['label']} {node['description']}")
        return (
            1 if adjacency.get(entity_id) else 0,
            len(query_terms & label_terms),
            hits.get(entity_id, 0),
            len(adjacency.get(entity_id, ())),
            node["label"],
        )

    seed = max(nodes, key=relevance)
    selected_ids: set[str]
    if adjacency.get(seed):
        # 只保留焦点实体所在的连通分量，避免一堆孤立数值/文档名把画布撑散。
        component: set[str] = set()
        stack = [seed]
        while stack:
            current = stack.pop()
            if current in component:
                continue
            component.add(current)
            stack.extend(adjacency.get(current, ()))
        selected_ids = component
    else:
        selected_ids = {seed}
        for entity_id in sorted(nodes, key=relevance, reverse=True):
            if len(selected_ids) >= 8:
                break
            selected_ids.add(entity_id)

    if len(selected_ids) > MAX_GRAPH_NODES:
        ordered = sorted(selected_ids, key=relevance, reverse=True)
        selected_ids = set(ordered[:MAX_GRAPH_NODES])
        selected_ids.add(seed)
    selected_edges = [
        edge
        for edge in edges
        if edge["source"] in selected_ids and edge["target"] in selected_ids
    ]
    return {
        "nodes": [nodes[entity_id] for entity_id in selected_ids],
        "edges": selected_edges,
        "focus": seed,
    }


def _query_report_ids(index, query):
    candidates = {value.casefold() for value in rag_sources._RID.findall(query)}
    if not candidates or re.search(r'报告(?:编号|号)|report\s+(?:id|number)', query, re.I):
        return candidates
    return candidates.intersection(
        value.casefold() for row in index.original_records for value in row.primary_ids
    )


def _requested_sources(index, query, report_ids=None):
    """Resolve source mentions locally; document scope is shared by both routes."""
    names={f.document_code:f.document_name for f in [*index.facts,*index.original_records]}
    requested=re.findall(r'(?<![A-Za-z0-9])(?:[a-z]\d{2}|[a-z]\d+-\d+)(?![A-Za-z0-9])',query,re.I)
    found={};residual=query;matched_aliases=set();only_code=None
    title_terms={code:{t for t in _terms(name.replace('_',' ')) if not t.isdigit() and t not in {'pdf','day','final'}}
                 for code,name in names.items()}
    for code,name in names.items():
        aliases=[name]
        if len(Path(name).stem)>=10:aliases.append(Path(name).stem)
        aliases.extend(label for label in requested if re.search(r'\b'+re.escape(label)+r'\b',name,re.I))
        for alias in sorted(set(aliases),key=len,reverse=True):
            match=re.search(re.escape(alias),query,re.I)
            if match:
                found[code]=match.start()
                matched_aliases.add(alias)
                if re.search(r'(?:只|仅)(?:根据|依据|参考|使用|查看)\s*'+re.escape(alias)+r'(?!\s*(?:与|和|及|、))',query,re.I):
                    only_code=code
                # Strip the named source before checking for a separate record request.
                residual=re.sub(re.escape(alias)+r'\s*(?:的)?(?:记录|报告|资料|文件)?','',residual,flags=re.I)
    # Match the document year and topic against uploaded titles and covers.
    if only_code:found={only_code:found[only_code]}
    years=set(re.findall(r'(?<!\d)(?:19|20)\d{2}(?!\d)',query)) if not only_code else set()
    for year in sorted(years):
        if found and not any(word in query for word in ('结合','综合','联合','对照','比较','对比')):continue
        clauses=[part for part in re.split(r'[，,；;：:]|与|和|以及|及',query) if year in part]
        unresolved=[part for part in clauses if not any(re.search(re.escape(a),part,re.I) for a in matched_aliases)]
        if not unresolved:continue
        topic={t for t in _expanded_query_terms(' '.join(unresolved)) if not t.isdigit()}
        candidates=[]
        for code,name in names.items():
            cover=index.sources.get(code,{}).get('pages',{}).get('1','')
            if year not in re.findall(r'(?<!\d)(?:19|20)\d{2}(?!\d)',name+' '+cover):continue
            overlap=title_terms[code]&topic
            unique=any(len(t)>=4 and sum(t in ts for ts in title_terms.values())==1 for t in overlap)
            if len(overlap)>=2 or unique:
                candidates.append((len(overlap)/max(1,len(title_terms[code])),len(overlap),code))
        if candidates:
            _,_,code=max(candidates)
            found.setdefault(code,query.index(year))
    if report_ids is None:
        report_ids = _query_report_ids(index, query)
    history=bool(report_ids or re.search(r'历史(?:报告|记录|经验|案例)|自愿报告|excel|xlsx',query,re.I))
    history_subject=re.sub(r'(?:现场|本次|实测|当班|飞行后|机组|维修人员)(?:的)?记录','事件输入',residual)
    record_words=r'经验|的记录|(?:维修|安全)记录|记录(?:中|里|显示|编号)|报告(?:中|里|的|所|指出|记载|描述|反映|称|人|处理|，|与)|的报告|被报告|报告结论'
    if not found:
        history=history or bool(re.search('历史|'+record_words,re.sub(r'实验室报告|飞行后报告','',history_subject)))
    elif re.search(record_words,re.sub(r'实验室报告|飞行后报告','',history_subject)) and re.search(r'结合|综合|联合|对照|比较|与|和',history_subject):
        history=True
    else:
        clauses=re.split(r'[，,；;：:]|与|和|以及|及|(?:能否|可以|能)?用于',query)
        history=history or any('历史' in part and not any(re.search(re.escape(a),part,re.I) for a in matched_aliases) for part in clauses)
    # A report source differs from "no high-consumption report" in an event.
    history=history or bool(re.search(r'(?:查找|搜索|找).{0,8}(?:报告|记录)',residual) or re.search(record_words,history_subject))
    if only_code:history=False
    ordered=sorted(found,key=lambda code:(found[code],names[code]))
    if history and ordered:
        ordered.extend(code for code,name in names.items() if code not in found and name.lower().endswith('.xlsx'))
    return ordered,history


def retrieve(conn: sqlite3.Connection, query: str, mode: str) -> dict:
    started=time.perf_counter();index=_load_index(conn);profile=_analyze_query(query,mode)
    terms=_expanded_query_terms(query);query_vector,embedding_used=_query_vector(query);phrases=_prepare_phrases(query)
    unseen_weight=math.log(len(index.original_records)+1)
    record_weights={term:index.record_idf.get(term,unseen_weight) for term in terms}
    weighted_query=(record_weights,sum(record_weights.values()))
    scored=[]
    report_ids = _query_report_ids(index, query)
    requested_codes,history_requested=_requested_sources(index,query,report_ids)
    doc_codes=set(requested_codes)
    requested_pages={int(p) for p in re.findall(r'第\s*(\d+)\s*页',query)} if len(doc_codes)==1 else set()
    identifier_query = rag_sources._RID.sub(
        lambda match: '' if match[0].casefold() in report_ids else match[0], query
    )
    identifiers={term for term in _WORD_RE.findall(identifier_query.casefold())
                 if (re.fullmatch(r'\d{3,}/\d{3,}',term) or
                     (len(term)>=10 and any(c.isalpha() for c in term) and any(c.isdigit() for c in term)))
                 and term.upper() not in profile.models}
    for fact in [*index.facts,*index.original_records]:
        if _is_metadata_fact(fact.fact):continue
        anchor=bool(identifiers & fact.terms or report_ids & {v.casefold() for v in fact.primary_ids})
        if report_ids and fact.kind=='history' and not report_ids & {v.casefold() for v in fact.primary_ids}:continue
        if doc_codes and fact.document_code not in doc_codes:continue
        if requested_pages and fact.page not in requested_pages:continue
        if (profile.targets and fact.models and not profile.comparison and fact.document_code not in doc_codes
                and not any(rag_sources.model_matches(t,m) for t in profile.targets for m in fact.models)):continue
        lexical=(_record_score(terms,fact,index.record_idf,unseen_weight,weighted_query) if fact.retrieval_origin=='record'
                 else _lexical_score(query,terms,fact))
        vector=max(0.,cosine(query_vector,fact.vector)) if query_vector is not None and fact.vector is not None else 0.
        # A source-type preference alone must not create relevance.
        if not anchor and not (fact.document_code in doc_codes and lexical>0):
            if fact.retrieval_origin!='record' and (vector<.48 if query_vector is not None else lexical<.12):continue
        if fact.retrieval_origin=='record':
            # A long cross-source question dilutes coverage; require actual
            # term overlap rather than a fixed fraction of the whole question.
            if len(terms & fact.terms)<2 and not anchor:continue
            score=lexical
        else:
            score=.78*vector+.22*lexical if query_vector is not None else lexical
        if fact.retrieval_origin!='record':score+=min(.25,_phrase_boost(fact,query,phrases))
        if profile.targets and any(rag_sources.model_matches(t,m) for t in profile.targets for m in fact.models):score+=.06
        if fact.kind=="technical" and mode!="risk":score+=.015
        if fact.kind=="history" and mode=="risk":score+=.02
        scored.append((score,fact))
    # Exact event/report identifiers are retrieval anchors, not a weak semantic
    # bonus. Preserve their parent page ahead of broad topic matches.
    scored.sort(key=lambda x:(bool(identifiers & x[1].terms or report_ids & {v.casefold() for v in x[1].primary_ids}),x[0]),reverse=True)
    inferred_history=(not requested_codes and max((s for s,f in scored if f.kind=='history' and f.vector),default=0.)>=.65
        and max((s for s,f in scored if f.kind=='history' and f.vector),default=0.)>
            max((s for s,f in scored if f.kind!='history'),default=0.)+.05)
    history_requested=history_requested or inferred_history
    # Group all ranked atoms into parents before applying the evidence budget.
    # Top-40 atoms can otherwise all come from the same few pages.
    selected=scored
    if identifiers and not profile.comparison and not requested_codes:
        anchor_sources={f.document_code for _,f in scored if identifiers&f.terms}
        if anchor_sources:selected=[pair for pair in selected if pair[1].document_code in anchor_sources]
    # Raw rows have no embedding. For history/record questions keep a small
    # independent keyword route, so summary vectors cannot crowd it out.
    if history_requested:
        record_seeds=[pair for pair in scored if pair[1].retrieval_origin=='record'][:3]
        seed_ids={f.atomic_id for _,f in record_seeds}
        selected=record_seeds+[pair for pair in selected if pair[1].atomic_id not in seed_ids]
    # Historical examples cannot answer a live external fact merely because
    # they mention the same city or generic activity. Require a technical seed
    # unless the query actually asks for records/experience.
    if not history_requested and not requested_codes:
        technical_cut=.28 if query_vector is None else .5
        technical=any(f.kind!='history' and s>=technical_cut for s,f in scored)
        strong_record=any(f.retrieval_origin=='record' and s>=.3 and len(terms&f.terms)>=4 for s,f in scored)
        if not technical and not strong_record:selected=[]
    selected=_expand_source_pages(selected,index,query,mode,requested_codes,identifiers)
    selected=_add_procedure_pages(selected,index,query)
    if requested_pages:selected=[(s,f) for s,f in selected if f.page in requested_pages]
    if not requested_pages and not re.search(r'步骤|顺序|流程|程序|操作|处置|处理|怎么|如何|措施|清洗|清洁|试车|复查|间隔|时限|(?<![A-Za-z0-9])(?:procedure\d*|FH|FC)(?![A-Za-z0-9])',query,re.I):
        selected=[(s,f) for s,f in selected if not (
            re.search(r'procedure\s*\d|oil circuit cleaning',f.source_text,re.I)
            and len(re.findall(r'(?:^|\n)\s*\d+[.)、]',f.source_text))>=3)]
    if index.sources:
        source_cut=.22 if query_vector is None else .5
        selected=[(s,f) for s,f in selected if s>=source_cut or (f.document_code in requested_codes and s>=.35)
                  or f.retrieval_origin=='record' or report_ids or requested_pages]
    if not history_requested and any(f.kind!='history' for _,f in selected):
        selected=[(s,f) for s,f in selected if f.kind!='history']
    if mode=='risk' and not requested_codes and selected:
        primary=selected[0][1].document_code
        local=[];parent_keys=set()
        for pair in selected:
            key=(pair[1].document_code,pair[1].source_location)
            if pair[1].document_code==primary and (key in parent_keys or len(parent_keys)<7):
                local.append(pair);parent_keys.add(key)
        ids={f.atomic_id for _,f in local}
        selected=local+[pair for pair in selected if pair[1].atomic_id not in ids]
    selected=_complete_task_context(selected,index,query)
    if requested_pages:selected=[(s,f) for s,f in selected if f.page in requested_pages]
    evidence=_materialize_evidence(selected,profile,mode,requested_codes,query)
    documents={e["document_code"]:{"code":e["document_code"],"file_name":e["document_name"]} for e in evidence}
    ids=[aid for e in evidence for aid in e["atomic_ids"]]
    graph=_graph_payload(conn,ids,terms)
    visual=_select_visual_evidence(conn,evidence,profile,mode,query)
    return {"evidence":evidence,"documents":list(documents.values()),"graph":graph,"visual":visual,
            "embedding_used":embedding_used,"elapsed_ms":int((time.perf_counter()-started)*1000),
            "plan":{"requested_codes":requested_codes,"history_requested":history_requested,
                    "missing_requested_codes":[c for c in requested_codes if c not in documents]}}

_SYSTEM_PROMPT = """你是航空维修资料助手。只用给定证据；用户事件是待核查输入，不是手册依据。
原文支撑结论，未核验摘要仅作线索。每条结论引用实际支持它的E编号。
保留型号、构型、装配位置、条件、比较符、单位、步骤、先到为准和例外。同名部件按位置分开，每项措施绑定其对象，不跨页合并不同对象。区分处置区间与累计寿命；跨期资料区分早期计划与后续明确发布，发布不等于本机构型适用。统计提前量不作为单机保证余量。原文缺单位不补。实测值写明输入角色，不改写为手册限值。
型号或条件不适用，明确说明不能套用，不扩大子型号范围。比较题每个型号单独一条，说明来源贡献和边界。保留机队/样本/单事件范围，机队结论不改成单事件因果；输入矛盾不替用户裁定。未检索到不等于原文件不存在。
以问题指明的对象为准：复盘记录时标明报告的发现、推测与处理结论，不另造本次事件；质疑与答复按阶段区分。新事件用案例作线索，保留原文明确的工程关联，只把未证实部分标未知。措施先核适用性，未核定只作核查方向，不作放行结论。
直接回答问题，省略重复背景。首次出现影响理解的术语，选最多3个在terms中用原文说明其含义或作用并引用，不抄无关统计；原文未展开缩写时不造全称。故障消息分类不等于本系统关注分级。追问术语时直接解释所问词。未知和未覆盖部分简短说明，不凑原因或建议。只输出JSON。"""


def _prompt(query, mode, evidence, profile, visual=None, conversation_hint='', hypothetical=False, user_image_count=0):
    earlier,separator,latest=query.rpartition('\n本轮问题（优先）：')
    lines=[f"模式：{mode}；目标对象：{'、'.join(profile.targets) or '未指定'}",f"当前问题/事件：{latest if separator else query}"]
    if separator:
        merged=('补充/新增条件' in latest or '更正后输入为' in latest)
        lines.append(('沿用条件与本轮补充合并后重新研判（不重答旧问题）：' if merged else '沿用条件，仅用于理解本轮问题，不重答旧问题：')+earlier)
        if merged:
            lines.append('本轮补充/更正的输入必须参与判据比较（趋势或测量值须给出比较结论），不得回称“未提供该数据”，也不得只回答上一轮假设。')
    if hypothetical:
        lines.append('本轮是假设情景：假设值已并入上文条件，须按合并后的全部条件（含本轮假设输入）重新研判，不只回答上一轮假设；不得写“本次实测/本机实测/本事件实测”，改用“假设输入为…”或“若按该值…”；不得把假设值写成实际记录、已发生事件或放行依据。')
    if conversation_hint:
        lines.append('历史对话（当前会话全部轮次，仅用于理解指代与延续条件，不是证据、不得沿用其中的风险等级或E编号）：'+conversation_hint+
                     '\n本轮条件优先；未说明参数的数值更正先澄清。重新依据以下原文判断，新话题不继承无关条件。')
    if re.search(r'能不能|能否|是否|可不可以|会不会|够不够|行不行|需不需要', latest if separator else query):
        lines.append('若本轮是“能不能/能否/是否/可不可以/会不会/够不够”类问题：headline 第一句先给明确判断（能/不能/不能据此排除/证据不足），再给关键依据；不要只罗列判据或把问题复述成背景。')
    named={e['document_code'] for e in evidence if any(re.search(re.escape(label),query,re.I)
        for label in re.findall(r'(?<![A-Za-z0-9])(?:[A-Z]\d{2}|[A-Z]\d+-\d+)(?![A-Za-z0-9])',e['document_name'],re.I))}
    counts=Counter(e['document_code'] for e in evidence)
    contributing={code for code,count in counts.items() if count>=2}
    kinds={e.get('kind') for e in evidence}
    multi_source=bool(evidence) and (
        len(named)>=2 or profile.comparison
        or ('history' in kinds and any(k!='history' for k in kinds))
        or (len(contributing)>=2 and (mode=='risk' or bool(re.search(
            r'能不能排除|能否排除|是否排除|有无冲突|是否一致|等同|区别|差异|关系|分别|对照|比较|综合|结合|复盘',query)))))
    if len(named)>1:lines.append('多源回答先列各资料的直接证据（含调查发现及反证），再说明联系。不用处置流程代替机制；未请求步骤不展开。')
    if multi_source:
        lines.append('多份资料参与结论时用 source_notes 说明每份资料贡献了什么：document 用上面列出的资料名，contribution 写该资料提供的判据、案例或与其他资料的补充/不同（只用事实，不写成放行结论），只列有实质贡献的资料 1–3 条；没有跨资料综合就不输出该字段。')
    seen_headers=set()
    for e in evidence:
        scope='、'.join(e.get('models') or []) or '未确认'
        basis='原始证据' if e.get('source_verified') else '未核验抽取摘要（不能当作原文）'
        text=e['fact']
        if e.get('page',0)>0:
            headers=[line for line in text.splitlines() if re.search(r'(?i:\b(?:meeting|symposium)\b)',line)]
            unique=[line for line in headers if (e['document_code'],line) not in seen_headers]
            seen_headers.update((e['document_code'],line) for line in headers)
            text='\n'.join([*unique,_page_body(text)])
        lines.append(f"[{e['id']}] {e['document_name']}；{e['source']}；机型={scope}；{basis}；类型={e['kind']}\n{text}")
    if visual:
        lines.append('附图按发送顺序对应：'+'；'.join(f"图{pos+1} = {','.join(v['evidence_ids'])}（{v['document_name']}第{v['page']}页）" for pos,v in enumerate(visual)))
    if user_image_count:
        lines.append(f'用户另附 {user_image_count} 张图片，作为问题输入的一部分，排在所有资料页图之后。')
        lines.append('文字层未覆盖的图中标注只放image_readings：最多4条，按对象原样转录，每条引用其原页E编号。items只放其他有文字依据的结论，可为空；不在标题/正文重复材料标注，不猜模糊文字，不据转录扩成维修指令或风险判据。')
    schema='''{"status":"answered|partial|insufficient|conflict","confidence":"高|中|低","items":[{"text":"单条结论","evidence":["E1"]}],"terms":[{"term":"原词","quote":"原文短引句","text":"术语：原文中的含义或作用","evidence":["E1"]}],"limitations":[]}'''
    if mode!='risk':
        schema=schema[:-1]+',"headline":"一句直接结论","headline_evidence":["E1"]}'
    if visual:
        schema=schema[:-1]+',"image_readings":[{"quote":"原图连续标注文字","evidence":["E1"]}]}'
    if mode=='risk':
        signal_schema=('"risk_signal":{"level":"高|中|低|无法判断","text":"最可能的工程参考判断（不是手册风险等级）","evidence":["E1"],'
                       '"alternatives":[{"text":"其他可能及其与最可能判断的区别","evidence":["E1"]}],'
                       '"next_evidence":{"text":"下一步最有价值的证据或关注点","evidence":["E1"]}')
        if multi_source:
            signal_schema+=',"source_notes":[{"document":"资料名","contribution":"该资料贡献/补充/与其他资料的不同","evidence":["E1"]}]'
        schema=schema[:-1]+',"assessments":[{"state":"已触发|未触发|未能判定|不适用","applicability":"适用|待核|不适用","urgency":"高|中|低","comparison":{"observed":"实测量含单位","trigger":">|>=|<|<=|=","threshold":"原文阈值含单位"},"text":"实测比较与处置依据","evidence":["E1"]}],'+signal_schema+'},"risk_dimensions":{'+','.join(
            '"'+key+'":{"state":"'+state+'","text":"判断依据","evidence":["E1"]}'
            for key,state in [('cause','已确认|未确认'),
                              ('information','充分|部分缺失|不足'),('conflict','有冲突|未发现冲突|未能判定')])+'}}'
    elif multi_source:
        schema=schema[:-1]+',"source_notes":[{"document":"资料名","contribution":"该资料贡献/补充/与其他资料的不同","evidence":["E1"]}]}'
    lines.append('引用仅用'+','.join(e['id'] for e in evidence)+'，不能把页号当E编号；合并多个原页的结论须列出实际支持它的各页编号。输出一个JSON对象，结构：\n'+schema)
    lines.append('''
每个要点只写一次，只答当前所问，不凑条数。并列问题逐项答全；保留判据任务号，省略无关发布年月。程序题完整列步骤、分支与重复条件。limitations无缺口留空，最多2项，只写影响所问结论的缺口。
''')
    if mode=='risk':
        lines.append('''assessments只列当前事件的异常/告警判据，一条一个阈值或条件分支，最多6条；申请材料不是异常判据。同一量的排故值和最大可用值分开。数值型comparison.trigger填原文触发方向（超过用>，不能因本机低于阈值而改成<），observed填输入，threshold填原文阈值；缺值或告警型填null。每条text以“本次实测”标明输入角色，保留单位和比较关系，通常一句，不抄多余换算单位。缺适用性/测量口径/实际值仅使该条待核。明确告警可直接匹配判据；询问判据不代表已触发。历史复盘按记录状态判断。
urgency是该判据触发后原文支持的处置关注度：高=超最大可用/继续使用边界、明确NOGO/紧急处置或已发生严重事件；中=已触发排故/限期纠正；低=原文仅要求常规监控。这是本系统的处置关注分层，不是官方安全风险矩阵。根因未明不降级；一般核实缺项不能算已触发排故。型号/构型不明，或仅有旧版计划而无法确认现行适用时，applicability=待核。不要假设已进入特批续期流程再拿其材料缺项作为异常。
risk_dimensions 是给用户看的四维状态，不是官方风险矩阵。risk_signal 是独立的“工程参考判断”，只根据证据中明确的已发生后果、复发判断或风险描述给出，不是手册判据等级：有“极大概率/会再次/已导致/高风险”等明确报告判断时可为高；只有“可能/存在风险/需关注”为中；已核对适用判据明确未触发且无其他风险为低；证据没有明确工程后果为无法判断。risk_signal.text 要直接回答用户：先用完整句子给工程判断或后果，不要以“最可能/最可能的工程判断”这样的标签开头；若用户同时问“该做什么/怎么处理/下一步怎么办”，再用一句话给出原文支持的首要处置动作（只写1项，不得扩展全套流程）；证据只支持事实描述时写清这些事实的直接含义，不写“关键判据待核”，不要把可能写成已发生，不得给放行结论或维修指令，必须引用实际支持它的E编号。alternatives 仅在证据支持其他解释时列0–2条，写清与最可能判断的区分点；next_evidence 给1条最值得补做或核对的证据/关注点，说明它如何区分上述可能，没有依据就不输出该字段。
等级与标题由程序汇总，不输出。items只列本次相关处置，1–2条，不复述assessments中的比较或展开全套申请流程；其余三维各一句短理由，不超过25字。terms解释本次新词，最多2个。''')
    else:
        lines.append('headline一句概括，数值、任务和步骤只在items写一次。证据不足时status=insufficient；有部分答案则partial，不编造剩余项。')
    return '\n\n'.join(lines)


def _normalize_answer(raw, evidence, mode, query='', audit=None):
    return rag_checks.normalize(raw,evidence,mode,query,audit)


def _enforce_headline_boundary(answer):
    # Titles have their own supporting citations; unrelated limitations need not erase them.
    return answer


def _mark_hypothetical(answer):
    """A hypothetical turn must not present its values as actual measurements."""
    if not isinstance(answer, dict):
        return answer
    def fix(text):
        return (str(text).replace('本次实测', '假设输入').replace('本机实测', '假设输入')
                .replace('本事件实测', '假设输入'))
    answer = dict(answer)
    answer['headline'] = fix(answer.get('headline') or '')
    answer['summary'] = fix(answer.get('summary') or '')
    answer['sections'] = [dict(section, items=[dict(item, text=fix(item.get('text') or '')) for item in section.get('items') or []])
                          for section in answer.get('sections') or []]
    answer['assessments'] = [dict(item, text=fix(item.get('text') or '')) for item in answer.get('assessments') or []]
    signal = answer.get('risk_signal')
    if isinstance(signal, dict):
        signal = dict(signal, text=fix(signal.get('text') or ''))
        if signal.get('next_evidence'):
            signal['next_evidence'] = dict(signal['next_evidence'], text=fix(signal['next_evidence'].get('text') or ''))
        answer['risk_signal'] = signal
    note = '本轮为假设情景，回答中的数值是假设输入，不代表实际事件记录。'
    limitations = list(answer.get('limitations') or [])
    if not any('假设情景' in str(item) for item in limitations):
        limitations.insert(0, note)
    answer['limitations'] = limitations[:6]
    return answer


def _qualify_unscoped_headline(answer, profile, evidence):
    """An event without a stated engine type must not present a model-specific limit as universal."""
    if not isinstance(answer, dict) or profile.targets:
        return answer
    headline = str(answer.get('headline') or '')
    if not re.search(r'限值|阈值|最大可用|最大服务|判据|超过|高于|低于|不超过|超限', headline):
        return answer
    models = sorted({model for item in evidence for model in item.get('models') or []})
    if not models:
        return answer
    families = sorted({model.split('-')[0] for model in models})
    label = models[0] if len(models) == 1 else (families[0] if len(families) == 1 else '')
    prefix = f'按现有{label}资料，' if label else '按现有资料，'
    if headline and prefix not in headline and (not label or label not in headline):
        answer = dict(answer)
        answer['headline'] = prefix + headline
    return answer

def _reasoning_effort(mode: str, profile: QueryProfile) -> str:
    """默认不用原生 CoT：JSON 模式下思考链容易触发截断/重试，反而更慢更贵。

    保留显式实验开关：RAG_DEEP_REASONING=1 时风险题用 low、复杂问答用 low。
    正常演示保持 none，用提示词内的结构化推理和确定性证据审计保证质量。
    """
    if (os.environ.get("RAG_DEEP_REASONING") or LLM_ENV.get("RAG_DEEP_REASONING")) != "1":
        return "none"
    if mode == "risk":
        return "low"
    if profile.cause and (profile.action or profile.enumeration):
        return "low"
    return "none"


def _generate_answer(
    query: str,
    mode: str,
    evidence: list[dict],
    profile: QueryProfile,
    visual: list[dict] | None = None,
    reasoning_effort: str = "none",
    audit: dict | None = None,
    conversation_hint: str = '',
    hypothetical: bool = False,
    user_images: list[bytes] | None = None,
    progress: Callable[[str, str], None] | None = None,
) -> tuple[dict | None, str | None]:
    visual = visual or []
    user_images = user_images or []
    image_ids = set()
    images: list[bytes] = []
    for item in visual:
        path = item.get("_image_path")
        if not path:
            continue
        try:
            images.append(Path(path).read_bytes())
            image_ids.update(item.get('evidence_ids', []))
        except OSError:
            continue
    page_image_count=len(images)
    images.extend(user_images)
    for item in evidence:
        item['visual_attached'] = item['id'] in image_ids
    sent_visual=[item for item in visual if any(i in image_ids for i in item.get('evidence_ids',[]))]
    if audit is not None:
        audit.update(visual_sent_count=page_image_count,visual_sent_evidence=sorted(image_ids),user_image_count=len(user_images))
    prompt = _prompt(query, mode, evidence, profile, sent_visual, conversation_hint, hypothetical, len(user_images))
    max_tokens = 3000 if reasoning_effort != "none" else 2400
    try:
        client = LLMClient()

        def call():
            if images:
                return client.complete_multimodal_json_multi(
                    prompt,
                    images,
                    system=_SYSTEM_PROMPT,
                    reasoning_effort=reasoning_effort,
                    max_tokens=max_tokens,
                    single_attempt=True,
                    capture=audit,
                    root_keys=('limitations','risk_dimensions','assessments','terms','image_readings','risk_signal'),
                )
            return client.complete_json(
                prompt,
                system=_SYSTEM_PROMPT,
                reasoning_effort=reasoning_effort,
                max_tokens=max_tokens,
                single_attempt=True,
                capture=audit,
                root_keys=('limitations','risk_dimensions','assessments','terms','image_readings','risk_signal'),
            )
        try:
            raw = call()
        except Exception as first_error:  # noqa: BLE001
            # Only a failed generation is retried once; a successful answer is
            # still generated in a single call.
            print(f"[rag] answer generation failed once, retrying: {type(first_error).__name__}: {first_error}", flush=True)
            if audit is not None:
                audit['generation_retry'] = type(first_error).__name__ + ': ' + str(first_error)[:300]
            raw = call()
        if progress is not None:
            progress('organizing', '正在核对引用并整理回答…')
        return _normalize_answer(raw, evidence, mode, query, audit), None
    except (LLMError, ValueError, Exception) as exc:  # noqa: BLE001
        print(f"[rag] answer generation failed: {type(exc).__name__}: {exc}", flush=True)
        if audit is not None:
            audit['error'] = type(exc).__name__ + ': ' + str(exc)
        return None, "结论生成失败，已保留检索证据，请稍后重试。"


def _answer_cache_get(
    signature: tuple[int, int, int, str],
    mode: str,
    query: str,
) -> dict | None:
    key = (signature, mode, query.strip().casefold())
    now = time.monotonic()
    with _ANSWER_CACHE_LOCK:
        item = _ANSWER_CACHE.get(key)
        if item is None:
            return None
        created_at, payload = item
        if now - created_at > ANSWER_TTL_SECONDS:
            _ANSWER_CACHE.pop(key, None)
            return None
        return copy.deepcopy(payload)


def _answer_cache_put(
    signature: tuple[int, int, int, str],
    mode: str,
    query: str,
    payload: dict,
) -> None:
    if payload.get("answer") is None:
        return
    key = (signature, mode, query.strip().casefold())
    with _ANSWER_CACHE_LOCK:
        if len(_ANSWER_CACHE) >= ANSWER_CACHE_SIZE:
            oldest = min(_ANSWER_CACHE, key=lambda item: _ANSWER_CACHE[item][0])
            _ANSWER_CACHE.pop(oldest, None)
        _ANSWER_CACHE[key] = (time.monotonic(), copy.deepcopy(payload))


def answer_query(
    conn: sqlite3.Connection,
    query: str,
    mode: str,
    *,
    fresh: bool = False,
    context: dict | None = None,
    images: list[str] | None = None,
    progress: Callable[[str, str], None] | None = None,
) -> dict:
    started = time.perf_counter()
    original_query=query
    def report(phase: str, label: str) -> None:
        if progress is not None:
            progress(phase, label)
    report('preparing', '正在理解问题…')
    user_images=_decode_user_images(images)
    term_only=(rag_conversation.term_intent(original_query)
               and not re.search(r'^(?:它|这个|该|此|上面|刚才|这个部件|这个名字)', original_query.strip()))
    if term_only:
        # A definition question is a new information need; do not let the prior
        # event become the answer context. The same evidence/checks still apply.
        query=original_query
        _, conversation_hint=rag_conversation.prepare(original_query,context)
        actual_query=None
        mode='ask'
    else:
        query, conversation_hint=rag_conversation.prepare(query,context)
        actual_query=rag_conversation.actual_baseline(original_query,context)
    image_text=_transcribe_user_images(user_images)
    if image_text:
        # The screenshot/photo may contain the actual question or defect labels.
        # Use its transcription to improve retrieval, but keep it as user input,
        # not as an E-numbered source.
        query=query+'\n\n[用户图片内容]\n'+image_text
    carry_query=query
    cache_query=query+'\n[指代片段]'+conversation_hint+'\n[实际基线]'+(actual_query or '')
    index = _load_index(conn)
    profile = _analyze_query(query, mode)
    if not fresh and not user_images:
        cached = _answer_cache_get(index.signature, mode, cache_query)
        if cached is not None:
            cached["meta"]["cached"] = True
            cached["meta"]["generated_elapsed_ms"] = cached["meta"].get("elapsed_ms", 0)
            cached["meta"]["elapsed_ms"] = int((time.perf_counter() - started) * 1000)
            cached['query']=original_query
            return cached
    effort = _reasoning_effort(mode, profile)
    report('retrieving', '正在检索资料页…')
    retrieval = retrieve(conn, query, mode)
    evidence = retrieval["evidence"]
    report('analyzing', '正在阅读证据…')
    if not evidence:
        embedding_failed = retrieval.get('embedding_used') is False
        missing_summary=('本次检索服务暂时不可用，已改用关键词检索但未命中；请稍后重试或更换问法。'
                         if embedding_failed else '本次未检索到适用证据，不足以支持所问结论。')
        return {
            "ok": True,
            "mode": mode,
            "query": original_query,
            "context_query": carry_query,
            "actual_query": actual_query,
            "hypothetical": bool(actual_query or rag_conversation.hypothetical(original_query)),
            "answer": rag_checks.boundary(mode,'知识不足，无法回答本题',missing_summary),
            "notice": None,
            "evidence": [],
            "documents": [],
            "graph": {"nodes": [], "edges": []},
            "visual": [],
            "meta": {
                "evidence_count": 0,
                "document_count": 0,
                "retrieval": "none",
                "elapsed_ms": int((time.perf_counter() - started) * 1000),
                "cached": False,
                "reasoning_effort": effort,
                "llm_tokens": {"calls": 0, "prompt_tokens": 0, "completion_tokens": 0},
            },
        }
    visual = retrieval.get("visual") or []
    visual_images = [
        {
            key: value
            for key, value in item.items()
            if not key.startswith("_")
        }
        for item in visual
    ]
    llm_started = time.perf_counter()
    answer_audit = {}
    is_hypothetical = bool(actual_query or rag_conversation.hypothetical(original_query))
    with track_usage() as request_usage:
        answer = _apply_applicability_guard(None, profile, evidence, mode, query)
        error = None
        if answer is None:
            answer, error = _generate_answer(query, mode, evidence, profile, visual, effort, answer_audit,
                                             conversation_hint, is_hypothetical, user_images, progress)
    sent_ids=set(answer_audit.get('visual_sent_evidence',[]))
    visual_images=[v for v in visual_images if sent_ids.intersection(v['evidence_ids'])]
    if answer is not None:
        answer = _apply_applicability_guard(
            answer, profile, evidence, mode, query, index.document_models
        )
        answer = _enforce_headline_boundary(answer)
        if mode == 'risk':
            answer = _qualify_unscoped_headline(answer, profile, evidence)
        if is_hypothetical:
            answer = _mark_hypothetical(answer)
    llm_ms = int((time.perf_counter() - llm_started) * 1000)
    usage = request_usage.as_dict()
    elapsed_ms = int((time.perf_counter() - started) * 1000)
    payload = {
        "ok": True,
        "mode": mode,
        "query": original_query,
        "context_query": carry_query,
        "actual_query": actual_query,
        "hypothetical": is_hypothetical,
        "answer": answer,
        "notice": error,
        "evidence": evidence,
        "documents": retrieval["documents"],
        "graph": retrieval["graph"],
        "visual": visual_images,
        "meta": {
            "evidence_count": len(evidence),
            "document_count": len(retrieval["documents"]),
            "retrieval": "hybrid" if retrieval["embedding_used"] else "keyword",
            "retrieval_ms": retrieval["elapsed_ms"],
            "elapsed_ms": elapsed_ms,
            "visual_count": len(visual_images),
            "visual_selected_count": len(visual),
            "visual_sent_count": answer_audit.get('visual_sent_count',0),
            "user_image_count": len(user_images),
            "cached": False,
            "reasoning_effort": effort,
            "llm_ms": llm_ms,
            "llm_tokens": usage,
            "answer_audit": answer_audit,
            "retrieval_plan": retrieval.get('plan',{}),
        },
    }
    if not user_images:
        _answer_cache_put(index.signature, mode, cache_query, payload)
    return payload
