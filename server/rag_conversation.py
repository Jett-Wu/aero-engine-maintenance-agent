"""Bounded user context. No LLM, persistence, or assistant claims as evidence."""
from __future__ import annotations

import re
from decimal import Decimal

try:
    import rag_checks as checks
    import rag_sources as sources
except ImportError:
    from server import rag_checks as checks, rag_sources as sources

MAX_CONTEXT = None


def term_intent(query):
    """A short definition question should explain the term, not re-answer the old event."""
    q = (query or '').strip()
    if len(q) > 80 or not q:
        return False
    return bool(re.search(r'是什么意思|是什么(?:意思)?|解释|含义|术语|全称|缩写|代表什么|怎么理解|什么叫', q, re.I))


def hypothetical(query):
    return not actual_return(query) and bool(re.search(r'假设|如果|假如|倘若',query))


def actual_return(query):
    return bool(re.search(r'回到实际|恢复实际|不考虑(?:刚才的?)?假设',query))


def actual_baseline(query,context):
    if not context or actual_return(query) or re.search(r'另一台|另一个事件|新事件|换个问题',query):return None
    return context.get('actual_query') or (context.get('query') if hypothetical(query) else None)


def prepare(query: str, context: dict | None = None) -> tuple[str, str]:
    original_query=query
    if context is None:
        return query, ''
    if (not isinstance(context, dict) or any(not isinstance(context.get(k, ''), str) for k in ('query', 'answer'))
        or context.get('actual_query') is not None and not isinstance(context['actual_query'],str)):
        raise ValueError('对话上下文格式无效')
    previous = context.get('query', '').strip()
    hint = context.get('answer', '')
    history=context.get('history')
    if history is not None:
        if (not isinstance(history,list)
                or any(not isinstance(item,dict)
                       or not isinstance(item.get('query',''),str)
                       or not isinstance(item.get('answer',''),str)
                       or item.get('mode') not in (None,'ask','risk') for item in history)):
            raise ValueError('历史对话格式无效')
        blocks=[]
        for index,item in enumerate(history,1):
            mode=('风险研判' if item.get('mode')=='risk' else '知识问答' if item.get('mode')=='ask' else '')
            blocks.append(f'[第{index}轮{f"｜{mode}" if mode else ""}]\n问：{item.get("query","")}\n答：{item.get("answer","")}')
        hint='\n\n'.join(blocks) if blocks else hint
    references=context.get('references') or []
    if not isinstance(references,list) or any(
        not isinstance(r,dict) or not isinstance(r.get('id'),str) or not re.fullmatch(r'E\d+',r['id'])
        or not isinstance(r.get('label'),str) for r in references):
        raise ValueError('旧引用来源格式无效')
    locations={r['id']:r['label'] for r in references}
    if actual_return(query):previous=context.get('actual_query') or previous;hint=''
    if re.search(r'另一台|另一个事件|新事件|换个问题',query):
        return query, ''
    def old_reference(match):
        ident=match[1] or match[2]
        if ident not in locations:raise ValueError('该旧引用缺少来源位置，请写明资料或点击历史引用查看')
        return '此前引用（'+locations[ident]+'）'
    query=re.sub(r'\[(E\d+)\]|(?<![A-Za-z0-9])(E\d+)(?![A-Za-z0-9])',old_reference,query)
    # Only explicit edits change old user observations. Never infer an unlabelled
    # value's parameter from its magnitude or an assistant's previous answer.
    number = r'(?<![A-Za-z0-9.])\d+(?:\.\d+)?(?![A-Za-z0-9.])'
    edits=[]
    edit_query='' if hypothetical(query) or re.search(r'手册|阈值|限值|判据|标准',query) else query
    for edit in re.finditer(r'('+number+r')\s*([^\d。；;，,]{0,16}?)(?:改为|改成|换成|变为|变成|更正为|改正为|修正为|应改为|应为|→|->)\s*('+number+r')', edit_query):
        old, unit, new = edit[1], edit[2].strip(), edit[3]
        matches = [m for m in checks._PAIR.finditer(previous) if Decimal(m[1]) == Decimal(old) and checks.observation_pair(m,previous)]
        if unit:
            selected = checks.quantities(old+' '+unit)
            matches = [m for m in matches if checks.quantities(m[0]) == selected]
        elif len(matches)>1:
            # A duration/window is a different role from a rate measurement.
            rates = [m for m in matches if '/' in m[2]]
            matches = rates if len({m[2].casefold() for m in rates})==1 else []
        if matches and len({m[2].casefold() for m in matches})==1:
            for match in reversed(matches):
                previous=previous[:match.start(1)]+new+previous[match.end(1):]
            end=checks._PAIR.match(query,edit.start(3))
            start=edit.start()-1 if edit.start() and query[edit.start()-1]=='把' else edit.start()
            edits.append((start,end.end() if end else edit.end(), end[0] if end else new+' '+matches[0][2]))
    # Named parameter edits ("把滴油改成200") omit the old value. Resolve the old
    # observation in the previous conditions by parameter and unit; never guess
    # from magnitude. Ambiguous previous values are left untouched.
    param_edits=[]
    param_query='' if re.search(r'手册|阈值|限值|判据|标准',query) else query
    for edit in re.finditer(
            r'(?P<param>滴油(?:率)?|排放口滴油|滑耗(?:率)?|滑油消耗率|消耗率)'
            r'[^\d。；;，,]{0,12}?(?:改为|改成|换成|变为|变成|更正为|调整为|调为|→|->)\s*'
            r'(?P<value>'+number+r')\s*(?P<unit>[A-Za-z%°/·]+)?', param_query):
        param,new=edit['param'],edit['value']
        drip='滴' in param
        matches=[]
        for match in checks._PAIR.finditer(previous):
            if not checks.observation_pair(match,previous):continue
            quantity=checks.quantities(match[0])
            if len(quantity)!=1:continue
            unit=next(iter(quantity))[1]
            is_drip=('drops' in unit or '滴' in unit)
            is_rate=unit in {'qt/hr','qt/h','l/hr','l/h'}
            if (drip and is_drip) or (not drip and is_rate):
                matches.append((match,unit,re.sub(r'\s+','',match[2])))
        if not matches or len({Decimal(match[1]) for match,_,_ in matches})!=1:continue
        units={unit for _,unit,_ in matches}
        if len(units)!=1:continue
        old_unit=matches[0][2]
        for match,_,_ in reversed(matches):
            previous=previous[:match.start(1)]+new+previous[match.end(1):]
        param_edits.append((param,new,old_unit))
    models = sources.models(original_query)
    if models:
        previous = sources._MODEL.sub('', previous)
    latest=query
    for start,end,value in reversed(edits):latest=latest[:start]+'更正后输入为'+value+latest[end:]
    if param_edits:
        labels={'滴':'滴油率','滑耗':'滑耗','滑油消耗率':'滑耗','消耗率':'滑耗'}
        marker='；'.join(
            ('假设输入为' if hypothetical(original_query) else '更正后输入为')+new+' '+unit+
            '（'+next((label for key,label in labels.items() if key in param),'参数')+'）'
            for param,new,unit in param_edits)
        latest=marker+'；'+latest
    supplement=(previous and not hypothetical(original_query) and not actual_return(original_query)
                and not re.search(r'另一台|另一个事件|新事件|换个问题',original_query)
                and bool(re.search(r'补充|再补充|另外[，,]?(?:还|又)?(?:发现|看到|测得|存在)|'
                                   r'还有[，,]?(?:一个|个)?(?:条件|信息|情况)|同时(?:发现|看到|测得)',original_query)))
    if supplement:
        # New conditions extend the same event; ask for a combined re-judgment
        # instead of answering only the added sentence.
        latest='补充/新增条件（与沿用条件合并后重新研判，不重答旧问题）：'+latest
    effective = (previous+'\n本轮问题（优先）：'+latest).strip() if previous else query
    # Old E numbers belong to old evidence. The hint is for pronoun resolution.
    hint = re.sub(r'(?<![A-Za-z0-9])\[?(E\d+)\]?(?![A-Za-z0-9])',lambda m:'此前引用（'+locations.get(m[1],'来源未定位')+'）',hint)
    return effective, hint
