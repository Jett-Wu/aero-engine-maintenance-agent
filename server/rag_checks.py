"""Small deterministic checks; semantic correctness still requires source-based evaluation."""
from __future__ import annotations

import re
from decimal import Decimal, InvalidOperation

try:
    import rag_sources as sources
except ImportError:
    from server import rag_sources as sources

_NUMBER = re.compile(r'\d+(?:\.\d+)?')
_PAIR = re.compile(r'([+-]?(?:\d+(?:\.\d+)?|\.\d+))\s*[-–‑]?\s*(qt(?:s)?\s*/\s*(?:hr|h)|l\s*/\s*(?:hr|h)|ml\s*/\s*(?:hr|h)|drops\s*/\s*min|flight\s+hours?|flight\s+cycles?|fh|fc|hours?|cycles?|cy|h|°\s*c|n\s*[·.]?\s*m|in-lb|mV|bar|psi|inch|in|mm|minutes?|min|days?|飞行小时|飞行循环|分钟|天|牛米|罐|瓶)(?![A-Za-z])', re.I)
_RANGE = re.compile(r'(\d+(?:\.\d+)?)\s*[-–‑]\s*'+_PAIR.pattern,re.I)
_DOC_CODE = re.compile(r'(?<![A-Za-z0-9])(?:[A-Z]\d{2}|[A-Z]\d+-\d+)(?![A-Za-z0-9])', re.I)
_COMPARISON = re.compile(r'实测|输入|事件|假设|给定|超过|超出|低于|高于|大于|小于|未超|已超|超(?=\d)|不满足|不属于|不在|落在|落入|范围[内外]|within|outside|符合|达到|已到|未到|先到|比(?:较|对)|[<>≤≥=]',re.I)
_IDENTIFIER = re.compile(r'(?<![A-Za-z0-9])(?:[A-Za-z][A-Za-z0-9/-]*\d[A-Za-z0-9/-]*|\d+[A-Za-z][A-Za-z0-9/-]*)(?![A-Za-z0-9])')


def identifiers(text):
    text=sources._MODEL.sub('',text.translate(sources._HYPHENS))
    text=_PAIR.sub(' ',_decimal_text(text))
    text=_join_identifier_prefixes(text)
    return {m.group().rstrip('/').upper().replace('/','-') for m in _IDENTIFIER.finditer(text)
            if not quantities(m.group()) and not re.fullmatch(r'E\d+|\dQ\d{4}|\d+(?:st|nd|rd|th)',m.group(),re.I)}


def _join_identifier_prefixes(text):
    text=re.sub(r'(?<=[A-Za-z0-9])\s*([/-])\s*(?=\d)',r'\1',text)
    text=re.sub(r'(?<![A-Za-z0-9])(?:PN|P/N)\s+(?=[A-Za-z0-9]*\d)','',text,flags=re.I)
    # Repeated Airbus designations denote a list, not one slash-containing P/N.
    text=re.sub(r'(A\d{3}[A-Z0-9-]*)/(?=A\d{3}[A-Z0-9-]*)',r'\1 ',text,flags=re.I)
    return re.sub(r'(?<![A-Za-z0-9])(SB)\s+(?=\d)',r'\1',text,flags=re.I)


def _outline_aliases(text):
    """Resolve an explicit numbered step and its lettered substeps: 7 + b)."""
    parent=None;result=set()
    for line in text.splitlines():
        number=re.match(r'\s*(\d+)\s*[.)]\s*',line)
        if number:parent=number[1]
        letter=re.match(r'\s*([a-z])\s*[.)]\s*',line,re.I)
        if parent and letter:result.add(parent+letter[1].upper())
    return result


def _step_mentions(text):
    result={}
    for pattern,flags in [(r'(?:步骤|\bstep)\s*(\d+[a-z])(?![A-Za-z0-9/-])',re.I),
                          (r'(?:^|[。；;，,:：])\s*(\d+[a-z])(?=[^A-Za-z0-9/-]|$)',0)]:
        for match in re.finditer(pattern,text,flags):
            result[match.span(1)]=match[1].upper()
    return [(start,end,value) for (start,end),value in sorted(result.items())]


def _mask_step_references(text, allowed):
    for start,end,value in reversed(_step_mentions(text)):
        if value in allowed:text=text[:start]+value[:-1]+text[end:]
    return text


def _expand_model_aliases(text, known):
    for model in known:
        if model.startswith('CFM56-'):
            steps=_step_mentions(text)
            def replacement(match):
                label=re.search(r'(?:(?<![A-Za-z0-9])(?:PN|P/N|SN|S/N|SB|AMM|TSM)|件号|料号|序列号|任务号|编号)\s*(?:为|是|[:：=])?\s*$',text[:match.start()],re.I)
                return match[0] if label or any(start<=match.start()<end for start,end,_ in steps) else model
            text=re.sub(r'(?<![A-Za-z0-9/-])-?'+re.escape(model[6:])+r'(?![A-Za-z0-9/-])',
                replacement,text,flags=re.I)
    return text


def _decimal_text(text: str) -> str:
    text=(text or '').replace('℃','°C')
    units=r'(?:mm|mV|bar|psi|in|qt|l|ml|fh|fc|°|飞行|分钟|天)'
    text=re.sub(r'(?<!\d)(0),(\d+)(?=\s*'+units+r')',r'\1.\2',text or '',flags=re.I)
    text=re.sub(r'(\d+),(\d{1,2})(?=\s*'+units+r')',r'\1.\2',text,flags=re.I)
    text=re.sub(r'(?<=\d)\s*(?:″|\u2019\u2019|\x27\x27)', ' in', text)
    text=re.sub(r'(?<![A-Za-z0-9])((?:\d+)?\.\d+)\s*[“”"]',r'\1 in',text)
    text=_RANGE.sub(lambda m:f'{m[1]} {m[3]} {m[2]} {m[3]}',text)
    return re.sub(r'(?<![A-Za-z0-9.])\.(\d)',r'0.\1',text)

_CONNECTORS = {'但是','然而','但','而是','并且','而且','且','同时','仍','仍然','却','反而','所以','因此'}
_CLAUSE_BREAK = re.compile(r'([。；;，!?！？]|(?<!\d),(?!\d)|但是|然而|(?<!不)但|而是|并且|而且|且|同时|仍然|仍|却|反而|所以|因此)')
# These deny knowledge, applicability, or an assertion. Prohibitions such as
# "不得超过" and "不能放行" still assert an engineering limit/action.
_DENIAL = re.compile(r'不可能|不存在|未(?:提供|给出|说明|要求|确认|能|发现|见|报告|触发)|尚未|'
    r'缺少|缺失|不足|无法|没有|不是|不(?:适用|满足|符合|代表|等于|构成|支持|保证)|'
    r'不能(?:因|以|将|把|替代)|不能[^。；;，,]{0,18}?(?:确认|证明|保证|套用|外推|合并|给出|认定|推断|据此|仅凭)')


def assertion_clauses(text: str):
    """Yield full clause and its affirmative scope; a denial covers only its tail.

    Carry an omitted subject across a contrast ("不是…而是…"). This is a finite
    attribution check, not a semantic entailment parser.
    """
    previous_models=();contrast=False;hypothetical=False
    for part in _CLAUSE_BREAK.split(text):
        if _CLAUSE_BREAK.fullmatch(part):
            contrast=part in _CONNECTORS
            if part in {'。','；',';','!','?','！','？','但是','然而','但','而是','却','反而'}:hypothetical=False
            continue
        if not part.strip():continue
        explicit=sources.models(part)
        inherited=previous_models if contrast and not explicit else ()
        denial=_DENIAL.search(part)
        affirmative=part[:denial.start()] if denial else part
        if denial and not re.search(r'未(?:给出|提供|说明|要求)|不能.{0,12}证明|无法.{0,12}证明|(?:资料|原文|证据).{0,8}(?:不能|无法)确认',part[:denial.end()]):
            consequent=re.search(r'(?:之前|前|时|情况下)\s*(?=(?:仍然|仍|也|就|则)?(?:不能|不可|不得|不允许|可以|允许|可|无需|不需要|必须|应|需|建议|立即|尽快))',part[denial.end():])
            if consequent:
                # The missing/unknown condition does not negate its consequent.
                affirmative=part[:denial.start()]+part[denial.end()+consequent.end():]
        if inherited and affirmative.strip():affirmative=' '.join(inherited)+' '+affirmative
        negated_modal=bool(re.search(r'不可能|不存在.{0,12}可能|排除|否定|不成立',part))
        modal=bool(re.search(r'(?<!不)可能|疑似|假设|待验证',affirmative)) and not negated_modal
        if negated_modal:hypothetical=False
        if re.search(r'本次|本事件|本机|已确认|已发生|确定',affirmative):hypothetical=False
        if modal:hypothetical=True
        yield part,affirmative,hypothetical
        previous_models=explicit or inherited
        contrast=False


