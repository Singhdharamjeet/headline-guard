"""Live fact-checking module for Headline Guard.

Uses only the Python standard library (zero extra dependencies) and supports
graceful tiered verification:
  1. Evidence retrieval:
     - Google Fact Check Tools API (optional: GOOGLE_FACT_CHECK_API_KEY)
     - Tavily Search API (optional: TAVILY_API_KEY)
     - Google News RSS search (no API key required)
  2. Verdict synthesis:
     - Gemini API (optional: GEMINI_API_KEY) or OpenAI API (optional: OPENAI_API_KEY)
     - Existing Fact-Check publisher ratings (if returned by Google Fact Check API)
     - Keyless headline/entity alignment fallback (transparently labeled "headline_match")
"""

from __future__ import annotations

import html
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from typing import Any

USER_AGENT = "HeadlineGuard/1.0 (+fact-check)"
REQUEST_TIMEOUT = 6

STOPWORDS = {
    "a", "an", "the", "and", "or", "but", "if", "then", "else", "for", "of",
    "to", "in", "on", "at", "by", "with", "from", "as", "is", "are", "was",
    "were", "be", "been", "being", "has", "have", "had", "do", "does", "did",
    "will", "would", "shall", "should", "can", "could", "may", "might", "must",
    "this", "that", "these", "those", "it", "its", "his", "her", "their", "our",
    "your", "about", "into", "over", "after", "before", "under", "between",
    "during", "through", "up", "down", "out", "off", "more", "most", "also",
    "just", "new", "says", "said", "claim", "claims", "viral", "video",
    "message", "post", "posts", "forward", "watch", "live", "news", "latest",
    "today", "tomorrow", "yesterday", "india", "indian", "village", "district",
    "chief", "minister", "cm", "pm", "union", "former", "state", "govt",
    "government",
}

ACTION_VERBS = {
    "unveils", "unveiled", "unveil",
    "inaugurates", "inaugurated", "inaugurate",
    "announces", "announced", "announce",
    "launches", "launched", "launch",
    "opens", "opened", "open",
    "arrests", "arrested", "arrest",
    "bans", "banned", "ban",
    "resigns", "resigned", "resign",
    "dies", "died",
    "wins", "won",
    "signs", "signed",
    "visits", "visited", "visit",
    "passes", "passed",
    "approves", "approved",
    "stays", "stayed",
    "orders", "ordered",
    "introduces", "introduced",
    "declares", "declared",
    "gives", "give",
    "cures", "cure",
}

FALSE_RATING_PATTERNS = [
    r"\bfalse\b", r"\bfake\b", r"\bfabricated\b", r"\bhoax\b",
    r"\bmanipulated\b", r"\bdoctored\b", r"\bdeepfake\b",
    r"\buntrue\b", r"\bincorrect\b", r"\bbaseless\b", r"\bno evidence\b",
    r"\bpants on fire\b", r"\baltered\b",
]
MISLEADING_RATING_PATTERNS = [
    r"\bmisleading\b", r"\bpartly false\b", r"\bpartially false\b",
    r"\bhalf true\b", r"\bmissing context\b", r"\bout of context\b",
    r"\bmostly false\b", r"\bmixture\b", r"\bunsubstantiated\b",
    r"\bsatire\b",
]
TRUE_RATING_PATTERNS = [
    r"^true\b", r"\bmostly true\b", r"\baccurate\b", r"\bcorrect\b",
    r"\bverified\b", r"\bauthentic\b",
]

DEBUNK_TITLE_PATTERNS = [
    r"\bfact[\s-]*check\b",
    r"\bdebunk(?:ed|s|ing)?\b",
    r"\bfalsely\s+(?:shared|claimed|viral|linked|attributed)\b",
    r"\b(?:is|are|it'?s|its)\s+(?:fake|false|a hoax|baseless|fabricated|misleading)\b",
    r"\bdid\s+not\s+(?:announce|launch|issue|approve|sign|order|say|ban|discontinue)\b",
    r"\bno\s+such\s+(?:scheme|order|circular|notification|contract|announcement|rule)\b",
    r"\bhoax\b",
    r"\bdeepfake\b",
    r"\bdoctored\b",
    r"\bai[\s-]generated\b",
]


