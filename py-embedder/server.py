import torch
from fastapi import FastAPI
from pydantic import BaseModel
from sentence_transformers import SentenceTransformer

from text_norm import normalize_for_embedding

device = 'cuda' if torch.cuda.is_available() else 'cpu'
device_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'

print(f"Iniciando PyEmbedder no dispositivo: {device} ({device_name})")
model = SentenceTransformer('BAAI/bge-m3', device=device)

if device == 'cuda':
    model = model.half()

app = FastAPI(title="yousaid GPU Embedder")

class EmbedRequest(BaseModel):
    texts: list[str]

class Project3DRequest(BaseModel):
    channel: str
    text: str = ""
    vector: list[float] | None = None

# Espaço 3D dos trechos de cada canal (data/channels/<canal>/)
SPACE_JSON = "vector_space_3d.json"
# O modelo UMAP não é guardado (ocupava mais que o resto do canal: guarda cópia de todos os vetores).
# Pontos novos são posicionados pelos vizinhos mais próximos já no espaço, que é o que o transform do UMAP faz.
LEGACY_UMAP_PKL = "umap_model.pkl"
KNN_PROJECT_K = 10

_space_cache: dict = {}


def _space_coords(clean: str):
    """id -> (x, y, z) dos pontos do espaço 3D do canal, relido só quando o arquivo muda."""
    import json

    path = Path(f"data/channels/{clean}") / SPACE_JSON
    if not path.exists():
        return None
    mtime = path.stat().st_mtime
    cached = _space_cache.get(clean)
    if cached and cached[0] == mtime:
        return cached[1]
    space = json.loads(path.read_text(encoding="utf-8"))
    coords = {p["id"]: (p["x"], p["y"], p["z"]) for p in space["points"]}
    _space_cache[clean] = (mtime, coords)
    return coords


def _knn_project(tbl, vectors, coords_by_id: dict):
    """
    Posição 3D de cada vetor: mediana (por eixo) dos 10 vizinhos mais parecidos que já estão no espaço.
    Medido deixando pontos conhecidos de fora: erro típico 6,8 contra 7,6 do transform do UMAP (espaço de 160).
    """
    import numpy as np

    out = []
    for v in vectors:
        rows = (
            tbl.search(np.asarray(v, dtype=np.float32))
            .distance_type("cosine")
            .select(["id"])
            .limit(KNN_PROJECT_K * 3)
            .to_list()
        )
        near = [coords_by_id[r["id"]] for r in rows if r["id"] in coords_by_id][:KNN_PROJECT_K]
        out.append(tuple(np.median(np.array(near, dtype=np.float64), axis=0)) if near else (0.0, 0.0, 0.0))
    return out

# Espaço 3D de cada canal em memória para a sincronização incremental: o JSON (dezenas de MB em canais
# grandes) e a matriz dos vetores dos pontos já no espaço, na GPU. Sem isso cada vídeo novo relia o JSON e
# fazia uma busca completa na tabela por trecho (na CPU, ~140 por live).
_space_index: dict[str, dict] = {}


def _space_entry(clean: str, json_path: Path, tbl):
    """Espaço + matriz dos vetores dos seus pontos (mesma ordem), relidos só quando o arquivo mudou por fora."""
    import numpy as np

    mtime = json_path.stat().st_mtime
    entry = _space_index.get(clean)
    if entry and entry["mtime"] == mtime:
        return entry
    space = json.loads(json_path.read_text(encoding="utf-8"))
    ids = [p["id"] for p in space["points"]]
    data = tbl.search().select(["id", "vector"]).limit(tbl.count_rows() + 1).to_arrow()
    row_of = {cid: i for i, cid in enumerate(data.column("id").to_pylist())}
    vectors = data.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
    vectors = vectors.reshape(data.num_rows, -1).astype(np.float32)
    keep = [i for i, cid in enumerate(ids) if cid in row_of]
    dtype = torch.float16 if device == "cuda" else torch.float32
    entry = {
        "mtime": mtime,
        "space": space,
        "known": set(ids),
        "coords": np.array([[space["points"][i][k] for k in ("x", "y", "z")] for i in keep], dtype=np.float32),
        "mat": torch.from_numpy(vectors[[row_of[ids[i]] for i in keep]]).to(device, dtype=dtype),
    }
    _space_index[clean] = entry
    return entry


def _knn_project_batch(entry: dict, vectors):
    """Posição 3D de cada vetor: mediana dos 10 vizinhos mais parecidos já no espaço, todos de uma vez na GPU."""
    import numpy as np

    mat = entry["mat"]
    if mat.shape[0] == 0:
        return np.zeros((len(vectors), 3), dtype=np.float32)
    k = min(KNN_PROJECT_K, mat.shape[0])
    q = torch.from_numpy(np.asarray(vectors, dtype=np.float32)).to(device, dtype=mat.dtype)
    top = []
    with torch.inference_mode():
        for start in range(0, q.shape[0], 512):
            top.append((q[start : start + 512] @ mat.T).topk(k, dim=1).indices.cpu().numpy())
    return np.median(entry["coords"][np.concatenate(top)], axis=1)


@app.get("/health")
def health():
    return {
        "status": "ok",
        "device": device,
        "device_name": device_name
    }

@app.post("/embed")
def embed(req: EmbedRequest):
    if not req.texts:
        return {"embeddings": []}

    with torch.inference_mode():
        embeddings = model.encode(
            [normalize_for_embedding(t) for t in req.texts],
            normalize_embeddings=True,
            batch_size=32,
            show_progress_bar=False
        )

    return {"embeddings": embeddings.tolist()}

# ---------------------------------------------------------------------------
# Reranker: reordena candidatos lendo pergunta e trecho juntos (mais preciso que só o vetor)
# ---------------------------------------------------------------------------
import os as _os
import threading as _threading

