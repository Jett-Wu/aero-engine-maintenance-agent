"""多模态语言模型客户端。

配置来自项目根目录的 `.env` 或环境变量：
  DEEPSEEK_API_KEY / DEEPSEEK_MODEL（多模态推理模型，作为 base model）
  DASHSCOPE_API_KEY（文本向量模型，见 embeddings.py）

纪律：
- 不在日志/异常里输出 API Key；
- JSON 严格解析，格式错误只做一次机械修复重试；
- 空正文视为可重试失败（思考链吃满 max_tokens 的已知情况）。
"""

from __future__ import annotations

import json
from contextlib import contextmanager
from contextvars import ContextVar
import os
import re
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent
ENV_PATH = ROOT / ".env"

DEFAULT_BASE_URL = "https://api.deepseek.com/chat/completions"
DEFAULT_MODEL = "deepseek-flash"
DEFAULT_MAX_TOKENS = 32768
DEFAULT_TIMEOUT = 180.0
DEFAULT_SEED = 42


def read_env(path: Path = ENV_PATH) -> dict[str, str]:
    values: dict[str, str] = {}
    if not path.exists():
        return values
    for line in path.read_text(encoding="utf-8", errors="ignore").splitlines():
        match = re.match(r"^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$", line)
        if match:
            values[match.group(1)] = match.group(2).strip().strip('"').strip("'")
    return values


ENV = read_env()


class LLMError(RuntimeError):
    pass


class LLMJSONError(LLMError):
    pass


_JSON_FENCE = re.compile(r"```(?:json)?\s*(.*?)\s*```", re.DOTALL)


def _unique_object(pairs):
    result={}
    for key,value in pairs:
        if key in result:raise LLMJSONError('JSON对象含重复键：'+key)
        result[key]=value
    return result


def extract_json_text(content: str) -> str:
    text = (content or "").strip()
    fence = _JSON_FENCE.search(text)
    if fence:
        text = fence.group(1).strip()
    if not text:
        return text
    starts = [index for index in (text.find("{"), text.find("[")) if index != -1]
    if not starts:
        return text
    start = min(starts)
    opener = text[start]
    closer = "}" if opener == "{" else "]"
    end = text.rfind(closer)
    return text[start : end + 1] if end > start else text[start:]


def parse_json(content: str) -> Any:
    text = extract_json_text(content)
    try:
        return json.loads(text,object_pairs_hook=_unique_object)
    except json.JSONDecodeError as exc:
        raise LLMJSONError(f"JSON 解析失败：{exc.msg}（位置 {exc.pos}）") from exc


def _escape_inch_quotes(text):
    """Escape a decimal inch mark inside a value, never a JSON delimiter."""
    inside=False;escaped=False;offsets=[];out=[]
    for pos,char in enumerate(text):
        if escaped:escaped=False
        elif inside and char=='\\':escaped=True
        elif char=='"':
            tail=text[pos+1:].lstrip()
            decimal=re.search(r'(?<![A-Za-z0-9/-])(?:\d+)?\.\d+$',text[:pos])
            if inside and decimal and tail and tail[0] not in ',}]:"':
                out.append('\\');offsets.append(pos)
            else:inside=not inside
        out.append(char)
    return ''.join(out),offsets