def _release_claim(text: str) -> bool:
    return any(re.search(
        r'(?<![不未])(?:可以|允许|可|即可|能够)[^。；;，,]*(?:放行|继续飞行|继续运行|继续使用)'
        r'|无需(?:进行)?排故|不需要排故'
        r'|(?:符合|满足|达到)[^。；;，,]{0,20}(?:续用|续期|放行|继续使用)'
        r'|(?:给予|批准|同意)[^。；;，,]{0,8}(?:放行|续期)',affirmative)
        for _,affirmative,_ in assertion_clauses(text))


def targets(query: str) -> tuple[str, ...]:
    mentioned = sources.models(query)
    if len(mentioned) < 2:
        return mentioned
    # Explicit destination takes precedence over textual order.
    for match in re.finditer(r'(?:用于|用到|套用到|应用到|适用于|针对|目标(?:发动机|机型)?[为是：:]?|applied\s+to|used\s+(?:on|for))\s*', query, re.I):
        tail = query[match.end():]
        found = sources._MODEL.match(tail.translate(sources._HYPHENS))
        if found:
            return sources.models(found.group())
    subject=sources._MODEL.match(query.strip().translate(sources._HYPHENS))
    if subject:
        tail=query.strip()[subject.end():]
        next_model=sources._MODEL.search(tail.translate(sources._HYPHENS))
        subject_clause=tail[:next_model.start()] if next_model else tail
        if re.search(r'(?:能否|可否|是否能|是否可以|可以)\s*(?:直接)?(?:套用|采用|沿用|使用)',subject_clause):
            return sources.models(subject.group())
    # Without an explicit application destination, retain all mentioned objects.
    return mentioned


def numbers(text: str, *, strip_document_labels: bool = True) -> set[str]:
    # Month names and their Chinese numeric rendering denote the same date.
    for n,month in enumerate(('Jan(?:uary)?','Feb(?:ruary)?','Mar(?:ch)?','Apr(?:il)?','May','Jun(?:e)?','Jul(?:y)?','Aug(?:ust)?','Sep(?:t(?:ember)?)?','Oct(?:ober)?','Nov(?:ember)?','Dec(?:ember)?'),1):
        text=re.sub(r'\b'+month+r'\b',str(n)+'月',text)
    text = sources._MODEL.sub('', (text or '').translate(sources._HYPHENS))
    # Answer list ordinals are formatting, not newly asserted manual values.
    text = re.sub(r'(?im)^\s*(?:第\s*\d+\s*步|(?:步骤|step)\s*\d+)\s*[:：]', '', text)
    text = re.sub(r'(?m)^\s*\d+[.)、]\s+', '', text)
    text = re.sub(r'(?m)^\s*第\s*\d+\s*(?=种|类|项|条)', '第', text)
    text = re.sub(r'(?<![A-Za-z0-9])E\d+(?![A-Za-z0-9])', '', text)
    # Document labels are identifiers, not measured engineering values.
    if strip_document_labels:
        text = re.sub(r'(?<![A-Za-z0-9])[A-Z]\d{2}(?![A-Za-z0-9])', '', text)
    text = _decimal_text(text)
    text = _join_identifier_prefixes(text)
    # Material/part/aircraft identifiers carry identity, not scalar magnitude.
    id_values=identifiers(text)
    text=_IDENTIFIER.sub(lambda m:'' if m.group().rstrip('/').upper().replace('/','-') in id_values else m.group(),text)
    result = set()
    for value in _NUMBER.findall(text):
        try:
            result.add(format(Decimal(value).normalize(), 'f'))
        except InvalidOperation:
            pass
    return result


def quantities(text: str) -> set[tuple[str, str]]:
    result = set()
    for value, unit in _PAIR.findall(_decimal_text(text).replace('℃','°C')):
        unit = re.sub(r'\s+', '', unit.lower())
        unit = {'飞行小时':'fh','飞行循环':'fc','分钟':'min','天':'day','牛米':'nm'}.get(unit,unit)
        for old, new in [('flighthours','fh'),('flighthour','fh'),('flightcycles','fc'),('flightcycle','fc'),('hours','h'),('hour','h'),('cycles','cy'),('cycle','cy'),('qts/','qt/'),('/hr','/h'),('minutes','min'),('minute','min'),('days','day'),('n·m','nm'),('n.m','nm')]:
            unit = unit.replace(old,new)
        result.add((format(Decimal(value).normalize(), 'f'), unit))
    return result


def _document_labels(items: list[dict]) -> set[str]:
    return {match.group().upper() for e in items
            if (match := _DOC_CODE.match(str(e.get('document_name') or '')))}


def _without_labels(text: str, labels: set[str]) -> str:
    # Only identifiers of the actual cited sources are exempt from numeric checks.
    for label in labels:
        text = re.sub(r'(?<![A-Za-z0-9])'+re.escape(label)+r'(?![A-Za-z0-9])', '', text, flags=re.I)
    return text