def _is_debunk_headline(title: str) -> bool:
    low = (title or "").lower()
    return any(re.search(pat, low) for pat in DEBUNK_TITLE_PATTERNS)


def _dedupe_sources(items: list[dict[str, Any]], limit: int = 6) -> list[dict[str, Any]]:
    seen_urls: set[str] = set()
    seen_titles: set[str] = set()
    out: list[dict[str, Any]] = []
    for item in items:
        uk = item.get("url", "").split("?")[0].lower()
        tk = re.sub(r"\W+", "", item.get("title", "").lower())[:70]
        if not tk or uk in seen_urls or tk in seen_titles:
            continue
        seen_urls.add(uk)
        seen_titles.add(tk)
        out.append(item)
        if len(out) >= limit:
            break
    return out


def _http_get_text(url: str, timeout: int = REQUEST_TIMEOUT) -> str:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read().decode("utf-8", errors="replace")


def _http_post_json(
    url: str,
    payload: dict[str, Any],
    headers: dict[str, str] | None = None,
    timeout: int = REQUEST_TIMEOUT + 4,
) -> dict[str, Any]:
    body = json.dumps(payload).encode("utf-8")
    req_headers = {
        "Content-Type": "application/json",
        "User-Agent": USER_AGENT,
    }
    if headers:
        req_headers.update(headers)
    req = urllib.request.Request(url, data=body, headers=req_headers, method="POST")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8", errors="replace"))


def _clean_text(s: str) -> str:
    s = html.unescape(s or "")
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"\s+", " ", s).strip()


def _tokenize(text: str) -> list[str]:
    return [t for t in re.findall(r"[a-z0-9]+", text.lower()) if len(t) > 1]


def _content_tokens(text: str) -> set[str]:
    return {t for t in _tokenize(text) if t not in STOPWORDS and len(t) > 2}


def _strip_publisher_suffix(title: str) -> tuple[str, str]:
    """Google News RSS titles look like 'Headline text - Publisher Name'."""
    if " - " in title:
        head, tail = title.rsplit(" - ", 1)
        if 1 <= len(tail.split()) <= 6:
            return head.strip(), tail.strip()
    return title.strip(), ""


def _build_queries(headline: str) -> list[str]:
    """Build a direct query plus a broader event query to catch entity swaps."""
    cleaned = re.sub(r"[^\w\s,'-]", " ", headline)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()

    queries = [cleaned[:160]]

    # Find an action verb to isolate the event/object clause (e.g.
    # "Chaudhary Charan Singh Statue in Noorpur, Hapur").
    words = cleaned.split()
    verb_idx = None
    for i, w in enumerate(words):
        if w.lower().strip(",.;:") in ACTION_VERBS and 1 <= i <= len(words) - 3:
            verb_idx = i
            break

    if verb_idx is not None:
        tail_words = [
            w for w in words[verb_idx + 1 :]
            if w.lower().strip(",.;:") not in STOPWORDS and len(w.strip(",.;:")) > 2
        ]
        # Remove secondary "with ..." co-attendee list if the core event has enough tokens
        event_core = " ".join(tail_words[:6]).strip()
        if len(event_core.split()) >= 3 and event_core.lower() != cleaned.lower():
            queries.append(event_core)
        else:
            # Fallback: include verb + top object tokens
            alt = " ".join([words[verb_idx]] + tail_words[:5]).strip()
            if len(alt.split()) >= 3 and alt.lower() != cleaned.lower():
                queries.append(alt)

    # Secondary entity-rich query if headline has >= 7 content tokens
    ctokens = [w for w in words if w.lower().strip(",.;:") not in STOPWORDS and len(w) > 2]
    if len(queries) == 1 and len(ctokens) >= 6:
        mid_query = " ".join(ctokens[1:7])
        if mid_query.lower() != cleaned.lower():
            queries.append(mid_query)

    # Deduplicate preserving order
    seen: set[str] = set()
    unique: list[str] = []
    for q in queries:
        k = q.lower()
        if k and k not in seen:
            seen.add(k)
            unique.append(q)
    return unique[:2]


