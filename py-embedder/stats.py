"""
Estatísticas de um canal a partir das transcrições (data/channels/<canal>/transcripts/*.json).

Datas: usa a data exata de video-info.json (preenchida sob demanda pela API) e, na falta dela,
a data aproximada de metadata.json ("há 3 anos"). A resposta informa quantas datas são exatas.
"""
import json
import math
import re
import unicodedata
from bisect import bisect_right
from collections import Counter, defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np

from topics import STOP_WORDS, TOKEN_PATTERN

_channel_cache: dict[str, dict] = {}

# Muletas e palavras genéricas de fala que dominariam a lista de "mais faladas" sem dizer nada do canal
EXTRA_STOP_WORDS = set("""
são dois duas três veio vem vou entendeu entende negócio negocio gente então aqui ali lá ver tipo tá tô né pô
coisa coisas assim muito muita pouco bom boa bem mal agora hoje ainda sempre nunca mesmo mesma outro outra
porque pois cara vamos vai vão fica ficou ficar olha sabe acho achei legal tudo nada todo toda quer queria
aí daí ué opa oi olá tchau obrigado obrigada gostei vez vezes dia dias ano anos hora horas minuto minutos
primeiro primeira segundo segunda parece pra pro com sem mais menos meio bastante demais
""".split())
_TAGS = re.compile(r"\[[^\]]*\]|\([^)]*\)|>>")


def fold(text: str) -> str:
    """Minúsculas e sem acento, preservando o comprimento (os índices continuam valendo no texto original)."""
    return "".join(unicodedata.normalize("NFD", c.lower())[0] if c.strip() else c for c in text)


def _parse_date(value) -> datetime | None:
    if not value:
        return None
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00")).astimezone(timezone.utc)
    except ValueError:
        return None


def _parse_views(text: str | None) -> int | None:
    """'199 mil visualizações' / '1,2 mi de visualizações' / '850 visualizações' → número."""
    if not text:
        return None
    m = re.search(r"([\d.,]+)\s*(mil|mi|bi)?", text)
    if not m:
        return None
    number = float(m.group(1).replace(".", "").replace(",", "."))
    return int(number * {"mil": 1e3, "mi": 1e6, "bi": 1e9}.get(m.group(2) or "", 1))


def _transcript_files(directory: Path) -> list[Path]:
    """Transcrições em .json.gz (atual) ou .json (antigo); se houver as duas, vale a comprimida."""
    if not directory.exists():
        return []
    files = {f.name.split(".")[0]: f for f in directory.glob("*.json")}
    files.update({f.name.split(".")[0]: f for f in directory.glob("*.json.gz")})
    return list(files.values())


def _read_transcript(file: Path) -> dict:
    import gzip

    if file.suffix == ".gz":
        with gzip.open(file, "rt", encoding="utf-8") as f:
            return json.load(f)
    return json.loads(file.read_text(encoding="utf-8"))


def load_channel(base: Path) -> dict:
    """Vídeos (ordem, data, duração, views, fonte) e o texto de cada vídeo com o mapa texto → tempo."""
    transcripts_dir = base / "transcripts"
    info_file = base / "video-info.json"
    signature = (
        len(_transcript_files(transcripts_dir)),
        info_file.stat().st_mtime if info_file.exists() else 0,
        (base / "metadata.json").stat().st_mtime if (base / "metadata.json").exists() else 0,
    )
    cached = _channel_cache.get(str(base))
    if cached and cached["signature"] == signature:
        return cached

    meta = json.loads((base / "metadata.json").read_text(encoding="utf-8")).get("videos", [])
    info = json.loads(info_file.read_text(encoding="utf-8")) if info_file.exists() else {}

    videos = {}
    for order, v in enumerate(meta):
        details = info.get(v["id"], {})
        exact = _parse_date(details.get("publishDate"))
        videos[v["id"]] = {
            "id": v["id"],
            "title": details.get("title") or v.get("title", ""),
            "order": order,
            "date": exact or _parse_date(v.get("publishedAt")),
            "exactDate": exact is not None,
            "duration": details.get("durationSeconds") or 0,
            "views": details.get("viewCount") if details.get("viewCount") is not None else _parse_views(v.get("viewsText")),
            "indexed": False,
        }

    texts = {}
    for file in _transcript_files(transcripts_dir):
        data = _read_transcript(file)
        vid = data.get("videoId") or file.name.split(".")[0]
        segments = data.get("segments") or []
        parts, offsets, starts = [], [], []
        cursor = 0
        for seg in segments:
            # Sem marcações da transcrição ([Música], (risos), >> troca de fala)
            text = re.sub(r"\s+", " ", _TAGS.sub(" ", str(seg.get("text", "")))).strip()
            if not text:
                continue
            offsets.append(cursor)
            starts.append(seg.get("startMs", 0) / 1000)
            parts.append(text)
            cursor += len(text) + 1
        full = " ".join(parts)
        video = videos.setdefault(
            vid, {"id": vid, "title": data.get("title", vid), "order": len(videos), "date": _parse_date(data.get("publishedAt")),
                  "exactDate": False, "duration": 0, "views": None, "indexed": False}
        )
        video["indexed"] = True
        video["source"] = data.get("source", "captions")
        video["words"] = len(full.split())
        if not video["duration"] and segments:
            last = segments[-1]
            video["duration"] = (last.get("startMs", 0) + last.get("durationMs", 0)) / 1000
        texts[vid] = {"text": full, "folded": fold(full), "offsets": offsets, "starts": starts}

    result = {"signature": signature, "videos": videos, "texts": texts}
    _channel_cache[str(base)] = result
    return result