def check_claim(text: str, ids: list[str], evidence: dict[str, dict], query: str, memo: dict | None = None) -> str | None:
    """Return a concrete rejection reason; None means these finite checks passed."""
    if not text:return 'empty_text'
    if not ids:return 'missing_citation'
    if any(ident not in evidence for ident in ids):return 'invalid_citation'
    inline=set(re.findall(r'(?<![A-Za-z0-9])E\d+(?![A-Za-z0-9])',text))
    if inline-set(evidence):return 'invalid_inline_citation'
    if _release_claim(text):return 'unsupported_release'
    cited = [evidence[i] for i in ids]
    labels = _document_labels(cited)
    other_labels = _document_labels(list(evidence.values())) - labels
    known='(?:'+'|'.join(re.escape(label) for label in labels | other_labels)+')'
    attribution=r'(?:^|[。；;，,]|根据|依据|参照|按照|按)\s*(?:'+known+r'\s*[/、和与及]\s*)*'
    for label in other_labels:
        if re.search(attribution+re.escape(label)+r'(?![A-Za-z0-9])',text,re.I):
            return 'document_citation_mismatch'
    # A known source identifier may be a comparison object, not an attribution.
    text = _without_labels(text.translate(sources._HYPHENS), labels | other_labels | set(evidence))
    context = '\n'.join(str(evidence[i].get('fact') or '')
        for i in ids if evidence[i].get('source_verified') is not False)
    context = _without_labels(context, labels)
    context = _expand_model_aliases(context,set(sources.models(context)))
    stats=memo.get(context) if memo is not None else None
    if stats is None:
        strict=set().union(*(numbers(v) for v in re.findall(r'(?:exceeds|greater than|less than|[<>])\s*(\d+(?:\.\d+)?)',context,re.I)))
        stats=(identifiers(context),set(sources.models(context)),numbers(context,strip_document_labels=False),quantities(context),strict)
        if memo is not None:memo[context]=stats
    source_identifiers,source_models,source_numbers,source_pairs,strict=stats
    text=_expand_model_aliases(text,source_models|set(sources.models(text)))
    outline_identifiers=_outline_aliases(context)
    if re.search(r'件号|料号|P/?N|O.?ring|封圈|直径|改回|回到|恢复|方案',text,re.I):
        for suffix in re.findall(r'(?<![A-Za-z0-9])-(\d{2,})(?![A-Za-z0-9])',text):
            owners=[value for value in source_identifiers if value.count('-')>=2 and value.endswith('-'+suffix)]
            if len(owners)==1:
                text=re.sub(r'(?<![A-Za-z0-9])-'+re.escape(suffix)+r'(?![A-Za-z0-9])',owners[0],text)
    input_numbers=numbers(_without_labels(query,labels),strip_document_labels=False)
    input_text=_decimal_text(query)
    input_pairs=set().union(*(quantities(m[0]) for m in _PAIR.finditer(input_text) if observation_pair(m,input_text)))
    input_units={unit for _,unit in quantities(input_text)}
    # Polarity and observed values are local to a clause; a disclaimer in another
    # clause cannot license an unsupported affirmative assertion.
    query_targets=targets(query)
    for clause,affirmative,_ in assertion_clauses(_decimal_text(text)):
        step_ids={value for _,_,value in _step_mentions(affirmative)}
        if step_ids-outline_identifiers:return 'step_reference_not_in_cited_source'
        claim_identifiers=identifiers(_mask_step_references(affirmative,outline_identifiers))
        if re.search(r'(?:不能|不可|不得|不允许|不可以)\s*(?:直接)?放行',affirmative) and not re.search(r'\bno\s*go\b|NOGO|stop engine operation|不得放行|禁止放行',context,re.I):
            return 'no_go_not_in_cited_source'
        if re.search(r'(?:必须|应|需|建议|立即|尽快).{0,12}(?:停机|停车|关车|停止运行)',affirmative) and not re.search(r'shut[\s-]*down|stop engine|停机|停车|关车|停止运行',context,re.I):
            return 'shutdown_instruction_not_in_cited_source'
        if len(query_targets)>1 and not sources.models(affirmative) and (
                quantities(affirmative) or re.search(r'\d{2}-\d{2}-\d{2}-\d{3}-\d{3}',affirmative)):
            return 'comparison_model_unspecified'
        if any(not any(m==s or (m in {'CFM56','LEAP'} and s.startswith(m+'-')
                and not quantities(affirmative) and not identifiers(affirmative) and not _TASK.search(affirmative)) for s in source_models)
               for m in sources.models(affirmative)):
            return 'model_not_in_cited_source'
        if any(m in {'CFM56','LEAP'} and any(s.startswith(m+'-') for s in source_models)
               for m in sources.models(affirmative)) and (quantities(affirmative) or identifiers(affirmative) or _TASK.search(affirmative)):
            return 'family_does_not_authorize_subtype_parameter'
        if claim_identifiers-source_identifiers:
            return 'identifier_not_in_cited_source:'+','.join(sorted(claim_identifiers-source_identifiers))
        extra=numbers(clause,strip_document_labels=False)-source_numbers
        if extra-input_numbers:return 'number_not_in_source_or_input:'+','.join(sorted(extra-input_numbers))
        permitted=set();permitted_positions=set();denied_input=False
        denial=_DENIAL.search(clause)
        if denial and re.search(r'未给出|未提供|无法确认|不能确认|不足以证明|不能(?:因|以|将|把|替代)|不能.{0,18}(?:合并|套用)',clause[denial.start():]) and not re.search(r'(?:应|必须|需|建议|按).{0,10}\d',clause[denial.start():]):
            permitted.update(numbers(clause[denial.start():],strip_document_labels=False) & input_numbers)
            denied_input=True
        clause_without_models=sources._MODEL.sub('',clause)
        # A measured quantity is still input data when its number also occurs
        # elsewhere in the source with a different unit.
        for value in numbers(clause,strip_document_labels=False) & input_numbers:
            # User data is permitted as an observation or a comparison subject,
            # never merely because a question mentioned an alleged manual value.
            for match in re.finditer(r'\d+(?:\.\d+)?',clause_without_models):
                if not numbers(match.group()) & {value}:continue
                prefix=clause_without_models[:match.start()]
                role=re.search(r'(?:实测|输入|本次|本机|本事件|事件|样本|给定|假设|当前|用户|本例|单次|一次|读数|记录|已过|累计|滚动平均|更正后|距|距离|差值|温差|偏差|即使|上升|增加|升高|下降|减少|变化|趋势)[^。；;]{0,32}$',prefix)
                observed=bool(role and observation_pair(match,clause_without_models) and not re.search(r'手册|规定|阈值|限值|标准|时限|期限|不得|执行|(?:应|需|按)\s*$',role.group()))
                # Each clause needs its own observation/comparison role. A
                # preceding measurement cannot license a later rule assignment.
                implicit_negative=re.search(r'不(?:满足|符合|属于|小于|大于)|不能(?:归为|视为)|超出该(?:判据|限值|口径)',clause)
                compared=bool(observation_pair(match,clause_without_models) and _COMPARISON.search(clause) and (numbers(clause,strip_document_labels=False)&source_numbers or implicit_negative)
                    and not re.search(r'手册|规定|阈值|限值|标准|不得|扭矩|(?:按|必须|应|需|建议|为|是)\s*$',prefix))
                if observed or compared:
                    permitted.add(value);permitted_positions.add(match.span())
        if extra-permitted:return 'input_value_not_observation:'+','.join(sorted(extra-permitted))
        local_denial=_DENIAL.search(clause_without_models) if denied_input else None
        asserted_pairs=set()
        for match in _PAIR.finditer(clause_without_models):
            scalar=_NUMBER.search(match[1])
            position=(match.start(1)+scalar.start(),match.start(1)+scalar.end()) if scalar else None
            pair=quantities(match[0])
            allowed=(position in permitted_positions or local_denial is not None and match.start()>=local_denial.start())
            # A trend input may be stated without a unit in one turn
            # while the same quantity's unit is already given elsewhere in the
            # current conditions. Never attach a unit the query does not use.
            inferred_input=all(value in input_numbers and unit in input_units for value,unit in pair)
            observed_pair=allowed and (pair<=input_pairs or inferred_input)
            if not observed_pair:asserted_pairs.update(pair)
            if not pair<=source_pairs and not observed_pair:
                return 'quantity_or_unit_not_supported:'+str(sorted(pair-source_pairs))
        if affirmative.strip():
            for left,op,right in re.findall(r'(\d+(?:\.\d+)?)\s*(>=|<=|>|<|=|≥|≤)\s*(\d+(?:\.\d+)?)',affirmative):
                a,b=Decimal(left),Decimal(right)
                if not {'>':a>b,'<':a<b,'=':a==b,'>=':a>=b,'≥':a>=b,'<=':a<=b,'≤':a<=b}[op]:
                    return 'comparison_math_false'
            asserted_models=sources.models(affirmative)
            # An unambiguous query subject also owns an otherwise unlabelled rule.
            if not asserted_models and len(query_targets)==1 and (quantities(affirmative) or _TASK.search(affirmative)):
                asserted_models=query_targets
            for model in asserted_models:
                local='\n'.join(sources.scoped_text(str(e.get('fact') or ''),model) for e in cited
                                if e.get('source_verified') is not False)
                asserted=quantities(affirmative)&asserted_pairs
                if asserted-quantities(local):return 'quantity_not_in_model_scope:'+model
                if step_ids-_outline_aliases(local):return 'step_not_in_model_scope:'+model
                if claim_identifiers-identifiers(local):return 'identifier_not_in_model_scope:'+model
                local_tasks=re.sub(r'(?<=[A-Z0-9])\s*-\s*(?=[A-Z0-9])','-',local,flags=re.I)
                for task in re.findall(r'\d{2}-\d{2}-\d{2}-\d{3}-\d{3}(?:-[A-Z])?',affirmative,re.I):
                    if task.lower() not in local_tasks.lower():return 'task_not_in_model_scope:'+model
        for task in re.findall(r'(?<![\w-])\d{2}-\d{2}-\d{2}-\d{3}-\d{3}(?:-[A-Z])?(?![\w-])',clause,re.I):
            task_context=re.sub(r'(?<=[A-Z0-9])\s*-\s*(?=[A-Z0-9])','-',context,flags=re.I)
            if task.lower() not in task_context.lower():return 'task_not_in_cited_source:'+task
        equality=re.findall(r'(?:等于|恰好|equals|(?<![<>])=)\s*(\d+(?:\.\d+)?)',affirmative,re.I)
        if any(w in affirmative for w in ('必须排故','满足','符合','触发')) and any(numbers(v)&strict for v in equality):
            return 'equality_is_not_strict_exceedance'
    return None