# Multilíngue (2,3 GB). Alternativa leve: "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1" (~470 MB, menos preciso).
RERANK_MODEL = _os.environ.get("RERANK_MODEL", "BAAI/bge-reranker-v2-m3")
_reranker = None
_reranker_lock = _threading.Lock()


def get_reranker():
    global _reranker
    with _reranker_lock:
        if _reranker is None:
            from sentence_transformers import CrossEncoder
            _reranker = CrossEncoder(RERANK_MODEL, device=device, max_length=512)
            if device == "cuda":
                _reranker.model.half()
        return _reranker


# Carrega em segundo plano para a primeira pergunta não esperar o modelo
_threading.Thread(target=lambda: get_reranker(), daemon=True).start()


def release_reranker():
    """Descarrega o reranker da GPU (volta sozinho na próxima pergunta). Usado quando o Whisper precisa da VRAM."""
    global _reranker
    with _reranker_lock:
        if _reranker is not None:
            _reranker = None
            print("Reranker descarregado para liberar VRAM para o Whisper.")
    if device == "cuda":
        torch.cuda.empty_cache()


class RerankRequest(BaseModel):
    query: str
    texts: list[str]


@app.post("/rerank")
def rerank(req: RerankRequest):
    if not req.texts:
        return {"scores": []}
    reranker = get_reranker()
    # Emoji cortado ao meio vira surrogate solto, que o tokenizador rejeita
    texts = [t.encode("utf-8", "replace").decode("utf-8") for t in req.texts]
    query = req.query.encode("utf-8", "replace").decode("utf-8")
    with torch.inference_mode():
        scores = reranker.predict(
            [(query, t) for t in texts],
            batch_size=16,
            show_progress_bar=False,
            activation_fn=torch.nn.Sigmoid(),
        )
    return {"scores": [round(float(s), 5) for s in scores]}


@app.post("/project-3d")
def project_3d(req: Project3DRequest):
    import lancedb
    import numpy as np

    clean = req.channel.replace("@", "")
    coords = _space_coords(clean)
    if not coords:
        return {"error": "Espaço 3D ainda não existe para o canal"}

    if req.vector is not None:
        v = np.array(req.vector, dtype=np.float32)
    elif req.text:
        with torch.inference_mode():
            v = model.encode([normalize_for_embedding(req.text)], normalize_embeddings=True, show_progress_bar=False)[0]
    else:
        return {"error": "Provide text or vector"}

    tbl = lancedb.connect(f"data/channels/{clean}/lancedb").open_table("knowledge")
    x, y, z = _knn_project(tbl, [v], coords)[0]
    return {"x": round(float(x), 2), "y": round(float(y), 2), "z": round(float(z), 2)}

# ---------------------------------------------------------------------------
# Transcrição de áudio (fallback para vídeos sem legenda no YouTube)
# ---------------------------------------------------------------------------
import ctypes
import json
import queue
import os
import site
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

# O faster-whisper (CTranslate2) é compilado para CUDA 12, enquanto o PyTorch usa CUDA 13.
# Pré-carrega o cuBLAS 12 do venv para não depender de LD_LIBRARY_PATH.
for _lib in ("libcublasLt.so.12", "libcublas.so.12"):
    for _sp in site.getsitepackages():
        _path = os.path.join(_sp, "nvidia", "cublas", "lib", _lib)
        if os.path.exists(_path):
            ctypes.CDLL(_path, mode=ctypes.RTLD_GLOBAL)
            break

WHISPER_MODEL = "large-v3-turbo"
WHISPER_IDLE_UNLOAD_S = 300
EMIT_INTERVAL_S = 1.5  # agrupa trechos para não inundar o SSE da interface
AUDIO_CACHE = Path(tempfile.gettempdir()) / "yk-audio-cache"
AUDIO_CACHE.mkdir(exist_ok=True)

_asr = None
_asr_lock = threading.Lock()
_unload_timer: threading.Timer | None = None
_downloads: dict[str, threading.Event] = {}
_downloads_lock = threading.Lock()


class TranscribeRequest(BaseModel):
    videoId: str
    language: str = "pt"


class PrefetchRequest(BaseModel):
    videoId: str


def _get_asr():
    global _asr
    if _asr is None:
        from faster_whisper import WhisperModel
        print(f"Carregando faster-whisper {WHISPER_MODEL}...")
        _asr = WhisperModel(
            WHISPER_MODEL,
            device=device,
            compute_type="float16" if device == "cuda" else "int8",
        )
    return _asr


def _unload_asr():
    # Libera a VRAM quando o Whisper fica ocioso; o bge-m3 continua carregado
    global _asr
    with _asr_lock:
        _asr = None
    print("Whisper descarregado por inatividade.")


def _schedule_unload():
    global _unload_timer
    if _unload_timer:
        _unload_timer.cancel()
    _unload_timer = threading.Timer(WHISPER_IDLE_UNLOAD_S, _unload_asr)
    _unload_timer.daemon = True
    _unload_timer.start()


def _cached_audio(video_id: str) -> Path | None:
    files = [f for f in AUDIO_CACHE.glob(f"{video_id}.*") if not f.name.endswith(".part")]
    return files[0] if files else None


# Poucos downloads ao mesmo tempo: muitos em paralelo fazem o YouTube bloquear o IP (429 / "not a bot")
_download_slots = threading.Semaphore(2)
# "Sign in to confirm your age" (restrição de idade) não é bloqueio: não pode cair aqui
_RATE_LIMIT = ("http error 429", "too many requests", "not a bot")