def _fetch_google_news_rss(query: str, max_items: int = 8) -> list[dict[str, str]]:
    encoded = urllib.parse.quote_plus(query)
    url = f"https://news.google.com/rss/search?q={encoded}&hl=en-IN&gl=IN&ceid=IN:en"
    xml_text = _http_get_text(url)
    root = ET.fromstring(xml_text)

    items: list[dict[str, str]] = []
    for elem in root.findall("./channel/item")[:max_items]:
        raw_title = _clean_text(elem.findtext("title") or "")
        link = _clean_text(elem.findtext("link") or "")
        pub_date = _clean_text(elem.findtext("pubDate") or "")
        source_elem = elem.find("source")
        source_name = _clean_text(source_elem.text if source_elem is not None and source_elem.text else "")

        title, suffix_src = _strip_publisher_suffix(raw_title)
        if not source_name:
            source_name = suffix_src or "News source"

        if title and link:
            items.append(
                {
                    "title": title,
                    "source": source_name,
                    "url": link,
                    "published_at": pub_date,
                    "snippet": "",
                    "kind": "news",
                }
            )
    return items


def _fetch_google_fact_check(query: str, api_key: str) -> list[dict[str, Any]]:
    encoded = urllib.parse.quote_plus(query)
    url = (
        f"https://factchecktools.googleapis.com/v1alpha1/claims:search"
        f"?query={encoded}&pageSize=5&key={urllib.parse.quote(api_key)}"
    )
    data = json.loads(_http_get_text(url))
    out: list[dict[str, Any]] = []
    for claim in data.get("claims", [])[:5]:
        claim_text = _clean_text(claim.get("text") or "")
        for rev in claim.get("claimReview", [])[:1]:
            publisher = (rev.get("publisher") or {}).get("name") or "Fact-checker"
            rating = _clean_text(rev.get("textualRating") or "")
            url_val = rev.get("url") or ""
            title = _clean_text(rev.get("title") or claim_text)
            if url_val:
                out.append(
                    {
                        "title": title,
                        "source": publisher,
                        "url": url_val,
                        "published_at": rev.get("reviewDate") or "",
                        "snippet": f"Claim checked: {claim_text} — Rating: {rating}",
                        "rating": rating,
                        "kind": "fact_check",
                    }
                )
    return out


def _fetch_tavily(query: str, api_key: str) -> list[dict[str, str]]:
    data = _http_post_json(
        "https://api.tavily.com/search",
        {
            "api_key": api_key,
            "query": query,
            "search_depth": "basic",
            "max_results": 6,
            "include_answer": False,
        },
    )
    out: list[dict[str, str]] = []
    for r in data.get("results", [])[:6]:
        url_val = r.get("url") or ""
        title = _clean_text(r.get("title") or "")
        if title and url_val:
            host = urllib.parse.urlparse(url_val).netloc.replace("www.", "")
            out.append(
                {
                    "title": title,
                    "source": host or "Web source",
                    "url": url_val,
                    "published_at": r.get("published_date") or "",
                    "snippet": _clean_text(r.get("content") or "")[:320],
                    "kind": "web",
                }
            )
    return out