def supported(text: str, ids: list[str], evidence: dict[str, dict], query: str) -> bool:
    return check_claim(text, ids, evidence, query) is None


_TASK = re.compile(r'(?<![A-Za-z0-9-])\d{2}-\d{2}-\d{2}-\d{3}-\d{3}(?:-[A-Z])?(?![A-Za-z0-9-])',re.I)


def _task_provenance(text, ids, evidence, query):
    """Recover only an explicit source identifier from a rejected mixed claim.

    Do not salvage its interval/action/permission. Model scope and the exact
    task identifier must independently pass the same cited-source checks.
    """
    result=[]
    for task in dict.fromkeys(_TASK.findall(text)):
        for ident in ids:
            source=evidence.get(ident) or {}
            original=re.sub(r'(?<=[A-Z0-9])\s*-\s*(?=[A-Z0-9])','-',str(source.get('fact') or ''),flags=re.I)
            match=re.search(r'\b(AMM|TSM)\b(?:(?!\b(?:AMM|TSM)\b)[^\n。；;]){0,35}?'+re.escape(task),original,re.I)
            if not match or source.get('source_verified') is False:continue
            model=sources.models(text) or (targets(query) if len(targets(query))==1 else ())
            if len(model)>1:continue
            anchor=(' '.join(model)+' ' if model else '')+'原文任务标识：'+match[1].upper()+' '+task
            if check_claim(anchor,[ident],evidence,query) is None:
                result.append({'text':anchor,'evidence':[ident]});break
    return result


def _comparison_provenance(text, ids, evidence, query):
    """Recover only an explicit, true input/source arithmetic comparison.

    Never repair identifiers or recover a criterion/action/cause judgment.
    A rejected mixed sentence may still contain an independently checked datum.
    """
    source='\n'.join(evidence[i].get('fact','') for i in ids if i in evidence and evidence[i].get('source_verified') is not False)
    input_pairs=quantities(query);source_pairs=quantities(source);result=[]
    for clause,_,_ in assertion_clauses(text):
        if re.search(r'触发|满足|符合|需|应|必须|建议|允许|放行|继续|执行|处置|停机|拆|更换|确认|导致|造成|原因|故障',clause):continue
        pairs=list(_PAIR.finditer(_decimal_text(clause)))
        if len(pairs)!=2:continue
        left,right=pairs;op=_decimal_text(clause)[left.end():right.start()].strip()
        if op not in {'低于','小于','高于','大于','超过','超出','未超','未超过','不超过','等于','<','>','<=','>=','≤','≥','='}:continue
        a=next(iter(quantities(left[0])));b=next(iter(quantities(right[0])))
        if a not in input_pairs or b not in source_pairs or a[1]!=b[1]:continue
        x,y=Decimal(a[0]),Decimal(b[0])
        valid=(x<y if op in {'低于','小于','<'} else x>y if op in {'高于','大于','超过','超出','>'}
               else x<=y if op in {'未超','未超过','不超过','<=','≤'} else x>=y if op in {'>=','≥'} else x==y)
        if not valid:continue
        # Validate the complete original clause before projecting its two-value
        # span, so removing an unsupported model cannot make it look supported.
        if check_claim(clause,ids,evidence,query) is not None:continue
        scope='、'.join(sources.models(clause))
        candidate='数值比较'+('（'+scope+'）' if scope else '')+'：'+_decimal_text(clause)[left.start():right.end()]
        if check_claim(candidate,ids,evidence,query) is None:result.append({'text':candidate,'evidence':ids})
    return result

def boundary(mode: str, headline: str, detail: str) -> dict:
    return {'status':'insufficient','headline': headline, 'summary': detail, 'risk_level': '待确认' if mode == 'risk' else None,
            'confidence': '低', 'sections': [], 'limitations': [detail]}


def _render_terms(text, source_text=''):
    """Correct explicit bilingual expansions; leave unexpanded terms untouched."""
    text=re.sub(r'持续适航(?=\s*[（(][^）)]{0,60}(?:CIS|Continued\s+In\s+Service))','继续使用',text,flags=re.I)
    text=re.sub(r'(\bCIS\s*[（(])持续适航([）)])',r'\1继续使用\2',text,flags=re.I)
    text=re.sub(r'通气桅杆(?=\s*[（(]drain\s+mast[）)])','排放桅杆',text,flags=re.I)
    for letter in ('A','B','C'):
        if re.search(r'\b'+letter+r'[ -]?sump\b',source_text,re.I):text=text.replace(letter+'涵道',letter+'腔')
    if re.search(r'ODMS|chips?\s+count',source_text,re.I):text=text.replace('芯片计数','碎屑计数')
    return text


def observation_pair(match, text):
    """A quantity inside a manual-value question is not an observation."""
    prefix=re.split(r'[。；;，,\n]',text[:match.start()])[-1]
    return not re.search(r'手册|规定|阈值|限值|标准|判据|最大可用|最大可服务|最大可服役|此前引用|\bAMM\b|\bTSM\b',prefix,re.I)


def _trigger_operators(pair, text):
    """Recognize explicit local direction and maximum/minimum boundaries."""
    result=set();normalized=_decimal_text(text)
    for match in _PAIR.finditer(normalized):
        if pair not in quantities(match[0]):continue
        prefix=re.split(r'[\n。；;]',normalized[:match.start()])[-1][-140:]
        suffix=re.sub(r'\([^)]*\)','',normalized[match.end():match.end()+75]).strip()
        patterns=[('>=',r'at\s+least|not\s+less\s+than|>=|≥|不少于|不低于'),
                  ('<=',r'at\s+most|not\s+more\s+than|<=|≤|不超过|不高于'),
                  ('>',r'exceed(?:s|ing)?|greater\s+than|above|超过|高于|大于|(?<![<>=])>'),
                  ('<',r'less\s+than|below|低于|小于|(?<![<>=])<'),('=',r'equals?|equal\s+to|等于|(?<![<>])=')]
        direction=next((op for op,pattern in patterns if re.search(r'(?:'+pattern+r')\s*$',prefix,re.I)),None)
        if direction:result.add(direction)
        elif re.match(r'or\s+more|及以上|或以上',suffix,re.I):result.add('>=')
        elif re.match(r'or\s+less|及以下|或以下',suffix,re.I):result.add('<=')
        elif re.search(r'(?:maximum|upper\s+limit|max(?:imum)?\s+limit|limit(?:ed)?\s+(?:at|to|is)|'
                       r'最大(?:可用|服务|限制)?|上限)',prefix,re.I) and not re.search(r'minimum|lower|最小|下限',prefix,re.I):
            result.add('>')
        elif re.search(r'(?:minimum|lower\s+limit|min(?:imum)?\s+limit|最小(?:可用|限制)?|下限)',prefix,re.I) and not re.search(r'maximum|upper|最大|上限',prefix,re.I):
            result.add('<')
        elif re.search(r'限制(?:值)?(?:\s*[，,]?\s*(?:为|是|在|[:：]))',prefix,re.I):result.add('>')
    return result


def _operator_matches(model_op, source_ops):
    """A source limit at a value may be described as > or >= (same for < / <=)."""
    pairs=({'>','>='},{'<','<='})
    return any(source_op==model_op or {source_op,model_op} in pairs for source_op in source_ops)