def _download_audio(video_id: str) -> Path:
    cmd = [
        sys.executable, "-m", "yt_dlp",
        "--quiet", "--no-warnings", "--no-playlist",
        "--retries", "5", "--fragment-retries", "5",
        "--js-runtimes", "node",
        "-f", "bestaudio/best",
        "-o", str(AUDIO_CACHE / "%(id)s.%(ext)s"),
    ]
    # Opcional: cookies de um navegador logado (ex.: YTDLP_COOKIES_FROM_BROWSER=firefox) para passar do bloqueio
    if os.environ.get("YTDLP_COOKIES_FROM_BROWSER"):
        cmd += ["--cookies-from-browser", os.environ["YTDLP_COOKIES_FROM_BROWSER"]]
    cmd.append(f"https://www.youtube.com/watch?v={video_id}")
    # O YouTube devolve 403 de forma intermitente; uma nova tentativa costuma resolver
    last_error = ""
    with _download_slots:
        for attempt in range(3):
            result = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
            audio = _cached_audio(video_id)
            if result.returncode == 0 and audio:
                return audio
            errors = [l for l in result.stderr.splitlines() if l.startswith("ERROR")]
            last_error = (errors[-1] if errors else result.stderr.strip()[-300:]) or "nenhum arquivo gerado"
            # Bloqueio por excesso de pedidos: insistir só piora; quem chamou espera e tenta depois
            if any(k in result.stderr.lower() for k in _RATE_LIMIT):
                raise RuntimeError(f"RATE_LIMIT: {last_error}")
            time.sleep(2 + attempt * 3)
    raise RuntimeError(f"yt-dlp falhou: {last_error}")


def _ensure_audio(video_id: str) -> Path:
    """Baixa o áudio uma única vez; se um prefetch já está baixando, espera por ele."""
    with _downloads_lock:
        audio = _cached_audio(video_id)
        if audio:
            return audio
        event = _downloads.get(video_id)
        owner = event is None
        if owner:
            event = _downloads[video_id] = threading.Event()
    if not owner:
        event.wait(timeout=900)
        audio = _cached_audio(video_id)
        if audio:
            return audio
        # O prefetch falhou: tenta de novo por conta própria
        return _download_audio(video_id)
    try:
        return _download_audio(video_id)
    finally:
        with _downloads_lock:
            _downloads.pop(video_id, None)
        event.set()


@app.post("/prefetch")
def prefetch(req: PrefetchRequest):
    """Começa a baixar o áudio em segundo plano, enquanto outro vídeo é transcrito."""
    if _cached_audio(req.videoId) or req.videoId in _downloads:
        return {"status": "ready" if _cached_audio(req.videoId) else "downloading"}

    def run():
        try:
            _ensure_audio(req.videoId)
        except Exception as e:
            print(f"Prefetch de {req.videoId} falhou: {e}")

    threading.Thread(target=run, daemon=True).start()
    return {"status": "started"}


def _ndjson(obj) -> str:
    return json.dumps(obj, ensure_ascii=False) + "\n"


def _transcribe_worker(req: TranscribeRequest, events: "queue.Queue[dict | None]", cancel: threading.Event):
    """
    Roda numa thread própria: o lock da GPU fica só com quem está de fato transcrevendo.
    (Antes o lock ficava preso no gerador da resposta; se o cliente caía, nunca era liberado.)
    """
    started = time.time()
    try:
        audio_path = _ensure_audio(req.videoId)
    except Exception as e:
        events.put({"type": "error", "error": str(e)})
        events.put(None)
        return
    download_s = time.time() - started

    count = 0
    emitted = False

    def run_once():
        nonlocal count, emitted
        with _asr_lock:
            model = _get_asr()
            segments_iter, info = model.transcribe(
                str(audio_path),
                language=req.language,
                beam_size=1,
                vad_filter=True,
                condition_on_previous_text=False,
            )
            pending, last_emit = [], time.time()
            for seg in segments_iter:
                if cancel.is_set():
                    print(f"Transcrição de {req.videoId} cancelada (cliente desconectou).")
                    return False
                if not emitted:
                    events.put({"type": "meta", "durationSec": round(info.duration, 1), "downloadSeconds": round(download_s, 1)})
                    emitted = True
                text = seg.text.strip()
                if text:
                    pending.append({
                        "text": text,
                        "startMs": int(seg.start * 1000),
                        "durationMs": max(0, int((seg.end - seg.start) * 1000)),
                    })
                if pending and time.time() - last_emit >= EMIT_INTERVAL_S:
                    count += len(pending)
                    events.put({"type": "segments", "segments": pending, "processedSec": round(seg.end, 1)})
                    pending, last_emit = [], time.time()
            count += len(pending)
            events.put({"type": "segments", "segments": pending, "processedSec": round(info.duration, 1)})
            return True

    try:
        # O PyTorch guarda VRAM já liberada em cache; o Whisper (CTranslate2) não enxerga essa memória
        if device == "cuda":
            torch.cuda.empty_cache()
        try:
            finished = run_once()
        except Exception as e:
            # Sem VRAM (bge-m3 + reranker + outros apps): tira o reranker da GPU e tenta de novo,
            # desde que nada tenha sido enviado ainda (senão repetiria falas)
            if "out of memory" not in str(e).lower() or emitted:
                raise
            global _asr
            with _asr_lock:
                _asr = None
            release_reranker()
            finished = run_once()
        if not finished:
            return
        audio_path.unlink(missing_ok=True)
        events.put({"type": "done", "segmentsCount": count, "model": WHISPER_MODEL, "totalSeconds": round(time.time() - started, 1)})
    except Exception as e:
        events.put({"type": "error", "error": f"Whisper falhou: {e}"})
    finally:
        _schedule_unload()
        events.put(None)