def _gather_evidence(headline: str) -> tuple[list[dict[str, Any]], list[str]]:
    queries = _build_queries(headline)
    fc_key = os.environ.get("GOOGLE_FACT_CHECK_API_KEY", "").strip()
    tavily_key = os.environ.get("TAVILY_API_KEY", "").strip()

    tasks: list[tuple[str, Any]] = []
    with ThreadPoolExecutor(max_workers=5) as pool:
        if fc_key:
            tasks.append(("fact_check", pool.submit(_fetch_google_fact_check, queries[0], fc_key)))
        if tavily_key:
            tasks.append(("tavily", pool.submit(_fetch_tavily, queries[0], tavily_key)))
            if len(queries) > 1:
                tasks.append(("tavily_alt", pool.submit(_fetch_tavily, queries[1], tavily_key)))
        for idx, q in enumerate(queries):
            tasks.append((f"rss_{idx}", pool.submit(_fetch_google_news_rss, q, 8)))

        raw_items: list[dict[str, Any]] = []
        errors: list[str] = []
        for label, fut in tasks:
            try:
                raw_items.extend(fut.result(timeout=REQUEST_TIMEOUT + 2))
            except Exception as exc:
                errors.append(f"{label}: {type(exc).__name__}")

    # Deduplicate by normalized title and URL, keeping fact-checks first
    raw_items.sort(key=lambda x: 0 if x.get("kind") == "fact_check" else 1 if x.get("kind") == "web" else 2)
    seen_urls: set[str] = set()
    seen_titles: set[str] = set()
    deduped: list[dict[str, Any]] = []
    for item in raw_items:
        url_key = item.get("url", "").split("?")[0].lower()
        title_key = re.sub(r"\W+", "", item.get("title", "").lower())[:70]
        if not title_key or url_key in seen_urls or title_key in seen_titles:
            continue
        seen_urls.add(url_key)
        seen_titles.add(title_key)
        deduped.append(item)
        if len(deduped) >= 10:
            break

    return deduped, errors


def _classify_rating_text(rating: str) -> str | None:
    low = (rating or "").strip().lower()
    if not low:
        return None
    for pat in FALSE_RATING_PATTERNS:
        if re.search(pat, low):
            return "contradicted"
    for pat in MISLEADING_RATING_PATTERNS:
        if re.search(pat, low):
            return "misleading"
    for pat in TRUE_RATING_PATTERNS:
        if re.search(pat, low):
            return "supported"
    return None


def _extract_subject_tokens(headline: str) -> tuple[set[str], str | None, set[str]]:
    """Return (subject_tokens_before_verb, action_verb, event_tokens_after_verb)."""
    words = re.findall(r"[A-Za-z0-9]+", headline)
    for i, w in enumerate(words):
        lw = w.lower()
        if lw in ACTION_VERBS and 1 <= i <= len(words) - 2:
            subj = {t.lower() for t in words[:i] if t.lower() not in STOPWORDS and len(t) > 1}
            rest = " ".join(words[i + 1 :])
            # Trim secondary "with ..." co-attendees so the core event is isolated
            event_part = re.split(r"\bwith\b", rest, maxsplit=1, flags=re.I)[0]
            event_tokens = _content_tokens(event_part)
            return subj, lw, event_tokens
    return set(), None, _content_tokens(headline)


def _verify_with_gemini(headline: str, sources: list[dict[str, Any]], api_key: str) -> dict[str, Any] | None:
    model = os.environ.get("GEMINI_MODEL", "gemini-2.5-flash").strip()
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{urllib.parse.quote(model)}:generateContent?key={urllib.parse.quote(api_key)}"
    )
    prompt = _build_llm_prompt(headline, sources)
    data = _http_post_json(
        url,
        {
            "contents": [{"parts": [{"text": prompt}]}],
            "generationConfig": {
                "temperature": 0.1,
                "responseMimeType": "application/json",
            },
        },
        timeout=12,
    )
    text = (
        data.get("candidates", [{}])[0]
        .get("content", {})
        .get("parts", [{}])[0]
        .get("text", "")
    )
    return _parse_llm_json(text)


def _verify_with_openai(headline: str, sources: list[dict[str, Any]], api_key: str) -> dict[str, Any] | None:
    model = os.environ.get("OPENAI_MODEL", "gpt-4o-mini").strip()
    data = _http_post_json(
        "https://api.openai.com/v1/chat/completions",
        {
            "model": model,
            "temperature": 0.1,
            "response_format": {"type": "json_object"},
            "messages": [
                {
                    "role": "system",
                    "content": "You are a strict, neutral fact-checking verifier. Return only valid JSON.",
                },
                {"role": "user", "content": _build_llm_prompt(headline, sources)},
            ],
        },
        headers={"Authorization": f"Bearer {api_key}"},
        timeout=12,
    )
    text = data.get("choices", [{}])[0].get("message", {}).get("content", "")
    return _parse_llm_json(text)