def _numeric_attention(text: str) -> int:
    """Attention implied by a verified numeric exceedance (2=boundary/no-go, 1=troubleshooting)."""
    if re.search(r'最大可用|最大可使用|最大可服务|最大可服役|最大服务|继续使用.{0,8}(?:限|边界)|'
                 r'CIS|Continued\s+In\s+Service|续期|续用|NOGO|放行',text,re.I):
        return 2
    return 1


def _input_observed_pairs(query: str) -> set[tuple[str,str]]:
    """Observed input quantities, including a value whose unit is given elsewhere.

    Use the nearby parameter name to match a unit already present in the query.
    """
    text=_decimal_text(query)
    observed=set().union(*(quantities(m[0]) for m in _PAIR.finditer(text) if observation_pair(m,text)))
    units={unit for _,unit in quantities(text)}
    known={value for value,_ in observed}
    for match in re.finditer(r'(?<![A-Za-z0-9.])(\d+(?:\.\d+)?)(?![A-Za-z0-9.])',text):
        value=format(Decimal(match.group(1)).normalize(),'f')
        if value in known:continue
        prefix=text[max(0,match.start()-18):match.start()]
        candidates=set()
        if re.search(r'滑耗|消耗率|滑油消耗',prefix):candidates={'qt/h','l/h'}
        elif re.search(r'滴油|滴漏|泄漏率|drops',prefix,re.I):candidates={'drops/min'}
        for unit in candidates&units:
            observed.add((value,unit));known.add(value)
    return observed


def _assessment_comparison(item, evidence, query):
    """Check the model's numeric trigger against input and cited quantities."""
    comparison=item.get('comparison')
    if isinstance(comparison,dict) and not any(comparison.values()):comparison=None
    if isinstance(comparison,dict) and comparison.get('observed') is None and item['state']=='未能判定':return None
    if comparison is None:
        return None if len(quantities(item['text']))<2 or item['state'] not in {'已触发','未触发'} else 'missing_numeric_comparison'
    if not isinstance(comparison,dict) or any(not isinstance(comparison.get(k),str) for k in ('observed','trigger','threshold')):
        return 'invalid_numeric_comparison'
    left,op,right=(comparison[k] for k in ('observed','trigger','threshold'))
    a,b=quantities(left),quantities(right)
    # A measurement may carry an observation window. Compare only
    # the unique shared unit; never guess between two values of that same unit.
    common={u for _,u in a}&{u for _,u in b}
    a={p for p in a if p[1] in common};b={p for p in b if p[1] in common}
    source='\n'.join(str(evidence[i].get('fact','')) for i in item['evidence'] if i in evidence and evidence[i].get('source_verified') is not False)
    observed=_input_observed_pairs(query)
    if len(a)!=1 or len(b)!=1 or not a<=observed or not b<=quantities(source) or not (a|b)<=quantities(item['text']):
        return 'comparison_roles_not_supported'
    x,unit=next(iter(a));y,other=next(iter(b))
    if unit!=other or op not in {'>','>=','<','<=','='}:return 'comparison_unit_or_operator_invalid'
    source_operators=_trigger_operators(next(iter(b)),source)
    if not _operator_matches(op,source_operators):return 'trigger_direction_not_supported_by_source'
    x,y=Decimal(x),Decimal(y)
    result={'>':x>y,'>=':x>=y,'<':x<y,'<=':x<=y,'=':x==y}[op]
    item['_comparison_verified']=True
    item['_numeric_trigger']=result
    if item['state'] in {'已触发','未触发'}:
        # Numeric state is computed once, rather than voted between two model
        # fields. A contradictory explanation remains a review item.
        text=item['text']
        if (result and re.search(r'未触发|未超过|不满足',text)
            or not result and re.search(r'(?<!未)(?<!不)(?:超过|高于)|已触发|超出.{0,12}边界',text)):
            return 'criterion_text_conflicts_with_comparison'
        item['state']='已触发' if result else '未触发'
    return None


def _term_supported(item, evidence):
    term,quote=item.get('term'),item.get('quote')
    if not isinstance(term,str) or not term.strip() or not isinstance(quote,str) or not quote.strip():return False
    fold=lambda text:re.sub(r'\s+',' ',text).strip().casefold()
    original='\n'.join(str(evidence[i].get('fact','')) for i in item.get('evidence',[]) if i in evidence and evidence[i].get('source_verified') is not False)
    if fold(term) not in fold(original) or fold(quote) not in fold(original):return False
    # A proposed English expansion must appear in the cited original, rather
    # than passing merely because it contains no numbers or identifiers.
    return all(fold(phrase) in fold(original) for phrase in re.findall(r'[A-Za-z]+(?:[ -]+[A-Za-z]+)+',item['text']))


def _as_item_list(value):
    """Accept the documented object as well as a one-item or plain list."""
    if isinstance(value,list):return value
    if isinstance(value,dict):return [value]
    return []


def _multi_source_expected(items: list[dict], mode: str, query: str) -> bool:
    """Same multi-source situations the prompt asks source_notes for."""
    counts: dict[str,int] = {}
    for item in items:
        code=item.get('document_code')
        counts[code]=counts.get(code,0)+1
    contributing={code for code,count in counts.items() if count>=2}
    kinds={item.get('kind') for item in items}
    mixed=('history' in kinds and any(kind!='history' for kind in kinds))
    relation=bool(re.search(r'能不能排除|能否排除|是否排除|有无冲突|是否一致|等同|区别|差异|关系|分别|对照|比较|综合|结合|复盘',query or ''))
    return mixed or bool(len(contributing)>=2 and (mode=='risk' or relation))


def _mechanical_source_notes(sections: list[dict], evidence: dict[str,dict], limit: int = 3) -> list[dict]:
    """Fallback contribution list from already verified claims, one per cited source."""
    by_doc: dict[str,dict] = {}
    for section in sections:
        title=str(section.get('title') or '依据')
        if title=='原图标注':continue
        for item in section.get('items') or []:
            ids=list(dict.fromkeys(str(i) for i in item.get('evidence') or [] if i in evidence))
            docs=list(dict.fromkeys(evidence[i].get('document_code') for i in ids))
            if len(docs)!=1:continue
            code=docs[0]
            entry=by_doc.setdefault(code,{'document':str(evidence[ids[0]].get('document_name') or ''),
                                          'claims':[],'evidence':[]})
            text=re.sub(r'^(?:未能判定|已触发|未触发|不适用)\s*[·:：]\s*','',str(item.get('text') or '')).strip()
            if text and all(text!=claim for _,claim in entry['claims']):entry['claims'].append((title,text))
            entry['evidence']=list(dict.fromkeys(entry['evidence']+ids))
    notes=[]
    for code,entry in by_doc.items():
        if not entry['claims']:continue
        contribution='；'.join(f'{title}：{text[:70]}' for title,text in entry['claims'][:2])
        notes.append({'document':entry['document'],'document_code':code,
                      'contribution':contribution,'evidence':entry['evidence'][:4]})
        if len(notes)>=limit:break
    return notes