def _bucket(date: datetime | None, granularity: str) -> str | None:
    if not date:
        return None
    if granularity == "year":
        return f"{date.year}"
    if granularity == "quarter":
        return f"{date.year}-T{(date.month - 1) // 3 + 1}"
    return f"{date.year}-{date.month:02d}"


def _bucket_range(dates: list[datetime], granularity: str) -> list[str]:
    """Todos os períodos entre o primeiro e o último vídeo, inclusive os vazios (o eixo do tempo não pula)."""
    if not dates:
        return []
    start, end = min(dates), max(dates)
    if granularity == "year":
        return [str(y) for y in range(start.year, end.year + 1)]
    if granularity == "quarter":
        out, y, q = [], start.year, (start.month - 1) // 3 + 1
        last = (end.year, (end.month - 1) // 3 + 1)
        while (y, q) <= last:
            out.append(f"{y}-T{q}")
            y, q = (y + 1, 1) if q == 4 else (y, q + 1)
        return out
    out, y, m = [], start.year, start.month
    while (y, m) <= (end.year, end.month):
        out.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    return out


def overview(base: Path) -> dict:
    ch = load_channel(base)
    videos = list(ch["videos"].values())
    indexed = [v for v in videos if v["indexed"]]
    dated = [v for v in videos if v["date"]]
    per_month = Counter(_bucket(v["date"], "month") for v in dated)
    months = _bucket_range([v["date"] for v in dated], "month")
    return {
        "videos": len(videos),
        "indexedVideos": len(indexed),
        "hours": round(sum(v["duration"] for v in indexed) / 3600, 1),
        "words": sum(v.get("words", 0) for v in indexed),
        "whisperVideos": sum(1 for v in indexed if v.get("source") == "whisper"),
        "avgMinutes": round(np.mean([v["duration"] for v in indexed if v["duration"]]) / 60, 1) if indexed else 0,
        "exactDates": sum(1 for v in videos if v["exactDate"]),
        "firstDate": min((v["date"] for v in dated), default=None),
        "lastDate": max((v["date"] for v in dated), default=None),
        "perMonth": [{"period": m, "videos": per_month.get(m, 0)} for m in months],
    }


_matrix_cache: dict[str, dict] = {}
POSITION_BINS = 20  # faixas de 5% do vídeo no gráfico "em que parte dos vídeos aparece"


def _word_matrix(base: Path) -> dict:
    """Contagem de uni e bigramas por vídeo (sem palavras vazias), refeita só quando o canal muda."""
    from sklearn.feature_extraction.text import CountVectorizer

    ch = load_channel(base)
    cached = _matrix_cache.get(str(base))
    if cached and cached["signature"] == ch["signature"]:
        return cached
    ids = list(ch["texts"])
    # Minúsculas, mas com acento: os termos aparecem como são escritos ("negócio", não "negocio")
    docs = [ch["texts"][vid]["text"].lower() for vid in ids]
    stop = STOP_WORDS | EXTRA_STOP_WORDS
    stop = stop | {fold(w) for w in stop}
    vectorizer = CountVectorizer(token_pattern=TOKEN_PATTERN, ngram_range=(1, 2), stop_words=list(stop), min_df=3, lowercase=False)
    X = vectorizer.fit_transform(docs).tocsr() if docs else None
    result = {
        "signature": ch["signature"],
        "ids": ids,
        "X": X,
        "vocab": np.array(vectorizer.get_feature_names_out()) if docs else np.array([]),
    }
    _matrix_cache[str(base)] = result
    return result


def words(base: Path, top: int = 30) -> dict:
    """Mais faladas no canal todo (uni e bigramas sem palavras vazias)."""
    m = _word_matrix(base)
    if m["X"] is None:
        return {"top": []}
    X, vocab = m["X"], m["vocab"]
    totals = np.asarray(X.sum(axis=0)).ravel()
    doc_freq = np.asarray((X > 0).sum(axis=0)).ravel()
    top_terms = []
    for idx in np.argsort(-totals):
        term = vocab[idx]
        # Bigrama que só repete uma palavra ("panetone panetone") não acrescenta
        if " " in term and len(set(term.split())) == 1:
            continue
        top_terms.append({"term": term, "count": int(totals[idx]), "videos": int(doc_freq[idx])})
        if len(top_terms) == top:
            break
    return {"top": top_terms}


def trending(base: Path, days: int, limit: int = 20) -> dict:
    """
    Em alta: termos mais frequentes (por palavra falada) nos vídeos dos últimos `days` dias do que antes deles.
    As exigências mínimas acompanham quantos vídeos caem na janela (uma semana pode ter só 2 ou 3).
    """
    ch = load_channel(base)
    m = _word_matrix(base)
    now = datetime.now(timezone.utc)
    recent_from = now - timedelta(days=days)
    empty = {"trending": [], "days": days, "recentFrom": recent_from, "recentVideos": 0}
    if m["X"] is None:
        return empty
    ids, X, vocab = m["ids"], m["X"], m["vocab"]
    dates = [ch["videos"][vid]["date"] for vid in ids]
    recent = np.array([bool(d and d >= recent_from) for d in dates])
    n_recent = int(recent.sum())
    empty["recentVideos"] = n_recent
    if n_recent == 0 or n_recent >= len(ids) - 3:
        return empty

    recent_counts = np.asarray(X[recent].sum(axis=0)).ravel()
    past_counts = np.asarray(X[~recent].sum(axis=0)).ravel()
    recent_videos = np.asarray((X[recent] > 0).sum(axis=0)).ravel()
    words_recent = sum(ch["videos"][vid].get("words", 0) for vid, r in zip(ids, recent) if r) or 1
    words_past = sum(ch["videos"][vid].get("words", 0) for vid, r in zip(ids, recent) if not r) or 1
    rate_recent = recent_counts / words_recent * 1e5
    rate_past = past_counts / words_past * 1e5
    score = np.log((rate_recent + 1) / (rate_past + 1))

    min_videos = max(1, min(4, math.ceil(n_recent * 0.3)))
    min_count = max(3, min(12, n_recent * 2))
    eligible = (recent_counts >= min_count) & (recent_videos >= min_videos)
    items = []
    for idx in np.argsort(-score):
        if not eligible[idx] or score[idx] <= 0.4:
            continue
        term = vocab[idx]
        if " " in term and len(set(term.split())) == 1:
            continue
        items.append({
            "term": term,
            "recentCount": int(recent_counts[idx]),
            "recentVideos": int(recent_videos[idx]),
            "pastCount": int(past_counts[idx]),
            # Quantas vezes mais frequente (por palavra falada) na janela do que antes dela
            "growth": round(float((rate_recent[idx] + 1) / (rate_past[idx] + 1)), 1),
        })
        if len(items) == limit:
            break
    return {**empty, "trending": items}


def _term_pattern(query: str) -> re.Pattern | None:
    words_ = [w for w in re.findall(r"\w+", fold(query)) if len(w) >= 2]
    if not words_:
        return None
    # Casa pela raiz: "panetone" pega "panetones"; palavras em sequência podem ter espaço entre elas
    stems = [w[: len(w) - min(2, len(w) - 5)] if len(w) > 5 else w for w in words_]
    return re.compile(r"\b" + r"\W+".join(re.escape(s) + r"\w*" for s in stems))


def term_timeline(base: Path, query: str, granularity: str, semantic_hits=None) -> dict:
    """
    Quando um termo foi dito. `semantic_hits` (modo assunto) é uma lista de (videoId, segundos, trecho, score);
    sem ele, conta a palavra exata nas transcrições.
    """
    ch = load_channel(base)
    moments = []
    if semantic_hits is not None:
        for vid, t, snippet, score in semantic_hits:
            if vid in ch["videos"]:
                moments.append({"videoId": vid, "t": t, "snippet": snippet, "score": score})
    else:
        pattern = _term_pattern(query)
        if pattern is None:
            return {"query": query, "total": 0, "buckets": [], "moments": [], "positions": [0] * POSITION_BINS}
        for vid, data in ch["texts"].items():
            for m in pattern.finditer(data["folded"]):
                seg = max(0, bisect_right(data["offsets"], m.start()) - 1)
                a, b = max(0, m.start() - 70), min(len(data["text"]), m.end() + 70)
                moments.append({
                    "videoId": vid,
                    "t": round(data["starts"][seg] if data["starts"] else 0, 1),
                    "snippet": ("…" if a else "") + data["text"][a:b] + ("…" if b < len(data["text"]) else ""),
                    "match": [m.start() - a + (1 if a else 0), m.end() - a + (1 if a else 0)],
                })

    # Na lista, menções seguidas no mesmo vídeo (até 20 s de distância) viram um momento só, com a contagem
    mentions_total = len(moments)
    grouped = []
    for mo in sorted(moments, key=lambda m: (m["videoId"], m["t"])):
        last = grouped[-1] if grouped else None
        if last and last["videoId"] == mo["videoId"] and mo["t"] - last["tEnd"] <= 20:
            last["count"] += 1
            last["tEnd"] = mo["t"]
            continue
        grouped.append({**mo, "count": 1, "tEnd": mo["t"]})

    videos = ch["videos"]
    for mo in moments + grouped:
        v = videos[mo["videoId"]]
        mo["title"] = v["title"]
        mo["date"] = v["date"]
        mo["period"] = _bucket(v["date"], granularity)
    by_date = lambda mo: (mo["date"] or datetime.min.replace(tzinfo=timezone.utc), mo["t"])
    moments.sort(key=by_date)
    grouped.sort(key=by_date)

    indexed_dates = [v["date"] for v in videos.values() if v["indexed"] and v["date"]]
    periods = _bucket_range(indexed_dates + [mo["date"] for mo in moments if mo["date"]], granularity)
    mentions = Counter(mo["period"] for mo in moments)
    videos_with = defaultdict(set)
    for mo in moments:
        videos_with[mo["period"]].add(mo["videoId"])
    videos_in_period = Counter(_bucket(v["date"], granularity) for v in videos.values() if v["indexed"])

    positions = [0] * POSITION_BINS
    for mo in moments:
        duration = videos[mo["videoId"]]["duration"]
        if duration:
            positions[min(POSITION_BINS - 1, int(mo["t"] / duration * POSITION_BINS))] += 1

    return {
        "query": query,
        "total": mentions_total,
        "videos": len({mo["videoId"] for mo in moments}),
        "buckets": [
            {
                "period": p,
                "mentions": mentions.get(p, 0),
                "videosWith": len(videos_with.get(p, ())),
                "videosTotal": videos_in_period.get(p, 0),
            }
            for p in periods
        ],
        "first": moments[0] if moments else None,
        "last": moments[-1] if moments else None,
        "positions": positions,
        "moments": grouped[:1500],
    }


def _cut_tree(topics: dict, k: int) -> list[int]:
    """Corta a árvore de temas em k nós (divide sempre o mais heterogêneo); k >= folhas devolve as folhas."""
    nodes = topics["nodes"]
    cut = [topics["root"]]
    while len(cut) < k:
        splittable = [n for n in cut if nodes[n]["children"]]
        if not splittable:
            break
        node = max(splittable, key=lambda n: nodes[n]["height"])
        cut.remove(node)
        cut.extend(nodes[node]["children"])
    return cut


def _counts_by_period(base: Path, topics: dict, cut: list[int], granularity: str):
    nodes = topics["nodes"]
    leaf_to_cluster = {}
    for ci, node in enumerate(cut):
        stack = [node]
        while stack:
            n = stack.pop()
            if nodes[n]["children"]:
                stack.extend(nodes[n]["children"])
            else:
                leaf_to_cluster[n] = ci
    ch = load_channel(base)
    counts = defaultdict(Counter)
    dates = []
    for vid, hist in (topics.get("videoLeaves") or {}).items():
        video = ch["videos"].get(vid)
        period = _bucket(video["date"], granularity) if video else None
        if not period:
            continue
        dates.append(video["date"])
        for leaf, n in hist:
            counts[period][leaf_to_cluster.get(leaf, -1)] += n
    return counts, _bucket_range(dates, granularity)


def topics_over_time(base: Path, k: int, granularity: str, top_n: int = 7) -> dict:
    """Os maiores temas (corte da árvore em k) e a parcela de cada um nos trechos de cada período."""
    topics = json.loads((base / "topics.json").read_text(encoding="utf-8"))
    nodes = topics["nodes"]
    cut = _cut_tree(topics, k)
    counts, periods = _counts_by_period(base, topics, cut, granularity)
    totals = Counter()
    for c in counts.values():
        totals.update(c)
    main = [ci for ci, _ in totals.most_common() if ci >= 0][:top_n]
    series = [{"id": int(cut[ci]), "keywords": nodes[cut[ci]]["keywords"][:3]} for ci in main]
    rows = []
    for p in periods:
        c = counts.get(p, Counter())
        total = sum(c.values())
        shares = [round(c.get(ci, 0) / total, 4) if total else 0 for ci in main]
        rows.append({"period": p, "chunks": total, "shares": shares, "other": round(1 - sum(shares), 4) if total else 0})
    return {"series": series, "rows": rows}


def passing_topics(base: Path, detail: int, limit: int, granularity: str = "quarter", rank: str = "concentration") -> dict:
    """
    Assuntos passageiros: subtemas bem específicos (corte fino da árvore, até as folhas) cuja parcela,
    por trimestre e suavizada, se concentra numa época. Um assunto de uma época é pequeno perto do canal
    inteiro, por isso só aparece com temas específicos.
    """
    topics = json.loads((base / "topics.json").read_text(encoding="utf-8"))
    nodes = topics["nodes"]
    cut = _cut_tree(topics, detail)
    counts, periods = _counts_by_period(base, topics, cut, granularity)
    if not periods:
        return {"periods": [], "series": [], "detail": len(cut), "maxDetail": int(topics["leaves"])}
    period_totals = np.array([sum(counts.get(p, Counter()).values()) for p in periods], dtype=float)
    # Períodos com pouco conteúdo (começo do canal, pausas) inflam qualquer parcela: ficam de fora do cálculo
    nonzero = np.sort(period_totals[period_totals > 0])
    floor = 15.0 if granularity == "month" else 40.0
    min_volume = max(floor, 0.3 * nonzero[len(nonzero) // 2]) if len(nonzero) else floor
    valid = period_totals >= min_volume
    grand_total = period_totals.sum() or 1.0

    def smooth(values: np.ndarray) -> np.ndarray:
        # Média móvel de 3 trimestres, ponderada pelo volume (trimestre fraco pesa menos)
        out = np.zeros_like(values)
        for i in range(len(values)):
            lo, hi = max(0, i - 1), min(len(values), i + 2)
            w = period_totals[lo:hi] * valid[lo:hi]
            out[i] = (values[lo:hi] * w).sum() / w.sum() if w.sum() else 0
        return out

    candidates = []
    for ci in range(len(cut)):
        raw = np.array([counts.get(p, Counter()).get(ci, 0) for p in periods], dtype=float)
        total = raw.sum()
        if total < max(8, grand_total * 0.0015) or not nodes[cut[ci]]["keywords"]:
            continue
        shares = np.divide(raw, period_totals, out=np.zeros_like(raw), where=period_totals > 0)
        # Trimestres fracos ficam com o valor estimado pelos vizinhos (a suavização já os ignora);
        # zerá-los criaria vales falsos. O pico só vale em trimestre com volume.
        curve = smooth(shares)
        peak_i = int(np.argmax(np.where(valid, curve, -1)))
        peak = float(curve[peak_i])
        if peak < 0.01:
            continue
        # Critério de escolha:
        # - concentration: pico ÷ parcela média no canal (assuntos "de uma época")
        # - peak: a maior parcela alcançada num período (quem mais dominou algum momento)
        # - volume: o total falado (os mais falados, para ver o sobe e desce deles)
        if rank == "peak":
            score = peak
        elif rank == "volume":
            score = float(total)
        else:
            score = peak / (total / grand_total)
        candidates.append((score, ci, peak_i, peak, curve))
    candidates.sort(key=lambda c: -c[0])
    chosen = sorted(candidates[:limit], key=lambda c: c[2])  # em ordem cronológica do pico
    return {
        "periods": periods,
        # Quantos assuntos o canal foi dividido de fato (limitado pelo nº de micro-temas da árvore)
        "detail": len(cut),
        "maxDetail": int(topics["leaves"]),
        "series": [
            {
                "id": int(cut[ci]),
                "keywords": nodes[cut[ci]]["keywords"][:3],
                "peak": periods[peak_i],
                "peakShare": round(peak, 4),
                "values": [round(float(v), 4) for v in curve],
            }
            for _, ci, peak_i, peak, curve in chosen
        ],
    }


def jsonable(obj):
    """datetime → ISO para a resposta JSON."""
    if isinstance(obj, dict):
        return {k: jsonable(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [jsonable(v) for v in obj]
    if isinstance(obj, datetime):
        return obj.isoformat()
    if isinstance(obj, float) and (math.isnan(obj) or math.isinf(obj)):
        return None
    return obj