def _build_llm_prompt(headline: str, sources: list[dict[str, Any]]) -> str:
    evidence_lines = []
    for idx, s in enumerate(sources, start=1):
        extra = f" | {s['snippet']}" if s.get("snippet") else ""
        date = f" ({s['published_at']})" if s.get("published_at") else ""
        evidence_lines.append(f"[{idx}] {s['source']}{date}: {s['title']}{extra}")
    evidence_block = "\n".join(evidence_lines)

    return f"""Check whether the following headline is factually supported, contradicted, misleading, or unverified based ONLY on the live search results below.

Headline to verify:
"{headline}"

Retrieved sources:
{evidence_block}

Rules:
- Pay close attention to WHO did WHAT, WHERE, and WHEN. If the event happened but a key person, number, date, or location is swapped/wrong, mark it "contradicted" (or "misleading" if exaggerated/out of context).
- Only mark "supported" when multiple reliable sources (or a direct authoritative report) clearly confirm the core claim including the subject performing the action.
- If the retrieved sources do not clearly confirm or refute the claim, mark it "unverified". Never invent facts not in the sources.

Respond strictly with JSON matching this schema:
{{
  "verdict": "supported" | "contradicted" | "misleading" | "unverified",
  "confidence": 0.0,
  "summary": "1-2 concise plain-language sentences explaining what the sources show.",
  "mismatches": ["Specific discrepancy if any, e.g. 'Sources report PM Modi unveiled the statue, not Amit Shah.'"],
  "relevant_indices": [1, 2]
}}"""


def _parse_llm_json(raw: str) -> dict[str, Any] | None:
    if not raw:
        return None
    raw = raw.strip()
    if raw.startswith("```"):
        raw = re.sub(r"^```(?:json)?\s*|\s*```$", "", raw, flags=re.I)
    parsed = json.loads(raw)
    verdict = str(parsed.get("verdict", "unverified")).lower()
    if verdict not in {"supported", "contradicted", "misleading", "unverified"}:
        verdict = "unverified"
    conf = parsed.get("confidence", 0.5)
    try:
        conf = max(0.0, min(1.0, float(conf)))
    except Exception:
        conf = 0.5
    mismatches = [str(m).strip() for m in (parsed.get("mismatches") or []) if str(m).strip()][:4]
    rel_idx = [int(i) for i in (parsed.get("relevant_indices") or []) if isinstance(i, (int, float))]
    return {
        "verdict": verdict,
        "confidence": round(conf, 2),
        "summary": str(parsed.get("summary") or "").strip(),
        "mismatches": mismatches,
        "relevant_indices": rel_idx,
    }