def normalize(raw: dict, items: list[dict], mode: str, query: str, audit: dict | None = None) -> dict:
    if not isinstance(raw, dict):
        raise ValueError('模型返回不是JSON对象')
    evidence = {e['id']:e for e in items}
    sections=[]; rejected=0; accepted=0; checks=[];first_content=None;source_memo={}
    def render(text,ids):return _render_terms(text,'\n'.join(evidence[i].get('fact','') for i in ids if i in evidence))
    supplied_dimensions=raw.get('risk_dimensions')
    raw_dimensions={k:v for k,v in supplied_dimensions.items() if isinstance(v,dict)} if isinstance(supplied_dimensions,dict) else {}
    cause_dimension=raw_dimensions.get('cause') or {}
    cause_ids=cause_dimension.get('evidence') or []
    cause_valid=bool(isinstance(cause_ids,list) and cause_ids and isinstance(cause_dimension.get('text'),str)
                     and check_claim(cause_dimension['text'],cause_ids,evidence,query,source_memo) is None)
    cause_sources=[evidence[i] for i in cause_ids if isinstance(i,str) and i in evidence]
    open_investigations=[e for e in items if e.get('document_code') and any(
        e.get('document_code')==c.get('document_code') and e.get('page',0)>0 and abs(e['page']-c.get('page',0))<=1 for c in cause_sources)
        and re.search(r'root\s*cause\s*investigation.{0,35}(?:in\s*process|in\s*progress|on[ -]?going)|根因调查.{0,8}(?:进行中|未完成)',e.get('fact',''),re.I)]
    cause_unconfirmed=mode=='risk' and (not cause_valid or cause_dimension.get('state')!='已确认' or bool(re.search(
        r'未确认|不能确认|尚未|仍在调查',str(cause_dimension.get('text') or ''))) or bool(open_investigations))
    context_gaps='；'.join(str(x) for x in raw.get('limitations') or [])+'；'+str((raw_dimensions.get('information') or {}).get('text') or '')
    applicability_missing=mode=='risk' and bool(re.search(r'(?:缺|未|未知|不明).{0,18}(?:构型|适用|SB)|(?:构型|适用|SB).{0,18}(?:缺|未|未知|不明)',context_gaps,re.I))
    def verify(text, ids, location):
        reason=check_claim(text,ids,evidence,query,source_memo)
        labels=_document_labels([evidence[i] for i in ids if i in evidence])
        quote_prefixes=[r'该?资料',r'原文',r'历史',r'报告',r'该案例',r'机队',r'控制计划',
                        *[re.escape(label)+r'(?![A-Za-z0-9])' for label in labels]]
        attribution=re.match(r'\s*(?:'+'|'.join(quote_prefixes)+')',text,re.I)
        for _,clause,hypothetical in assertion_clauses(text):
            causal=re.search(r'已知失效链|根因(?:是|为|已)|原因(?:是|为)|已确认.{0,12}(?:原因|根因)',clause)
            if causal and cause_unconfirmed and not hypothetical:
                prefix=clause[:causal.start()]
                source_quote=bool(re.search(r'资料|原文|历史|报告|该案例',prefix) or any(label in prefix.upper() for label in _document_labels([evidence[i] for i in ids if i in evidence])))
                if not source_quote or re.search(r'本次|本事件',prefix):reason=reason or 'cause_not_confirmed_for_subject'
            if cause_unconfirmed and not hypothetical and not re.match(r'\s*(?:该?资料|原文|历史|报告|该案例)',clause):
                for link in re.finditer(r'(?:导致|引起|造成|解释|触发).{0,16}?(火警|泄漏|漏油|故障|失效|FIRE|IFSD|空中停车|停机)',clause,re.I):
                    # A recorded warning followed by commanded shutdown is an
                    # event sequence, not confirmation of a physical failure.
                    subject=sources._MODEL.sub('',clause[:link.start()]).strip()
                    warning=re.fullmatch(r'(?:(?:本次|本事件|该事件|已发生)\s*)?(?:空中)?(?:ENG\d?\s*)?(?:火警(?:告警|警告)?|FIRE(?:\s*warning|\s*告警|\s*警告)?|告警|警告)(?:后|之后|随后)?\s*',subject,re.I)
                    cited_text='\n'.join(evidence[i].get('fact','') for i in ids if i in evidence)
                    sequence=(link[1].upper() in {'IFSD','空中停车','停机'} and warning and
                              re.search(r'IFSD|commanded.*shut|空中停车|机组.*停机',cited_text,re.I))
                    if not sequence:reason=reason or 'unconfirmed_causal_inference'
            directive=re.search(r'(?:需|应|必须|建议|立即|尽快).{0,30}(?:拆除|拆换|更换|安装)',clause)
            quoted_action=attribution and not re.search(r'本次|本事件|本机',clause)
            if directive and applicability_missing and not quoted_action and not re.search(r'核对|核查|验证|是否|能否',directive.group()) and not re.search(r'资料|原文|历史|机队控制|(?:报告|SB).{0,8}(?:记载|建议|要求|规定)',clause[:directive.start()]):
                reason=reason or 'action_applicability_unconfirmed'
        checks.append({'location':location,'text':text,'evidence':ids,'accepted':reason is None,'reason':reason})
        return reason is None
    if audit is not None:
        audit.update(raw=raw,checks=checks)
    def parse_source_notes(raw_notes):
        """One verified contribution per cited source; document names come from evidence."""
        notes=[];seen_docs=set()
        for pos,item in enumerate(_as_item_list(raw_notes)[:3]):
            if not isinstance(item,dict):continue
            text=str(item.get('contribution') or item.get('text') or '').strip()
            ids=list(dict.fromkeys(str(i) for i in item.get('evidence') or [] if isinstance(i,str)))
            docs=list(dict.fromkeys(evidence[i].get('document_code') for i in ids if i in evidence))
            if not text or not ids or len(docs)!=1 or docs[0] in seen_docs:continue
            if not verify(text,ids,f'source_notes[{pos}]'):continue
            first=evidence[ids[0]]
            notes.append({'document':str(first.get('document_name') or ''),'document_code':docs[0],
                          'contribution':render(text,ids),'evidence':ids})
            seen_docs.add(docs[0])
        return notes
    assessments=[];invalid_assessments=len(raw.get('assessments') or [])>6;comparison_rows=[]
    if mode=='risk':
        for pos,item in enumerate((raw.get('assessments') or [])[:6]):
            if not isinstance(item,dict):invalid_assessments=True;continue
            item=dict(item)
            if (item.get('state') not in {'已触发','未触发','未能判定','不适用'}
                or item.get('applicability') not in {'适用','待核','不适用'}
                or item.get('urgency') not in {'高','中','低'}
                or not isinstance(item.get('text'),str)
                or not verify(item['text'],item.get('evidence') or [],f'assessments[{pos}]')):
                invalid_assessments=True;rejected+=1;continue
            reason=_assessment_comparison(item,evidence,query)
            checks.append({'location':f'assessments[{pos}].comparison','accepted':reason is None,'reason':reason})
            if reason in {'comparison_roles_not_supported','invalid_numeric_comparison',
                          'comparison_unit_or_operator_invalid','criterion_text_conflicts_with_comparison'}:
                invalid_assessments=True;rejected+=1;continue
            if item.get('_comparison_verified') and item.get('_numeric_trigger') is True:
                # A verified numeric exceedance is an engineering fact even when
                # the manual applicability of the row itself is still pending.
                comparison_rows.append({'text':item['text'],'evidence':list(dict.fromkeys(item.get('evidence') or []))})
            item={k:item[k] for k in ('state','applicability','urgency','text','evidence')}
            if reason:
                item.update(state='未能判定',applicability='待核')
                invalid_assessments=True
            if item['applicability']=='待核':item['state']='未能判定'
            if item['applicability']=='不适用':item['state']='不适用'
            if (item['applicability']=='适用' and item['state']=='已触发'
                    and re.search(r'最大可用|最大可使用|最大可服务|最大可服役|最大服务|继续使用.{0,8}(限|边界)|'
                                  r'CIS|Continued\s+In\s+Service|续期|续用|NOGO|放行',item['text'],re.I)):
                item['urgency']='高'
            assessments.append(item)
    raw_sections=list(raw.get('sections') or ([{'title':'处置参考' if mode=='risk' else '关键依据','items':raw['items']}] if isinstance(raw.get('items'),list) else []))
    if assessments:
        claims=[{'text':a['state']+' · '+render(a['text'],a['evidence']),'evidence':a['evidence']} for a in assessments]
        sections.append({'title':'判据核对','items':claims});accepted+=len(claims)
        first_content=claims[0]
    for sn,section in enumerate(raw_sections):
        if not isinstance(section,dict):continue
        claims=[]
        for cn,claim in enumerate(section.get('items') or []):
            if not isinstance(claim,dict):
                rejected+=1
                checks.append({'location':f'sections[{sn}].items[{cn}]','text':str(claim),'evidence':[],
                               'accepted':False,'reason':'invalid_claim_shape'})
                continue
            text=str(claim.get('text') or '').strip()
            ids=list(dict.fromkeys(str(i) for i in claim.get('evidence',[]) if isinstance(i,str)))
            if verify(text,ids,f'sections[{sn}].items[{cn}]'):
                kept={'text':render(text,ids),'evidence':ids}
                claims.append(kept);accepted+=1
                if first_content is None:first_content=kept
            else:
                rejected+=1
                # Preserve exact provenance without retaining a rejected action.
                for anchor in _task_provenance(text,ids,evidence,query):
                    if verify(anchor['text'],anchor['evidence'],f'sections[{sn}].items[{cn}].task_provenance') and anchor not in claims:
                        claims.append(anchor)
                for part in _comparison_provenance(text,ids,evidence,query):
                    if verify(part['text'],part['evidence'],f'sections[{sn}].items[{cn}].comparison_only') and part not in claims:
                        claims.append(part);accepted+=1
                        if first_content is None:first_content=part
        if claims:sections.append({'title':str(section.get('title') or '依据')[:40],'items':claims})
    readings=[]
    raw_readings=raw.get('image_readings')
    for pos,item in enumerate(raw_readings[:4] if isinstance(raw_readings,list) else []):
        if not isinstance(item,dict):continue
        quote=item.get('quote');ids=item.get('evidence')
        supported=(isinstance(quote,str) and 0<len(quote.strip())<=240 and isinstance(ids,list) and len(ids)==1
                   and isinstance(ids[0],str) and ids[0] in evidence and evidence[ids[0]].get('visual_attached') is True)
        checks.append({'location':f'image_readings[{pos}]','text':quote,'evidence':ids,'accepted':supported,
                       'reason':None if supported else 'image_reading_not_bound_to_sent_page'})
        if supported:
            reading={'text':'“'+quote.strip()+'”','evidence':ids,'evidence_kind':'image'}
            if reading not in readings:readings.append(reading)
    # A transcript is tied to the actually sent original page, not certified by
    # string matching. It never enters text/number/identifier or grading checks.
    # Drop a transcription that the answer never uses; otherwise the image page
    # can inject an unrelated label into the key-evidence section.
    if readings:
        referenced_ids=set()
        for section in sections:
            for item in section.get('items') or []:
                referenced_ids.update(item.get('evidence') or [])
        referenced_ids.update(raw.get('headline_evidence') or [])
        if referenced_ids:
            readings=[reading for reading in readings
                      if any(ident in referenced_ids for ident in reading.get('evidence') or [])]
    if readings:
        target=next((section for section in sections
                     if any(key in str(section.get('title') or '') for key in ('关键依据','判据核对','依据'))),
                    sections[0] if sections else None)
        if target is None:
            sections.append({'title':'关键依据','items':readings})
        else:
            existing={(item.get('text'),tuple(item.get('evidence') or [])) for item in target['items']}
            target['items'].extend(item for item in readings
                                   if (item.get('text'),tuple(item.get('evidence') or [])) not in existing)
        accepted+=len(readings)
    if not sections:
        if raw.get('status') in {'insufficient','conflict'}:
            return boundary(mode,'现有证据不足，暂无法确定','本次证据不足以支持所问结论；需要补充适用资料或核对事件信息。')
        raise ValueError('模型没有可核验的证据条目')
    fallback_notes=_mechanical_source_notes(sections,evidence) if _multi_source_expected(items,mode,query) else []
    first=first_content or sections[0]['items'][0]
    headline=str(raw.get('headline') or '').strip()
    summary=str(raw.get('summary') or '').strip()
    # Free-form title/summary cannot bypass the same per-claim checks.
    if mode!='risk' and not verify(headline,raw.get('headline_evidence') or [],'headline'):
        for part in _comparison_provenance(headline,raw.get('headline_evidence') or [],evidence,query):
            if verify(part['text'],part['evidence'],'headline.comparison_only') and not any(part in s['items'] for s in sections):
                sections[0]['items'].append(part);accepted+=1;rejected+=1
        headline=(first['text'] if first_content else '已定位原资料页标注，详见下列原页引用'
                  if readings else '仅定位到原文任务，处置结论证据不足')
    if summary and not verify(summary,raw.get('summary_evidence') or [],'summary'):summary=first['text']
    limitations=[]
    for value in raw.get('limitations') or []:
        if not isinstance(value,str) or not value.strip():continue
        text=value.strip()
        ids=list(dict.fromkeys(re.findall(r'(?<![A-Za-z0-9])E\d+(?![A-Za-z0-9])',text))) or list(evidence)
        if verify(text,ids,'limitations'):limitations.append(render(text,ids))
    limitations=limitations[:4]
    if rejected:limitations.append('仅保留原文任务标识，处置结论未通过核验。' if not accepted else '部分生成条目未通过结构、数值、单位或引用核验，已省略；请核对原始依据。')
    confidence=raw.get('confidence') if raw.get('confidence') in {'高','中','低'} else '低'
    if rejected:confidence='低'
    if any(e.get('source_verified') is False for e in items):
        confidence='低'
        limitations.append('部分抽取摘要尚未回取原文，不能作为已核验的数值依据。')
    terms=[]
    for item in (raw.get('terms') or [])[:3]:
        if (isinstance(item,dict) and isinstance(item.get('text'),str) and _term_supported(item,evidence)
            and verify(item['text'],item.get('evidence') or [],'terms')):
            text=item['text'] if item['term'].casefold() in item['text'].casefold() else item['term']+'：'+item['text']
            terms.append({'text':render(text,item['evidence']),'evidence':item['evidence']})
    level=None
    dimensions={};basis=None;source_notes=[]
    if mode=='risk':
        states={'cause':{'已确认','未确认'},
                'information':{'充分','部分缺失','不足'},'conflict':{'有冲突','未发现冲突','未能判定'}}
        for key,allowed in states.items():
            item=raw_dimensions.get(key) or {}
            text=str(item.get('text') or '');ids=item.get('evidence') or []
            if key=='cause' and item.get('state')=='已确认' and re.search(r'未确认|不能确认|尚未|仍在调查',text):
                item=dict(item,state='未确认')
            if key=='cause' and item.get('state')=='已确认' and open_investigations:
                item=dict(item,state='未确认')
                text='原文标记根因调查仍在进行，检查发现不等同根因确认。'
                ids=list(dict.fromkeys([*ids,*[e['id'] for e in open_investigations]]))
            if key=='information' and item.get('state')=='充分' and re.search(r'缺少|缺失|未提供|不足|未知',text):
                item=dict(item,state='部分缺失')
            if isinstance(item.get('state'),str) and item['state'] in allowed and verify(text,ids,'risk_dimensions.'+key):
                dimensions[key]={'state':item['state'],'text':render(text,ids),'evidence':ids}
        triggered=[a for a in assessments if a['applicability']=='适用' and a['state']=='已触发']
        unknown=invalid_assessments or any(a['state']=='未能判定' for a in assessments)
        applicable=[a for a in assessments if a['applicability']=='适用']
        if triggered:
            level=max((a['urgency'] for a in triggered),key={'低':0,'中':1,'高':2}.get)
            strongest=next(a for a in triggered if a['urgency']==level)
            basis={'text':render(strongest['text'],strongest['evidence']),'evidence':strongest['evidence']}
            if unknown:limitations.append('已有适用判据触发；另有判据待核，当前关注等级不能覆盖未知项。')
            state='已触发'
        elif applicable and not unknown and all(a['state']=='未触发' for a in applicable):
            level='低';state='未触发'
        else:
            level='待确认';state='未能判定'
        dimensions['criteria']={'state':state,'text':'逐条判据及适用性见“判据核对”。',
                                'evidence':list(dict.fromkeys(i for a in assessments for i in a['evidence']))}
        defaults={'criteria':'未能判定','cause':'未确认','information':'不足','conflict':'未能判定'}
        for key,state in defaults.items():
            if key not in dimensions:
                dimensions[key]={'state':state,'text':'本维暂无通过核验的依据。','evidence':[]}
                confidence='低'
        signal=None
        candidate=raw.get('risk_signal')
        if isinstance(candidate,dict):
            level_value=candidate.get('level'); text_value=candidate.get('text'); ids=candidate.get('evidence') or []
            if (level_value in {'高','中','低','无法判断'} and isinstance(text_value,str) and text_value.strip()
                    and not re.search(r'关键判据待核|暂不能完成研判|无法完成研判',text_value)
                    and verify(text_value,ids,'risk_signal')):
                signal={'level':level_value,'text':render(text_value,ids),'evidence':ids}
                alternatives=[]
                for pos,item in enumerate(_as_item_list(candidate.get('alternatives'))[:2]):
                    if not isinstance(item,dict):continue
                    text=str(item.get('text') or '').strip()
                    aids=list(dict.fromkeys(str(i) for i in item.get('evidence') or [] if isinstance(i,str)))
                    if text and aids and verify(text,aids,f'risk_signal.alternatives[{pos}]'):
                        alternatives.append({'text':render(text,aids),'evidence':aids})
                if alternatives:signal['alternatives']=alternatives
                next_item=next(iter(_as_item_list(candidate.get('next_evidence'))),None)
                if isinstance(next_item,dict):
                    text=str(next_item.get('text') or '').strip()
                    nids=list(dict.fromkeys(str(i) for i in next_item.get('evidence') or [] if isinstance(i,str)))
                    if text and nids and verify(text,nids,'risk_signal.next_evidence'):
                        signal['next_evidence']={'text':render(text,nids),'evidence':nids}
        if signal is None and sections:
            # Event reports often state a consequence or recurrence judgment even
            # when no formal manual threshold applies. Keep this as a separate
            # engineering signal, never as an official risk grade.
            high=re.compile(r'极大概率|极可能|会再次|再次(?:裂纹|漏油|失效)|高复发|严重|空停|失控')
            medium=re.compile(r'(?:超过|高于|超限).{0,24}(?:限值|阈值|标准)|(?:可能|存在).{0,12}(?:复发|漏油|裂纹|风险)')
            for section in sections:
                for item in section.get('items',[]):
                    text=re.sub(r'^(?:未能判定|已触发|未触发|不适用)\s*[·:：]\s*','',item.get('text','')).strip()
                    if not text or re.search(r'未(?:超过|触发|构成|见)',text):continue
                    if high.search(text):
                        signal={'level':'高','text':text,'evidence':item.get('evidence',[])}
                        break
                    if medium.search(text) and signal is None:
                        signal={'level':'中','text':text,'evidence':item.get('evidence',[])}
                if signal and signal['level']=='高':break
        if signal is None and level in {'高','中','低'} and basis:
            signal={'level':level,'text':basis['text'],'evidence':basis['evidence']}
        if signal is None and assessments and level=='待确认':
            # Absence of an applicable manual criterion is not an engineering
            # "low". Say what was verified and why no consequence grade is issued.
            evidence_ids=list(dict.fromkeys(i for a in assessments for i in a['evidence']))
            checked=next((a for a in assessments if a['state'] in {'未触发','未能判定'}),assessments[0])
            signal={'level':'无法判断','text':'按现有可核验判据不能给出工程后果分级：'+checked['text'],'evidence':evidence_ids}
        if comparison_rows and signal and signal.get('level')!='高':
            floor=max(_numeric_attention(row['text']) for row in comparison_rows)
            floor_level={2:'高',1:'中'}[floor]
            rank={'低':0,'中':1,'高':2}
            if signal['level']=='无法判断' or rank.get(signal['level'],-1)<rank[floor_level]:
                strongest=next(row for row in comparison_rows if _numeric_attention(row['text'])==floor)
                checks.append({'location':'risk_signal.level','text':strongest['text'],'evidence':strongest['evidence'],
                               'accepted':False,'reason':'signal_level_raised_by_verified_comparison'})
                raised=dict(signal,level=floor_level)
                signal=raised
        if signal is None and comparison_rows:
            strongest=max(comparison_rows,key=lambda row:_numeric_attention(row['text']))
            signal={'level':{2:'高',1:'中'}[_numeric_attention(strongest['text'])],
                    'text':strongest['text'],'evidence':strongest['evidence']}
        if signal:
            signal=dict(signal,text=re.sub(
                r'^最可能(?:的)?(?:工程)?(?:参考)?(?:判断|结论)?\s*[：:]\s*',
                '', str(signal.get('text') or '')
            ))
            # An engineering-reference level cannot understate a triggered
            # formal attention level (e.g. max-serviceable exceedance graded 高).
            rank={'低':0,'中':1,'高':2}
            if level in rank and (signal['level']=='无法判断' or rank.get(signal['level'],-1)<rank[level]):
                checks.append({'location':'risk_signal.level','text':signal['text'],'evidence':signal['evidence'],
                               'accepted':False,'reason':'signal_level_raised_to_triggered_level'})
                signal=dict(signal,level=level)
            limitations.append('工程参考判断来自事件/报告证据，不等同于适用手册的正式风险等级或放行结论。')
            if basis is None:
                basis={'text':signal['text'],'evidence':signal['evidence']}
        source_notes=parse_source_notes(candidate.get('source_notes') if isinstance(candidate,dict) else None) or fallback_notes
        if signal and source_notes:signal['source_notes']=source_notes
    status=raw.get('status','partial')
    if rejected and status=='answered':status='partial'
    grade=re.search(r'风险(?:等级|级别)\s*(?:为|是|[：:=])?\s*(待确认|高|中|低)',headline) if mode=='risk' else None
    if grade and grade[1]!=level:
        checks.append({'location':'headline.final_grade','text':headline,'evidence':raw.get('headline_evidence') or [],
                       'accepted':False,'reason':'headline_grade_conflicts_with_final_grade'})
        headline=next((i['text'] for s in sections for i in s['items'] if not re.search(
            r'风险(?:等级|级别)\s*(?:为|是|[：:=])?\s*(待确认|高|中|低)',i['text'])),
            basis['text'] if basis and not re.search(r'风险(?:等级|级别)',basis['text']) else '分级依据待核查')
        confidence='低';status='partial'
    if mode=='risk':
        # Render the overall state from the same rows that determine the badge.
        # A second free-form headline cannot contradict the aggregation.
        overall=dimensions['criteria']['state']
        if signal:
            headline=signal['text']
        elif overall=='已触发' and basis:
            headline=basis['text']
        else:
            headline=('已触发适用判据'+('，另有判据待核' if unknown else '') if overall=='已触发'
                      else '已核对的适用判据未触发' if overall=='未触发' else '关键判据待核，暂不能完成研判')
    if re.search(r'DICA|续期|续用|放行|继续使用|继续运行',query,re.I):
        boundary_note='本系统只能提供资料核对与工程参考，不能给出放行或续期结论。'
        if not any('不能给出放行或续期' in str(item) for item in limitations):limitations.append(boundary_note)
    risk_status=None
    if mode=='risk':
        signal_level=signal.get('level') if isinstance(signal,dict) else None
        if level=='高' or signal_level=='高':
            risk_status='明显风险'
        elif level=='中' or signal_level=='中':
            risk_status='疑似风险'
        elif level=='低' or signal_level=='低':
            risk_status='未发现明显风险'
        else:
            risk_status='无法判断'
    result={'status':status,'headline':render(headline,raw.get('headline_evidence') or first['evidence']),'summary':render(summary,raw.get('summary_evidence') or first['evidence']),'risk_level':level,
            'confidence':confidence,'sections':sections,'terms':terms,'limitations':limitations}
    if mode=='risk':
        result.update(risk_dimensions=dimensions,risk_basis=basis,assessments=assessments,risk_signal=signal,risk_status=risk_status)
        if signal is None and source_notes:result['source_notes']=source_notes
    else:
        notes=parse_source_notes(raw.get('source_notes')) or fallback_notes
        if notes:result['source_notes']=notes
    return result