@app.post("/transcribe")
def transcribe(req: TranscribeRequest):
    """Transcreve o áudio de um vídeo emitindo NDJSON: meta → segments (contínuo) → done | error."""
    from fastapi.responses import StreamingResponse

    events: "queue.Queue[dict | None]" = queue.Queue()
    cancel = threading.Event()
    threading.Thread(target=_transcribe_worker, args=(req, events, cancel), daemon=True).start()

    def run():
        try:
            while (event := events.get()) is not None:
                yield _ndjson(event)
        finally:
            # Cliente desconectou (ou terminou): avisa a thread para largar a GPU
            cancel.set()

    return StreamingResponse(run(), media_type="application/x-ndjson")


# ---------------------------------------------------------------------------
# Sincronização incremental do espaço unificado (busca + 3D)
# ---------------------------------------------------------------------------
class SpaceSyncRequest(BaseModel):
    channel: str
    # Refaz o mapa do zero mesmo sem o canal ter crescido (ex.: depois de mudar a normalização)
    refit: bool = False


_sync_lock = threading.Lock()


MIN_POINTS_FOR_UMAP = 15


def _refit_growth() -> float:
    """
    Quanto o canal cresce antes de refazer o mapa. Os pontos novos entram pelos vizinhos (mediana), puxando
    para o meio dos grupos; quanto mais tempo sem refazer, mais eles se aglomeram. Na GPU refazer leva
    segundos, então refaz a cada 10%; na CPU (minutos), só a cada 50%.
    """
    import gpu_umap

    return 1.1 if gpu_umap.available() else 1.5


def _space_point(row, x, y, z) -> dict:
    return {
        "id": str(row["id"]),
        "videoId": str(row["videoId"]),
        "videoTitle": str(row["videoTitle"]),
        "startSeconds": int(row["startSeconds"]),
        "endSeconds": int(row["endSeconds"]),
        "text": str(row["text"]),
        "x": round(float(x), 2),
        "y": round(float(y), 2),
        "z": round(float(z), 2),
    }


def _fit_space(base: Path, clean: str, table) -> int:
    """Treina o UMAP 3D com todos os trechos do canal e grava o modelo + pontos."""
    import numpy as np
    import gpu_umap
    from layouts import normalize

    vectors = table.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
    vectors = vectors.reshape(table.num_rows, -1).astype(np.float32)
    n_neighbors = min(25, table.num_rows - 1)
    started = time.time()
    coords = gpu_umap.fit_transform(vectors, n_neighbors, 0.18, random_state=42)
    where = "GPU"
    if coords is None:
        import umap

        coords = umap.UMAP(n_components=3, n_neighbors=n_neighbors, min_dist=0.18, metric="cosine", random_state=42).fit_transform(vectors)
        where = "CPU"
    print(f"Mapa 3D de @{clean}: {table.num_rows} trechos em {time.time() - started:.1f}s ({where})")
    mins = coords.min(axis=0)
    ranges = coords.max(axis=0) - mins
    norm = normalize(coords)
    rows = table.drop_columns(["vector"]).to_pylist()
    points = [_space_point(row, *xyz) for row, xyz in zip(rows, norm)]

    (base / LEGACY_UMAP_PKL).unlink(missing_ok=True)
    space = {
        "count": len(points),
        "fittedCount": len(points),
        "mins": mins.tolist(),
        "ranges": ranges.tolist(),
        "projection_type": "umap_3d",
        "points": points,
    }
    tmp = base / f"{SPACE_JSON}.tmp"
    tmp.write_text(json.dumps(space), encoding="utf-8")
    tmp.replace(base / SPACE_JSON)
    return len(points)


@app.post("/space/sync")
def space_sync(req: SpaceSyncRequest):
    """
    Mantém o espaço 3D em dia com a tabela `knowledge`:
    - canal novo: treina o UMAP 3D;
    - depois: projeta só os trechos que ainda não estão no espaço (transform);
    - quando o canal cresce muito além do treino, retreina o UMAP.
    """
    import lancedb
    import numpy as np

    clean = req.channel.replace("@", "")
    base = Path(f"data/channels/{clean}")
    with _sync_lock:
        db = lancedb.connect(str(base / "lancedb"))
        if "knowledge" not in (getattr(db.list_tables(), "tables", None) or []):
            return {"added": 0, "skipped": "canal sem trechos indexados"}
        tbl = db.open_table("knowledge")
        total = tbl.count_rows()
        if total < MIN_POINTS_FOR_UMAP:
            return {"added": 0, "projected": 0, "total": total, "skipped": "poucos trechos para o 3D"}

        json_path = base / SPACE_JSON
        if not json_path.exists():
            space = None
        elif clean in _space_index and _space_index[clean]["mtime"] == json_path.stat().st_mtime:
            space = _space_index[clean]["space"]
        else:
            space = json.loads(json_path.read_text(encoding="utf-8"))
        fitted = (space or {}).get("fittedCount") or (space or {}).get("count") or 0
        if space is None or req.refit or total >= fitted * _refit_growth():
            _space_index.pop(clean, None)
            count = _fit_space(base, clean, tbl.to_arrow())
            return {"added": count, "refit": True, "projected": count, "total": total}

        entry = _space_entry(clean, json_path, tbl)
        space = entry["space"]
        ids = tbl.search().select(["id"]).limit(total + 1).to_arrow().column("id").to_pylist()
        new_ids = [i for i in ids if i not in entry["known"]]
        if not new_ids:
            return {"added": 0, "total": total}

        quoted = ", ".join("'" + i.replace("'", "''") + "'" for i in new_ids)
        new_rows = tbl.search().where(f"id IN ({quoted})").limit(len(new_ids)).to_arrow()
        vectors = new_rows.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
        vectors = vectors.reshape(new_rows.num_rows, -1).astype(np.float32)
        coords = _knn_project_batch(entry, vectors)
        rows = new_rows.drop_columns(["vector"]).to_pylist()
        space["points"].extend(_space_point(row, *xyz) for row, xyz in zip(rows, coords))
        space["count"] = len(space["points"])
        space["fittedCount"] = fitted
        tmp = json_path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(space), encoding="utf-8")
        tmp.replace(json_path)
        # Os pontos novos entram na matriz e no mapa em memória; o arquivo gravado agora é o que está nela
        entry["known"].update(r["id"] for r in rows)
        entry["coords"] = np.vstack([entry["coords"], np.asarray(coords, dtype=np.float32)])
        entry["mat"] = torch.cat([entry["mat"], torch.from_numpy(vectors).to(device, dtype=entry["mat"].dtype)])
        entry["mtime"] = json_path.stat().st_mtime
        return {"added": len(rows), "projected": len(rows), "total": total}