def _heuristic_verify(headline: str, sources: list[dict[str, Any]]) -> dict[str, Any]:
    """Keyless fallback verifier combining fact-check ratings and entity/subject alignment."""
    if not sources:
        return {
            "verdict": "unverified",
            "confidence": 0.0,
            "method": "headline_match",
            "summary": "No matching live news reports or fact-checks were retrieved for this headline.",
            "mismatches": [],
            "sources": [],
        }

    # 1. Check direct publisher fact-check ratings if present
    headline_tokens = _content_tokens(headline)
    for fc in sources:
        if fc.get("kind") != "fact_check":
            continue
        fc_tokens = _content_tokens(f"{fc.get('title', '')} {fc.get('snippet', '')}")
        overlap = len(headline_tokens & fc_tokens) / max(len(headline_tokens), 1)
        mapped = _classify_rating_text(fc.get("rating", ""))
        if mapped and overlap >= 0.35:
            return {
                "verdict": mapped,
                "confidence": 0.85,
                "method": "fact_check_db",
                "summary": f"{fc['source']} rated a matching claim as \"{fc.get('rating')}\".",
                "mismatches": [],
                "sources": sources[:6],
            }

    # 2. Check live news fact-check / debunk headlines before normal corroboration
    debunk_matches: list[dict[str, Any]] = []
    non_debunk_sources: list[dict[str, Any]] = []
    for s in sources:
        title = s.get("title", "")
        s_tokens = _content_tokens(title)
        overlap = len(headline_tokens & s_tokens) / max(len(headline_tokens), 1)
        if _is_debunk_headline(title):
            if overlap >= 0.40:
                debunk_matches.append(s)
        else:
            non_debunk_sources.append(s)

    if debunk_matches:
        unique_debunk = _dedupe_sources(debunk_matches, limit=6)
        first = unique_debunk[0]
        return {
            "verdict": "contradicted",
            "confidence": round(min(0.88, 0.68 + 0.06 * len(unique_debunk)), 2),
            "method": "fact_check_db",
            "summary": (
                f"Live search found {len(unique_debunk)} fact-check report(s) disputing a matching claim "
                f"(e.g. {first['source']}: \"{first['title']}\")."
            ),
            "mismatches": [f"{first['source']} flagged this claim as false or misleading."],
            "sources": _dedupe_sources(unique_debunk + non_debunk_sources, limit=6),
        }

    # 3. Align headline subject/verb/event tokens against non-debunk news headlines
    subj_tokens, verb, event_tokens = _extract_subject_tokens(headline)
    core_event = event_tokens if len(event_tokens) >= 2 else headline_tokens

    event_matches: list[dict[str, Any]] = []
    full_matches: list[dict[str, Any]] = []
    subject_present_in_event = 0
    alt_subjects: dict[str, int] = {}

    for s in non_debunk_sources:
        title = s.get("title", "")
        s_tokens = _content_tokens(title)
        ev_overlap = len(core_event & s_tokens) / max(len(core_event), 1)
        all_overlap = len(headline_tokens & s_tokens) / max(len(headline_tokens), 1)

        if all_overlap >= 0.55 and (not subj_tokens or subj_tokens.issubset(s_tokens) or len(subj_tokens & s_tokens) >= 1):
            full_matches.append(s)

        if ev_overlap >= 0.5:
            event_matches.append(s)
            if subj_tokens:
                # Check if the headline's claimed subject appears BEFORE the action verb
                # or is mentioned as the actor in the source title.
                src_subj, src_verb, _ = _extract_subject_tokens(title)
                if subj_tokens & s_tokens:
                    subject_present_in_event += 1
                if src_verb and src_subj and not (subj_tokens & src_subj):
                    label = " ".join(w.capitalize() for w in sorted(src_subj)[:3])
                    # Keep original capitalization from the source title when possible
                    m_lead = re.split(rf"\b{re.escape(src_verb)}\b", title, maxsplit=1, flags=re.I)[0]
                    clean_lead = re.sub(r"^.*[:|]\s*", "", m_lead).strip(" ,.-'\"")
                    if 1 <= len(clean_lead.split()) <= 5:
                        label = clean_lead
                    alt_subjects[label] = alt_subjects.get(label, 0) + 1

    # Entity-swap check: multiple news articles cover the exact same event,
    # none (or almost none) credit the headline's lead subject, and >= 2 credit someone else.
    if (
        subj_tokens
        and verb
        and len(event_matches) >= 2
        and subject_present_in_event == 0
    ):
        top_alt = sorted(alt_subjects.items(), key=lambda kv: -kv[1])
        claimed_phrase = " ".join(
            re.split(rf"\b{re.escape(verb)}\b", headline, maxsplit=1, flags=re.I)[0].split()[:4]
        ).strip(" ,.-")
        mismatch_note = (
            f"News coverage of this event attributes \"{verb}\" to \"{top_alt[0][0]}\", not \"{claimed_phrase}\"."
            if top_alt
            else f"Multiple reports cover this event, but none mention \"{claimed_phrase}\"."
        )
        return {
            "verdict": "contradicted",
            "confidence": round(min(0.85, 0.55 + 0.08 * len(event_matches)), 2),
            "method": "headline_match",
            "summary": (
                f"Found {len(event_matches)} matching news reports about the same event, "
                f"but none mention \"{claimed_phrase}\" as the lead actor."
            ),
            "mismatches": [mismatch_note],
            "sources": _dedupe_sources(event_matches, limit=6),
        }

    # Check exact subject-swap when co-attendee is also named in the headline
    if (
        subj_tokens
        and verb
        and len(event_matches) >= 2
        and alt_subjects
        and len(full_matches) == 0
    ):
        top_alt = sorted(alt_subjects.items(), key=lambda kv: -kv[1])
        claimed_phrase = " ".join(
            re.split(rf"\b{re.escape(verb)}\b", headline, maxsplit=1, flags=re.I)[0].split()[:4]
        ).strip(" ,.-")
        return {
            "verdict": "misleading",
            "confidence": 0.62,
            "method": "headline_match",
            "summary": (
                f"Reports cover this event, but attribute the action differently "
                f"(commonly to \"{top_alt[0][0]}\" rather than \"{claimed_phrase}\")."
            ),
            "mismatches": [
                f"Claimed actor: \"{claimed_phrase}\" vs. reported lead: \"{top_alt[0][0]}\"."
            ],
            "sources": _dedupe_sources(event_matches, limit=6),
        }

    # Distinct publishers confirming the headline closely
    unique_publishers = {s.get("source", "").lower() for s in full_matches}
    if len(unique_publishers) >= 2:
        return {
            "verdict": "supported",
            "confidence": round(min(0.78, 0.45 + 0.08 * len(unique_publishers)), 2),
            "method": "headline_match",
            "summary": (
                f"Closely matched by {len(unique_publishers)} separate news outlets. "
                "Add a Gemini or OpenAI API key for deeper claim-level verification."
            ),
            "mismatches": [],
            "sources": _dedupe_sources(full_matches, limit=6),
        }

    if len(event_matches) >= 1:
        return {
            "verdict": "unverified",
            "confidence": 0.35,
            "method": "headline_match",
            "summary": (
                "Found related coverage, but not enough exact agreement to confirm or refute "
                "every detail automatically. Review the linked sources directly."
            ),
            "mismatches": [],
            "sources": _dedupe_sources(full_matches + event_matches, limit=6),
        }

    return {
        "verdict": "unverified",
        "confidence": 0.2,
        "method": "headline_match",
        "summary": (
            "No close corroborating news reports were found for this claim. "
            "Treat it cautiously until verified by trusted outlets."
        ),
        "mismatches": [],
        "sources": _dedupe_sources(non_debunk_sources, limit=6),
    }