def parse_single_json(content: str, capture: dict | None = None, root_keys=()) -> Any:
    """Decode once; repair only explicit syntax boundaries, never missing values."""
    text=extract_json_text(content)
    duplicates=[]
    def identical_only(pairs):
        result={}
        for key,value in pairs:
            if key in result:
                if json.dumps(result[key],sort_keys=True)!=json.dumps(value,sort_keys=True):
                    raise LLMJSONError('JSON对象含不同值的重复键：'+key)
                duplicates.append(key)
            else:result[key]=value
        return result
    try:
        result=json.loads(text,strict=False,object_pairs_hook=identical_only)
        if duplicates and capture is not None:capture['syntax_repair']={'identical_duplicate_keys':duplicates}
        return result
    except json.JSONDecodeError:pass
    text,inch_offsets=_escape_inch_quotes(text)
    if inch_offsets:
        try:result=json.loads(text,strict=False,object_pairs_hook=identical_only)
        except json.JSONDecodeError:pass
        else:
            if capture is not None:capture['syntax_repair']={'inch_quote_offsets':inch_offsets,'repaired_text':text,'identical_duplicate_keys':duplicates}
            return result
    if not text.endswith('}'):raise LLMJSONError('单次生成JSON截断或格式无效')
    decoder=json.JSONDecoder(strict=False);stack=[];repairs=[];comma=None;pos=0
    while pos<len(text):
        char=text[pos]
        if char=='"':
            try:value,end=decoder.raw_decode(text,pos)
            except json.JSONDecodeError:break
            tail=text[end:].lstrip()
            if tail.startswith(':') and comma is not None and (stack==['{','['] or
                    (len(stack)>1 and stack[0]=='{' and value in root_keys)):
                # Only a syntactic member name, not a quoted string value.
                suffix=''.join('}' if opener=='{' else ']' for opener in reversed(stack[1:]))
                repairs.append((comma,0,suffix));stack=['{']
            pos=end;continue
        if char in '{[':stack.append(char)
        elif char in '}]':
            if not stack or stack[-1]!=('{' if char=='}' else '['):break
            next_key=re.match(r',\s*"([^"]+)"\s*:',text[pos+1:])
            if stack==['{'] and next_key and next_key.group(1) in root_keys:
                repairs.append((pos,1,''))
            else:stack.pop()
        if char==',':comma=pos
        elif not char.isspace():comma=None
        pos+=1
    if not repairs:raise LLMJSONError('单次生成JSON格式无效，原文已保留')
    repaired=text
    for offset,count,suffix in reversed(repairs):repaired=repaired[:offset]+suffix+repaired[offset+count:]
    try:result=json.loads(repaired,strict=False,object_pairs_hook=identical_only)
    except json.JSONDecodeError as exc:raise LLMJSONError('单次生成JSON格式无效，原文已保留') from exc
    if capture is not None:capture['syntax_repair']={'edits':repairs,'inch_quote_offsets':inch_offsets,'repaired_text':repaired,'identical_duplicate_keys':duplicates}
    return result


class LLMUsage:
    def __init__(self) -> None:
        self.prompt_tokens = 0
        self.completion_tokens = 0
        self.calls = 0
        self._lock = threading.Lock()

    def add(self, prompt: int, completion: int) -> None:
        with self._lock:
            self.prompt_tokens += prompt
            self.completion_tokens += completion
            self.calls += 1

    def as_dict(self) -> dict[str, int]:
        return {
            "calls": self.calls,
            "prompt_tokens": self.prompt_tokens,
            "completion_tokens": self.completion_tokens,
        }


USAGE = LLMUsage()
_REQUEST_USAGE: ContextVar[LLMUsage | None] = ContextVar('llm_request_usage', default=None)


@contextmanager
def track_usage():
    """Keep concurrent answers/parse jobs out of each other's per-request usage."""
    usage = LLMUsage()
    token = _REQUEST_USAGE.set(usage)
    try:
        yield usage
    finally:
        _REQUEST_USAGE.reset(token)