# ---------------------------------------------------------------------------
# Espaço de vídeos: cada vídeo vira um ponto (média dos vetores dos seus trechos)
# ---------------------------------------------------------------------------
class VideoSpaceSearchRequest(BaseModel):
    channel: str
    text: str
    topK: int = 8


_video_spaces: dict[str, dict] = {}
_video_space_lock = threading.Lock()


def _normalize_3d(coords, mins, ranges):
    return ((coords - mins) / ranges - 0.5) * 160.0


def _get_video_space(channel: str) -> dict:
    """Calcula (ou reaproveita) o espaço de vídeos; recalcula quando o número de trechos muda."""
    import lancedb
    import numpy as np
    import umap

    clean = channel.replace("@", "")
    db = lancedb.connect(f"data/channels/{clean}/lancedb")
    with _video_space_lock:
        if "knowledge" not in (getattr(db.list_tables(), "tables", None) or []):
            return {"signature": 0, "vectors": np.zeros((0, 1024), np.float32), "reducer": None, "points": []}
        tbl = db.open_table("knowledge")
        signature = tbl.count_rows()
        cached = _video_spaces.get(clean)
        if cached and cached["signature"] == signature:
            return cached

        data = tbl.to_arrow()
        vectors = data.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
        vectors = vectors.reshape(data.num_rows, -1).astype(np.float32)
        video_ids = np.array(data.column("videoId").to_pylist())
        titles = data.column("videoTitle").to_pylist()
        texts = data.column("text").to_pylist()
        starts = np.array(data.column("startSeconds").to_pylist())

        unique_ids = sorted(set(video_ids.tolist()))
        if len(unique_ids) < 4:
            # UMAP precisa de alguns pontos; poucos vídeos ficam lado a lado numa linha
            points = [{"id": v, "videoId": v, "videoTitle": titles[int(np.flatnonzero(video_ids == v)[0])],
                       "startSeconds": 0, "endSeconds": 0, "chunks": int((video_ids == v).sum()), "text": "",
                       "x": (k - len(unique_ids) / 2) * 30.0, "y": 0.0, "z": 0.0} for k, v in enumerate(unique_ids)]
            space = {"signature": signature, "vectors": np.zeros((0, 1024), np.float32), "reducer": None, "points": points}
            _video_spaces[clean] = space
            return space
        video_vectors, meta = [], []
        for vid in unique_ids:
            idx = np.flatnonzero(video_ids == vid)
            mean = vectors[idx].mean(axis=0)
            video_vectors.append(mean / (np.linalg.norm(mean) or 1.0))
            first = idx[np.argmin(starts[idx])]
            meta.append({"videoId": vid, "videoTitle": titles[first], "chunks": int(len(idx)), "intro": texts[first][:220]})
        video_vectors = np.stack(video_vectors)

        reducer = umap.UMAP(
            n_components=3,
            n_neighbors=min(12, len(unique_ids) - 1),
            min_dist=0.35,
            metric="cosine",
            random_state=42,
        )
        coords = reducer.fit_transform(video_vectors)
        mins = coords.min(axis=0)
        ranges = coords.max(axis=0) - mins
        norm = _normalize_3d(coords, mins, ranges)

        points = [
            {
                "id": m["videoId"],
                "videoId": m["videoId"],
                "videoTitle": m["videoTitle"],
                "startSeconds": 0,
                "endSeconds": 0,
                "chunks": m["chunks"],
                "text": m["intro"],
                "x": round(float(x), 2),
                "y": round(float(y), 2),
                "z": round(float(z), 2),
            }
            for m, (x, y, z) in zip(meta, norm)
        ]
        space = {
            "signature": signature,
            "vectors": video_vectors,
            "reducer": reducer,
            "mins": mins,
            "ranges": ranges,
            "points": points,
        }
        _video_spaces[clean] = space
        return space


@app.get("/space/videos")
def space_videos(channel: str):
    space = _get_video_space(channel)
    return {"count": len(space["points"]), "points": space["points"]}


