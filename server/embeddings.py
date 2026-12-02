"""DashScope 文本向量客户端，使用本地 SQLite 缓存。"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import sqlite3
import struct
import threading
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

try:
    from .llm import ENV, read_env
except ImportError:  # python server/app.py
    from llm import ENV, read_env

ROOT = Path(__file__).resolve().parent.parent
CACHE_PATH = ROOT / "server" / "data" / "embedding_cache.sqlite"
DEFAULT_BASE_URL = "https://dashscope.aliyuncs.com/compatible-mode/v1/embeddings"
DEFAULT_MODEL = "qwen3.7-text-embedding"
DIMENSIONS = 1024
EMBEDDING_WORKERS = 8
EMBEDDING_TIMEOUT = float(os.getenv("DASHSCOPE_EMBED_TIMEOUT", "15"))
_SUMPROD = getattr(math, 'sumprod', None)


class EmbeddingError(RuntimeError):
    pass


def _normalize(vector: list[float]) -> list[float]:
    norm = math.sqrt(sum(value * value for value in vector))
    if norm <= 0:
        return vector
    return [value / norm for value in vector]


def cosine(query: list[float], vector: list[float]) -> float:
    if len(query) != len(vector):
        return -1.0
    if _SUMPROD is not None:
        return _SUMPROD(query, vector)
    return sum(left * right for left, right in zip(query, vector))


class EmbeddingClient:
    def __init__(self) -> None:
        values = read_env()
        self.api_key = (
            values.get("DASHSCOPE_API_KEY", "")
            or os.environ.get("DASHSCOPE_API_KEY", "")
            or ENV.get("DASHSCOPE_API_KEY", "")
        )
        if not self.api_key:
            raise EmbeddingError("缺少 DASHSCOPE_API_KEY")
        self.base_url = (
            values.get("EMBEDDING_BASE_URL", "")
            or os.environ.get("EMBEDDING_BASE_URL", "")
            or DEFAULT_BASE_URL
        )
        self.model = (
            values.get("EMBEDDING_MODEL", "")
            or os.environ.get("EMBEDDING_MODEL", "")
            or DEFAULT_MODEL
        )
        self._db: sqlite3.Connection | None = None
        self._lock = threading.RLock()
        self._init_cache()

    def _init_cache(self) -> None:
        try:
            CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
            self._db = sqlite3.connect(CACHE_PATH, timeout=10, check_same_thread=False)
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute(
                "CREATE TABLE IF NOT EXISTS embedding_cache (key TEXT PRIMARY KEY, vec BLOB NOT NULL)"
            )
            self._db.commit()
        except (sqlite3.Error, OSError):
            self._db = None

    def _cache_key(self, text: str) -> str:
        return hashlib.sha256(f"{self.model}|{DIMENSIONS}|{text}".encode("utf-8")).hexdigest()

    def _load_cached(self, texts: list[str]) -> dict[str, list[float]]:
        if self._db is None:
            return {}
        keys = [self._cache_key(text) for text in texts]
        result: dict[str, list[float]] = {}
        with self._lock:
            for offset in range(0, len(keys), 400):
                chunk = keys[offset : offset + 400]
                placeholders = ",".join("?" for _ in chunk)
                for key, blob in self._db.execute(
                    f"SELECT key, vec FROM embedding_cache WHERE key IN ({placeholders})", chunk
                ):
                    if not isinstance(blob, (bytes, bytearray)):
                        continue
                    if len(blob) != DIMENSIONS * 4:
                        continue
                    result[key] = list(struct.unpack(f"<{DIMENSIONS}f", blob))
        return result

    def _save_cached(self, rows: list[tuple[str, list[float]]]) -> None:
        if self._db is None or not rows:
            return
        with self._lock:
            self._db.executemany(
                "INSERT OR REPLACE INTO embedding_cache(key, vec) VALUES (?, ?)",
                [(key, struct.pack(f"<{DIMENSIONS}f", *vector)) for key, vector in rows],
            )
            self._db.commit()

    def _post(self, texts: list[str]) -> tuple[list[list[float]], int]:
        payload = {
            "model": self.model,
            "input": texts,
            "encoding_format": "float",
        }
        request = urllib.request.Request(
            self.base_url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            method="POST",
        )
        request.add_header("Content-Type", "application/json")
        request.add_header("Authorization", f"Bearer {self.api_key}")
        try:
            with urllib.request.urlopen(request, timeout=EMBEDDING_TIMEOUT) as response:
                body = response.read().decode("utf-8", "replace")
                data = json.loads(body)
        except urllib.error.HTTPError as exc:
            raise EmbeddingError(f"Embedding HTTP {exc.code}") from exc
        except (urllib.error.URLError, TimeoutError, OSError, json.JSONDecodeError) as exc:
            raise EmbeddingError(f"Embedding 请求失败：{type(exc).__name__}") from exc
        data_items = data.get("data") or []
        vectors: list[list[float]] = []
        by_index: dict[int, list[float]] = {}
        for item in data_items:
            vector = item.get("embedding") if isinstance(item, dict) else None
            if not isinstance(vector, list):
                continue
            index = int(item.get("index", len(by_index)))
            by_index[index] = [float(value) for value in vector]
        for index in range(len(texts)):
            vectors.append(by_index.get(index) or [])
        return vectors, int((data.get("usage") or {}).get("total_tokens") or 0)

    def embed_texts(self, texts: list[str], *, batch_size: int = 20) -> list[list[float]]:
        clean = [text.strip() for text in texts]
        if not clean:
            return []
        cached = self._load_cached(clean)
        result: list[list[float] | None] = [cached.get(self._cache_key(text)) for text in clean]
        missing = [(index, text) for index, text in enumerate(clean) if not result[index]]
        batches = [
            missing[offset : offset + batch_size]
            for offset in range(0, len(missing), batch_size)
        ]

        def fetch(batch: list[tuple[int, str]]) -> list[tuple[int, str, list[float]]]:
            vectors, _tokens = self._post([text for _, text in batch])
            rows: list[tuple[int, str, list[float]]] = []
            for (index, text), vector in zip(batch, vectors):
                if len(vector) != DIMENSIONS:
                    raise EmbeddingError("Embedding 维度与配置不一致")
                rows.append((index, text, _normalize(vector)))
            return rows

        if batches:
            with ThreadPoolExecutor(max_workers=min(EMBEDDING_WORKERS, len(batches))) as pool:
                futures = [pool.submit(fetch, batch) for batch in batches]
                for future in as_completed(futures):
                    rows = future.result()
                    cache_rows: list[tuple[str, list[float]]] = []
                    for index, text, normalized in rows:
                        result[index] = normalized
                        cache_rows.append((self._cache_key(text), normalized))
                    self._save_cached(cache_rows)
        return [vector or [0.0] * DIMENSIONS for vector in result]