class LLMClient:
    def __init__(
        self,
        *,
        api_key: str | None = None,
        base_url: str | None = None,
        model: str | None = None,
        timeout: float = DEFAULT_TIMEOUT,
    ) -> None:
        self.api_key = api_key or ENV.get("DEEPSEEK_API_KEY", "") or os.environ.get("DEEPSEEK_API_KEY", "")
        if not self.api_key:
            raise LLMError("缺少 DEEPSEEK_API_KEY（请在本仓库根 .env 配置）")
        self.base_url = (
            base_url or ENV.get("DEEPSEEK_BASE_URL", "") or os.environ.get("DEEPSEEK_BASE_URL", "") or DEFAULT_BASE_URL
        )
        self.model = model or ENV.get("DEEPSEEK_MODEL", "") or os.environ.get("DEEPSEEK_MODEL", "") or DEFAULT_MODEL
        self.timeout = timeout
        self.seed = int(ENV.get("LLM_SEED", "") or DEFAULT_SEED)
        self.reasoning_effort = ENV.get("LLM_REASONING_EFFORT", "").strip() or None

    def _post(self, payload: dict[str, Any]) -> tuple[int, str]:
        request = urllib.request.Request(
            self.base_url,
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            method="POST",
        )
        request.add_header("Content-Type", "application/json")
        request.add_header("Authorization", f"Bearer {self.api_key}")
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                return response.status, response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode("utf-8", "replace")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            raise LLMError(f"LLM 请求失败：{type(exc).__name__}") from exc

    def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        max_tokens: int | None = None,
        reasoning_effort: str | None = None,
        json_mode: bool = False,
        attempts: int = 3,
    ) -> str:
        payload: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": 0.0,
            "max_tokens": max_tokens or DEFAULT_MAX_TOKENS,
            "stream": False,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        if self.seed is not None:
            payload["seed"] = self.seed
        effort = reasoning_effort if reasoning_effort is not None else self.reasoning_effort
        if effort:
            payload["reasoning_effort"] = effort

        last_error = ""
        for attempt in range(1, attempts + 1):
            status, body = self._post(payload)
            if status == 200:
                try:
                    data = json.loads(body)
                    choice = (data.get("choices") or [{}])[0]
                    content = str(((choice.get("message") or {}).get("content")) or "")
                    finish_reason = choice.get("finish_reason")
                    usage = data.get("usage") or {}
                except (json.JSONDecodeError, AttributeError, IndexError) as exc:
                    last_error = f"响应结构异常：{type(exc).__name__}"
                else:
                    USAGE.add(
                        int(usage.get("prompt_tokens") or 0),
                        int(usage.get("completion_tokens") or 0),
                    )
                    request_usage = _REQUEST_USAGE.get()
                    if request_usage is not None:
                        request_usage.add(int(usage.get('prompt_tokens') or 0), int(usage.get('completion_tokens') or 0))
                    if content.strip():
                        if finish_reason == "length":
                            raise LLMError("LLM 输出被截断（finish_reason=length）")
                        return content
                    last_error = (
                        "LLM 正文为空（思考链可能占满 max_tokens，"
                        f"completion_tokens={usage.get('completion_tokens')}）"
                    )
            else:
                last_error = f"HTTP {status}：{body[:300]}"
                if 400 <= status < 500 and status != 429:
                    raise LLMError(last_error)
            if attempt < attempts:
                time.sleep(min(2 ** (attempt - 1), 6))
        raise LLMError(last_error or "LLM 调用失败")

    def complete_json(
        self,
        prompt: str,
        *,
        system: str | None = None,
        reasoning_effort: str | None = None,
        max_tokens: int | None = None,
        single_attempt: bool = False,
        capture: dict | None = None,
        root_keys: tuple[str,...] = (),
    ) -> Any:
        messages: list[dict[str, Any]] = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": prompt})
        content = self.complete(
            messages,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            json_mode=True,
            attempts=1 if single_attempt else 3,
        )
        if capture is not None:
            capture['raw_text'] = content
        try:
            return parse_json(content)
        except LLMJSONError:
            if single_attempt:
                # Literal line breaks in a string can be decoded without a new
                # generation or altering any content. Never complete truncated JSON.
                return parse_single_json(content,capture,root_keys)
            repair = messages + [
                {"role": "assistant", "content": content[:6000]},
                {"role": "user", "content": "上面的输出不是合法 JSON。只输出 JSON 本身，不要解释、不要代码围栏。"},
            ]
            repaired = self.complete(
                repair,
                max_tokens=max_tokens,
                reasoning_effort=reasoning_effort,
                json_mode=True,
            )
            try:
                return parse_json(repaired)
            except LLMJSONError:
                print("[llm-json-retry] repair failed, retrying once from scratch", flush=True)
                return parse_json(
                    self.complete(
                        messages,
                        max_tokens=max_tokens,
                        reasoning_effort=reasoning_effort,
                        json_mode=True,
                    )
                )

    def vision(self, image_png: bytes, instruction: str) -> str:
        return self.vision_many([image_png], instruction)

    def vision_many(self, images: list[bytes], instruction: str) -> str:
        import base64

        content: list[dict[str, Any]] = [{"type": "text", "text": instruction}]
        content.extend(
            {
                "type": "image_url",
                "image_url": {"url": "data:image/png;base64," + base64.b64encode(image_png).decode("ascii")},
            }
            for image_png in images
        )
        return self.complete([{"role": "user", "content": content}])

    def complete_multimodal_json(
        self,
        prompt: str,
        image_png: bytes | None,
        *,
        reasoning_effort: str | None = None,
    ) -> Any:
        """一次调用完成“文字 + 可选页面图”的 JSON 抽取。"""
        import base64

        if image_png is None:
            content: Any = prompt
        else:
            content = [
                {"type": "text", "text": prompt},
                {
                    "type": "image_url",
                    "image_url": {
                        "url": "data:image/png;base64," + base64.b64encode(image_png).decode("ascii")
                    },
                },
            ]
        text = self.complete(
            [{"role": "user", "content": content}],
            reasoning_effort=reasoning_effort,
            json_mode=True,
        )
        try:
            return parse_json(text)
        except LLMJSONError:
            repair = [
                {"role": "user", "content": content},
                {"role": "assistant", "content": text[:6000]},
                {"role": "user", "content": "上面的输出不是合法 JSON。只输出 JSON 本身，不要解释、不要代码围栏。"},
            ]
            try:
                return parse_json(
                    self.complete(
                        repair,
                        reasoning_effort=reasoning_effort,
                        json_mode=True,
                    )
                )
            except LLMJSONError:
                print("[llm-json-retry] repair failed, retrying once from scratch", flush=True)
                return parse_json(
                    self.complete(
                        [{"role": "user", "content": content}],
                        reasoning_effort=reasoning_effort,
                        json_mode=True,
                    )
                )

    def complete_multimodal_json_multi(
        self,
        prompt: str,
        images: list[bytes],
        *,
        system: str | None = None,
        reasoning_effort: str | None = None,
        max_tokens: int | None = None,
        single_attempt: bool = False,
        capture: dict | None = None,
        root_keys: tuple[str,...] = (),
    ) -> Any:
        """文字 + 多张证据页图的单次 JSON 调用（用于 RAG 图像核验）。"""
        import base64

        content: list[dict[str, Any]] = [{"type": "text", "text": prompt}]
        for image_png in images:
            content.append(
                {
                    "type": "image_url",
                    "image_url": {
                        "url": "data:image/png;base64,"
                        + base64.b64encode(image_png).decode("ascii")
                    },
                }
            )
        messages: list[dict[str, Any]] = []
        if system:
            messages.append({"role": "system", "content": system})
        messages.append({"role": "user", "content": content})
        text = self.complete(
            messages,
            max_tokens=max_tokens,
            reasoning_effort=reasoning_effort,
            json_mode=True,
            attempts=1 if single_attempt else 3,
        )
        if capture is not None:
            capture['raw_text'] = text
        try:
            return parse_json(text)
        except LLMJSONError:
            if single_attempt:
                return parse_single_json(text,capture,root_keys)
            repair = messages + [
                {"role": "assistant", "content": text[:6000]},
                {"role": "user", "content": "上面的输出不是合法 JSON。只输出 JSON 本身，不要解释、不要代码围栏。"},
            ]
            try:
                return parse_json(
                    self.complete(
                        repair,
                        max_tokens=max_tokens,
                        reasoning_effort=reasoning_effort,
                        json_mode=True,
                    )
                )
            except LLMJSONError:
                return parse_json(
                    self.complete(
                        messages,
                        max_tokens=max_tokens,
                        reasoning_effort=reasoning_effort,
                        json_mode=True,
                    )
                )