@app.post("/space/videos/search")
def space_videos_search(req: VideoSpaceSearchRequest):
    import numpy as np

    space = _get_video_space(req.channel)
    if space["reducer"] is None:
        return {"query": req.text, "query3D": None, "matches": [], "spatialMatches": []}
    started = time.time()
    with torch.inference_mode():
        q = model.encode([normalize_for_embedding(req.text)], normalize_embeddings=True, show_progress_bar=False)[0].astype(np.float32)
    embed_ms = int((time.time() - started) * 1000)

    started = time.time()
    scores = space["vectors"] @ q
    order = np.argsort(-scores)[: req.topK]
    q3 = _normalize_3d(space["reducer"].transform(q[None, :])[0], space["mins"], space["ranges"])
    search_ms = int((time.time() - started) * 1000)

    def as_match(i, score):
        p = space["points"][i]
        dist = float(np.linalg.norm(np.array([p["x"], p["y"], p["z"]]) - q3))
        return {**p, "score": round(float(score), 4), "distance3D": round(dist, 2),
                "url": f"https://youtu.be/{p['videoId']}"}

    matches = [as_match(int(i), scores[i]) for i in order]
    # Nuvem da busca: os ~12% de vídeos mais parecidos, com peso relativo (o mais parecido = 1)
    cloud_order = np.argsort(-scores)[: max(req.topK, min(150, len(scores) // 8))]
    top, floor = float(scores[cloud_order[0]]), float(scores[cloud_order[-1]])
    span = max(1e-6, top - floor)
    cloud = [
        [space["points"][int(i)]["id"], round(max(0.0, (float(scores[i]) - floor) / span) ** 1.5, 3)]
        for i in cloud_order
    ]
    coords = np.array([[p["x"], p["y"], p["z"]] for p in space["points"]])
    nearest = np.argsort(np.linalg.norm(coords - q3, axis=1))[: req.topK]
    spatial = [as_match(int(i), scores[i]) for i in nearest]
    centroid = np.mean([[m["x"], m["y"], m["z"]] for m in matches], axis=0) if matches else q3

    return {
        "query": req.text,
        "query3D": [round(float(v), 2) for v in q3],
        "centroid3D": [round(float(v), 2) for v in centroid],
        "embedLatencyMs": embed_ms,
        "searchLatencyMs": search_ms,
        "totalPoints": len(space["points"]),
        "matches": matches,
        "cloud": cloud,
        "spatialMatches": spatial,
    }


# ---------------------------------------------------------------------------
# Árvore de temas (névoa do espaço 3D): k-means + Ward + c-TF-IDF, sem LLM
# ---------------------------------------------------------------------------
TOPICS_JSON = "topics.json"
KEYWORDS_JSON = "keywords.json"
TOPICS_REBUILD_GROWTH = 1.03  # refaz quando o canal cresce 3% (trechos novos ficam sem tema até lá)
_topics_lock = threading.Lock()


@app.get("/space/topics")
def space_topics(channel: str):
    import lancedb
    import numpy as np
    from topics import build_topics

    clean = channel.replace("@", "")
    base = Path(f"data/channels/{clean}")
    cache = base / TOPICS_JSON
    with _topics_lock:
        db = lancedb.connect(str(base / "lancedb"))
        if "knowledge" not in (getattr(db.list_tables(), "tables", None) or []):
            return {"leaves": 0, "root": None, "nodes": [], "assignments": {}}
        tbl = db.open_table("knowledge")
        total = tbl.count_rows()
        if cache.exists():
            cached = json.loads(cache.read_text(encoding="utf-8"))
            # Cache de antes do nível de vídeos (sem videoLeaves) ou sem as palavras por ponto é refeito
            fresh = "videoLeaves" in cached and (base / KEYWORDS_JSON).exists()
            if fresh and total < cached.get("count", 0) * TOPICS_REBUILD_GROWTH:
                return cached
        if total < MIN_POINTS_FOR_UMAP:
            return {"leaves": 0, "root": None, "nodes": [], "assignments": {}}

        data = tbl.to_arrow()
        vectors = data.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
        vectors = vectors.reshape(data.num_rows, -1).astype(np.float32)
        started = time.time()
        result = build_topics(
            data.column("id").to_pylist(),
            data.column("videoId").to_pylist(),
            data.column("text").to_pylist(),
            vectors,
        )
        result["count"] = total
        print(f"Temas de @{clean}: {result['leaves']} micro-temas em {time.time() - started:.1f}s")
        keywords = result.pop("keywords")
        _keywords_cache.pop(clean, None)
        ktmp = (base / KEYWORDS_JSON).with_suffix(".json.tmp")
        ktmp.write_text(json.dumps(keywords, ensure_ascii=False), encoding="utf-8")
        ktmp.replace(base / KEYWORDS_JSON)
        tmp = cache.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        tmp.replace(cache)
        return result


_keywords_cache: dict[str, tuple[float, dict]] = {}


class KeywordsRequest(BaseModel):
    channel: str
    ids: list[str] | None = None  # sem ids: a tabela inteira do canal


@app.post("/space/keywords")
def space_keywords(req: KeywordsRequest):
    """Palavras que resumem cada trecho (id do trecho) ou vídeo (id do vídeo), calculadas junto com os temas."""
    clean = req.channel.replace("@", "")
    path = Path(f"data/channels/{clean}") / KEYWORDS_JSON
    if not path.exists():
        space_topics(req.channel)
    if not path.exists():
        return {"keywords": {}}
    mtime = path.stat().st_mtime
    hit = _keywords_cache.get(clean)
    if not hit or hit[0] != mtime:
        hit = (mtime, json.loads(path.read_text(encoding="utf-8")))
        _keywords_cache[clean] = hit
    table = hit[1]
    if req.ids is None:
        return {"keywords": table}
    return {"keywords": {i: table[i] for i in req.ids[:2000] if i in table}}


# ---------------------------------------------------------------------------
# Layouts alternativos do espaço 3D (mapa local/global, linear, linha do tempo)
# ---------------------------------------------------------------------------
LAYOUT_REBUILD_GROWTH = 1.03
_layout_locks: dict[str, threading.Lock] = {}


@app.get("/space/layout")
def space_layout(channel: str, kind: str, level: str = "trechos"):
    import lancedb
    from layouts import compute_layout, compute_video_layout, is_valid_kind

    if not is_valid_kind(kind):
        return {"error": f"layout desconhecido: {kind}"}
    clean = channel.replace("@", "")
    base = Path(f"data/channels/{clean}")
    videos = level == "videos"
    cache = base / "layouts" / (f"videos-{kind}.json" if videos else f"{kind}.json")
    lock = _layout_locks.setdefault(f"{clean}:{level}:{kind}", threading.Lock())
    if videos:
        # Um ponto por vídeo: parte dos vetores médios já calculados para o espaço de vídeos
        space = _get_video_space(channel)
        with lock:
            total = len(space["points"])
            if cache.exists():
                cached = json.loads(cache.read_text(encoding="utf-8"))
                if cached["count"] == total:
                    return cached
            if space["reducer"] is None:
                return {"kind": kind, "count": 0, "ids": [], "coords": []}
            started = time.time()
            ids = [p["videoId"] for p in space["points"]]
            result = compute_video_layout(base, kind, ids, space["vectors"], space["points"])
            print(f"Layout {kind} (vídeos) de @{clean}: {total} vídeos em {time.time() - started:.1f}s")
            cache.parent.mkdir(exist_ok=True)
            cache.write_text(json.dumps(result), encoding="utf-8")
            return result
    with lock:
        db = lancedb.connect(str(base / "lancedb"))
        if "knowledge" not in (getattr(db.list_tables(), "tables", None) or []):
            return {"kind": kind, "count": 0, "ids": [], "coords": []}
        tbl = db.open_table("knowledge")
        total = tbl.count_rows()
        if cache.exists():
            cached = json.loads(cache.read_text(encoding="utf-8"))
            # Os baratos (linear, tempo) refazem a cada mudança; os de UMAP só quando o canal cresce 3%
            cheap = kind in ("linear", "tempo")
            if cached["count"] == total or (not cheap and total < cached["count"] * LAYOUT_REBUILD_GROWTH):
                return cached
        started = time.time()
        result = compute_layout(base, kind, tbl.to_arrow())
        print(f"Layout {kind} de @{clean}: {result['count']} trechos em {time.time() - started:.1f}s")
        cache.parent.mkdir(exist_ok=True)
        tmp = cache.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(result), encoding="utf-8")
        tmp.replace(cache)
        return result


# Grade do ajuste manual: combinações pré-calculadas em segundo plano; o navegador mistura as vizinhas
# enquanto o slider é arrastado (todas partem do mapa padrão e são alinhadas a ele, então a mistura é suave)
LAYOUT_GRID_NEIGHBORS = [5, 10, 20, 50, 120]
LAYOUT_GRID_MIN_DIST = [0.8, 0.3, 0.1, 0.02]  # do solto ao apertado
_grid_running: set[str] = set()


def _grid_kinds() -> list[str]:
    return [f"umap-{n}-{d}" for n in LAYOUT_GRID_NEIGHBORS for d in LAYOUT_GRID_MIN_DIST]


@app.get("/space/layout-grid")
def layout_grid(channel: str, level: str = "trechos"):
    clean = channel.replace("@", "")
    level = "videos" if level == "videos" else "trechos"
    folder = Path(f"data/channels/{clean}/layouts")
    prefix = "videos-" if level == "videos" else ""
    kinds = _grid_kinds()
    ready = [k for k in kinds if (folder / f"{prefix}{k}.json").exists()]
    key = f"{clean}:{level}"
    missing = [k for k in kinds if k not in ready]
    if missing and key not in _grid_running:
        _grid_running.add(key)

        def run():
            try:
                for kind in missing:
                    space_layout(channel, kind, level)
            finally:
                _grid_running.discard(key)

        threading.Thread(target=run, daemon=True).start()
    return {
        "neighbors": LAYOUT_GRID_NEIGHBORS,
        "minDists": LAYOUT_GRID_MIN_DIST,
        "ready": ready,
        "total": len(kinds),
        "computing": key in _grid_running,
    }


# ---------------------------------------------------------------------------
# Estatísticas (aba Estatísticas): termos, linha do tempo de um termo, temas ao longo do tempo
# ---------------------------------------------------------------------------
_chunk_matrix_cache: dict[str, dict] = {}


def _chunk_matrix(channel: str) -> dict:
    """Vetores de todos os trechos do canal em memória (para o modo "assunto" da linha do tempo)."""
    import lancedb
    import numpy as np

    clean = channel.replace("@", "")
    tbl = lancedb.connect(f"data/channels/{clean}/lancedb").open_table("knowledge")
    count = tbl.count_rows()
    cached = _chunk_matrix_cache.get(clean)
    if cached and cached["count"] == count:
        return cached
    data = tbl.to_arrow()
    vectors = data.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
    cached = {
        "count": count,
        "ids": data.column("id").to_pylist(),
        "vectors": vectors.reshape(data.num_rows, -1).astype(np.float32),
        "videoIds": data.column("videoId").to_pylist(),
        "starts": data.column("startSeconds").to_pylist(),
        "texts": data.column("text").to_pylist(),
    }
    _chunk_matrix_cache[clean] = cached
    return cached


def _stats_base(channel: str) -> Path:
    return Path(f"data/channels/{channel.replace('@', '')}")


@app.get("/stats/overview")
def stats_overview(channel: str):
    import stats

    return stats.jsonable(stats.overview(_stats_base(channel)))


@app.get("/stats/words")
def stats_words(channel: str):
    import stats

    return stats.jsonable(stats.words(_stats_base(channel)))


@app.get("/stats/trending")
def stats_trending(channel: str, days: int = 365):
    import stats

    return stats.jsonable(stats.trending(_stats_base(channel), max(1, min(days, 3650))))


@app.get("/stats/term")
def stats_term(channel: str, q: str, mode: str = "exact", granularity: str = "year"):
    import numpy as np
    import stats

    granularity = "month" if granularity == "month" else "year"
    hits = None
    if mode == "semantic":
        # Assunto: trechos parecidos com a busca, mesmo sem a palavra exata. Corte relativo ao melhor trecho
        # (perguntas diferentes têm escalas de similaridade diferentes), com piso absoluto
        m = _chunk_matrix(channel)
        with torch.inference_mode():
            q_vec = model.encode([normalize_for_embedding(q)], normalize_embeddings=True, show_progress_bar=False)[0]
        sims = m["vectors"] @ q_vec.astype(np.float32)
        order = np.argsort(-sims)[:800]
        floor = max(0.5, float(sims[order[0]]) - 0.14)
        hits = [
            (m["videoIds"][i], round(float(m["starts"][i]), 1), m["texts"][i][:220], round(float(sims[i]), 3))
            for i in order
            if sims[i] >= floor
        ]
    return stats.jsonable(stats.term_timeline(_stats_base(channel), q, granularity, hits))


@app.get("/stats/topics-time")
def stats_topics_time(channel: str, k: int = 8, granularity: str = "year"):
    import stats

    space_topics(channel)  # garante topics.json atualizado
    return stats.jsonable(
        stats.topics_over_time(_stats_base(channel), max(2, min(k, 40)), "month" if granularity == "month" else "year")
    )


@app.get("/stats/passing-topics")
def stats_passing_topics(
    channel: str, detail: int = 100, limit: int = 20, granularity: str = "quarter", rank: str = "concentration"
):
    import stats

    space_topics(channel)
    return stats.jsonable(
        stats.passing_topics(
            _stats_base(channel),
            max(10, min(detail, 1000)),
            max(3, min(limit, 40)),
            "month" if granularity == "month" else "quarter",
            rank if rank in ("concentration", "peak", "volume") else "concentration",
        )
    )


# ---------------------------------------------------------------------------
# Ações do espaço vetorial (pontes entre temas, vizinhos, pontos fora da curva, vídeos gêmeos)
# ---------------------------------------------------------------------------
class ActionRequest(BaseModel):
    channel: str
    groups: list[list[int]] = []
    leaves: list[int] = []
    anchors: list[dict] = []
    steps: int = 6
    id: str = ""
    limit: int = 10
    level: str = "trechos"


_action_contexts: dict[str, tuple] = {}
_action_lock = threading.Lock()


def _action_context(channel: str):
    from walks import Context

    clean = channel.replace("@", "")
    with _action_lock:
        m = _chunk_matrix(channel)
        topics = space_topics(channel)
        key = (m["count"], topics.get("count"), topics.get("leaves"))
        cached = _action_contexts.get(clean)
        if cached and cached[0] == key:
            return cached[1]
        ctx = Context(m["ids"], m["videoIds"], m["texts"], m["vectors"], topics.get("assignments", {}), topics.get("leaves", 0))
        _action_contexts[clean] = (key, ctx)
        return ctx


def _encode_query(text: str):
    import numpy as np

    with torch.inference_mode():
        vec = model.encode([normalize_for_embedding(text[:200])], normalize_embeddings=True, show_progress_bar=False)[0]
    return vec.astype(np.float32)


@app.post("/space/actions/geometry")
def action_geometry(req: ActionRequest):
    groups = [g for g in req.groups[:80] if g]
    if len(groups) < 2:
        return {"distances": [], "representatives": []}
    return _action_context(req.channel).view(req.level).geometry(groups)


@app.post("/space/actions/typical")
def action_typical(req: ActionRequest):
    view = _action_context(req.channel).view(req.level)
    return {"items": [{"id": view.ids[r], "score": round(s, 4)} for r, s in view.typical(req.leaves, min(req.limit, 400))]}


@app.post("/space/actions/bridge")
def action_bridge(req: ActionRequest):
    anchors = req.anchors[:10]
    if len(anchors) < 2:
        return {"path": []}
    steps = max(0, min(req.steps, 12))
    return {"path": _action_context(req.channel).view(req.level).bridge(anchors, steps, _encode_query)}


@app.post("/space/actions/neighbors")
def action_neighbors(req: ActionRequest):
    view = _action_context(req.channel).view(req.level)
    if req.id not in view.row_of:
        return {"items": []}
    return {"items": view.neighbors(req.id, max(1, min(req.limit, 20)))}


@app.post("/space/actions/outliers")
def action_outliers(req: ActionRequest):
    return {"items": _action_context(req.channel).view(req.level).outliers(max(1, min(req.limit, 200)))}


@app.post("/space/actions/central")
def action_central(req: ActionRequest):
    """Os itens mais parecidos com o centro do canal: os que "resumem" o canal."""
    view = _action_context(req.channel).view(req.level)
    return {"items": [{"id": view.ids[r], "score": round(s, 4)} for r, s in view.central(max(1, min(req.limit, 50)))]}


@app.post("/space/actions/spread")
def action_spread(req: ActionRequest):
    return {"items": _action_context(req.channel).spread(req.id)}


@app.post("/space/actions/twins")
def action_twins(req: ActionRequest):
    return {"pairs": _action_context(req.channel).twins(max(1, min(req.limit, 40)))}


@app.on_event("startup")
def _warm_video_space():
    # Treina o UMAP de vídeos e compila o transform em segundo plano,
    # para a primeira abertura do modo "Vídeos" não levar ~15s
    def run():
        try:
            import numpy as np
            for channel_dir in sorted(Path("data/channels").iterdir()):
                space = _get_video_space("@" + channel_dir.name)
                if space["reducer"] is not None:
                    space["reducer"].transform(space["vectors"][:1])
                print(f"Espaço de vídeos de @{channel_dir.name} pronto ({len(space['points'])} vídeos).")
        except Exception as e:
            print(f"Aquecimento do espaço de vídeos falhou: {e}")

    threading.Thread(target=run, daemon=True).start()


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="127.0.0.1", port=8000)