def fact_check_headline(headline: str) -> dict[str, Any]:
    text = headline.strip()
    sources, retrieval_errors = _gather_evidence(text)

    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    openai_key = os.environ.get("OPENAI_API_KEY", "").strip()

    # Use LLM verifier when configured and evidence was retrieved
    if sources and (gemini_key or openai_key):
        llm_out: dict[str, Any] | None = None
        llm_error: str | None = None
        try:
            if gemini_key:
                llm_out = _verify_with_gemini(text, sources, gemini_key)
            elif openai_key:
                llm_out = _verify_with_openai(text, sources, openai_key)
        except Exception as exc:
            llm_error = type(exc).__name__

        if llm_out:
            # Put LLM-cited sources first
            cited = [
                sources[i - 1]
                for i in llm_out.get("relevant_indices", [])
                if 1 <= i <= len(sources)
            ]
            ordered = cited + [s for s in sources if s not in cited]
            return {
                "verdict": llm_out["verdict"],
                "confidence": llm_out["confidence"],
                "method": "llm",
                "summary": llm_out["summary"],
                "mismatches": llm_out["mismatches"],
                "sources": ordered[:6],
                "note": None,
            }
        # Fall through to keyless heuristic if LLM failed
        fallback = _heuristic_verify(text, sources)
        fallback["note"] = f"AI verifier unavailable ({llm_error}); used headline matching."
        return fallback

    result = _heuristic_verify(text, sources)
    if retrieval_errors and not sources:
        result["note"] = "Live search sources could not be reached right now."
    elif result["method"] == "headline_match":
        result["note"] = "Keyless mode using live Google News RSS. Set GEMINI_API_KEY or OPENAI_API_KEY for deeper AI verification."
    else:
        result["note"] = None
    return result
