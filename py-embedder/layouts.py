"""
Formas alternativas de posicionar os trechos no espaço 3D.

O layout padrão (mapa semântico equilibrado) continua em vector_space_3d.json, gerado pelo /space/sync.
Os demais são calculados sob demanda e guardados em data/channels/<canal>/layouts/<tipo>.json.
Todos devolvem coordenadas no mesmo cubo (−80…80) para a troca entre eles ser uma transição suave.
"""
import json
import re
from pathlib import Path

import numpy as np

SCALE = 80.0

# Variações do mapa semântico: vizinhança pequena separa subtemas; grande preserva a estrutura global
UMAP_VARIANTS = {
    "local": {"n_neighbors": 8, "min_dist": 0.02},
    "global": {"n_neighbors": 120, "min_dist": 0.6},
}
KINDS = {"local", "global", "linear", "tempo"}
# Ajuste manual: "umap-<vizinhos>-<distância mínima>", ex.: "umap-8-0.02"
_CUSTOM = re.compile(r"^umap-(\d{1,3})-(\d(?:\.\d{1,3})?)$")


def umap_params(kind: str):
    """Parâmetros do UMAP para o tipo pedido (variante fixa ou ajuste manual); None se não for UMAP."""
    if kind in UMAP_VARIANTS:
        return UMAP_VARIANTS[kind]
    m = _CUSTOM.match(kind)
    if not m:
        return None
    n_neighbors, min_dist = int(m.group(1)), float(m.group(2))
    if not (3 <= n_neighbors <= 200 and 0 <= min_dist <= 1):
        return None
    return {"n_neighbors": n_neighbors, "min_dist": min_dist}


def is_valid_kind(kind: str) -> bool:
    return kind in KINDS or umap_params(kind) is not None


def normalize(coords: np.ndarray) -> np.ndarray:
    """
    Leva o mapa para ~−80…80 com a MESMA escala nos três eixos (a nuvem mantém a forma; esticar cada eixo à
    parte a forçava num cubo). A escala sai dos percentis 1–99, para poucos pontos extremos não achatarem o
    resto; os que passam disso são comprimidos aos poucos em vez de cortados (cortar empilhava os pontos nas
    faces de uma caixa).
    """
    coords = np.asarray(coords, dtype=np.float64)
    lo = np.percentile(coords, 1, axis=0)
    hi = np.percentile(coords, 99, axis=0)
    half = max(float(np.max(hi - lo)) / 2, 1e-9)
    u = (coords - (lo + hi) / 2) / half
    over = np.abs(u) - 1
    soft = np.sign(u) * (1 + 0.3 * np.tanh(np.maximum(over, 0) / 0.3))
    return np.where(over > 0, soft, u) * SCALE


_normalize = normalize


def _umap(vectors: np.ndarray, n_neighbors: int, min_dist: float, init: np.ndarray | None = None) -> np.ndarray:
    """
    `init`: posições de partida (o mapa semântico padrão). Sem isso cada cálculo começa de um ponto aleatório
    e sai girado, espelhado e com os grupos trocados de lugar; com ele, as variações mudam só o detalhe e o
    quanto os grupos se apertam, mantendo a orientação.
    """
    import gpu_umap

    n_neighbors = min(n_neighbors, len(vectors) - 1)
    # Na GPU o cuML não aceita posições de partida: a orientação vem do alinhamento abaixo
    coords = gpu_umap.fit_transform(vectors, n_neighbors, min_dist)
    if coords is None:
        import umap

        coords = umap.UMAP(
            n_components=3,
            n_neighbors=n_neighbors,
            min_dist=min_dist,
            metric="cosine",
            init=init if init is not None else "spectral",
            n_jobs=-1,
        ).fit_transform(vectors)
    return _align(coords, init) if init is not None else coords


def _align(coords: np.ndarray, reference: np.ndarray) -> np.ndarray:
    """
    Gira/espelha o resultado para ficar na mesma orientação do mapa de referência (Procrustes ortogonal):
    só rotação e reflexão, nada é deformado. Com muitos vizinhos o UMAP se afasta do ponto de partida.
    """
    a = coords - coords.mean(axis=0)
    b = reference - reference.mean(axis=0)
    u, _, vt = np.linalg.svd(a.T @ b)
    return a @ (u @ vt)


def _init_from(coords_by_id: dict, ids: list) -> np.ndarray | None:
    """Posições de partida alinhadas aos ids, na escala do UMAP (~±10); None se faltar muita coisa."""
    known = [coords_by_id.get(i) for i in ids]
    if sum(c is not None for c in known) < len(ids) * 0.9:
        return None
    fallback = np.mean([c for c in known if c is not None], axis=0)
    rng = np.random.default_rng(0)
    arr = np.array([c if c is not None else fallback + rng.normal(0, 1, 3) for c in known], dtype=np.float64)
    arr = (arr - arr.mean(axis=0)) / (arr.std(axis=0) + 1e-9) * 3.0
    return arr.astype(np.float32)


def _semantic_init(base: Path, ids: list) -> np.ndarray | None:
    try:
        space = json.loads((base / "vector_space_3d.json").read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    return _init_from({p["id"]: (p["x"], p["y"], p["z"]) for p in space["points"]}, ids)


def _linear(vectors: np.ndarray) -> np.ndarray:
    """As três direções em que os trechos mais variam (PCA)."""
    centered = vectors - vectors.mean(axis=0)
    _, _, vt = np.linalg.svd(centered[:: max(1, len(centered) // 8000)], full_matrices=False)
    return centered @ vt[:3].T


def _timeline(base: Path, ids, video_ids, starts) -> np.ndarray:
    """
    Eixo X = época de publicação (antigos à esquerda); dentro da faixa de cada vídeo, o trecho avança
    com o tempo do vídeo. Y/Z = posição no mapa semântico padrão, então assuntos seguem agrupados na vertical.
    """
    meta = json.loads((base / "metadata.json").read_text(encoding="utf-8")).get("videos", [])
    order = {v["id"]: i for i, v in enumerate(meta)}
    last = max(1, len(meta) - 1)
    space = json.loads((base / "vector_space_3d.json").read_text(encoding="utf-8"))
    semantic = {p["id"]: (p["y"], p["z"]) for p in space["points"]}

    video_end: dict[str, float] = {}
    for vid, start in zip(video_ids, starts):
        video_end[vid] = max(video_end.get(vid, 0.0), float(start))
    slice_width = 1.6 / max(1, len(meta))  # fração do eixo ocupada por um vídeo

    coords = np.zeros((len(ids), 3))
    for i, (pid, vid, start) in enumerate(zip(ids, video_ids, starts)):
        recency = 1 - order.get(vid, last) / last
        inside = float(start) / video_end[vid] if video_end.get(vid) else 0.5
        coords[i, 0] = recency * 2 - 1 + (inside - 0.5) * slice_width
        y, z = semantic.get(pid, (0.0, 0.0))
        coords[i, 1] = y / 80.0
        coords[i, 2] = z / 80.0 * 0.6  # profundidade menor: a leitura principal é esquerda → direita
    return coords * SCALE


def compute_layout(base: Path, kind: str, table) -> dict:
    ids = table.column("id").to_pylist()
    if kind == "tempo":
        coords = _timeline(base, ids, table.column("videoId").to_pylist(), table.column("startSeconds").to_pylist())
    else:
        vectors = table.column("vector").combine_chunks().flatten().to_numpy(zero_copy_only=False)
        vectors = vectors.reshape(table.num_rows, -1).astype(np.float32)
        raw = _linear(vectors) if kind == "linear" else _umap(vectors, **umap_params(kind), init=_semantic_init(base, ids))
        coords = _normalize(raw)
    return {
        "kind": kind,
        "count": len(ids),
        "ids": ids,
        "coords": np.round(coords, 2).ravel().tolist(),
    }


def compute_video_layout(base: Path, kind: str, video_ids: list[str], vectors: np.ndarray, points: list[dict]) -> dict:
    """Mesmos layouts para o nível de vídeos (um ponto por vídeo, vetor = média dos trechos)."""
    if kind == "tempo":
        meta = json.loads((base / "metadata.json").read_text(encoding="utf-8")).get("videos", [])
        order = {v["id"]: i for i, v in enumerate(meta)}
        last = max(1, len(meta) - 1)
        semantic = {p["videoId"]: (p["y"], p["z"]) for p in points}
        coords = np.zeros((len(video_ids), 3))
        for i, vid in enumerate(video_ids):
            coords[i, 0] = (1 - order.get(vid, last) / last) * 2 - 1
            y, z = semantic.get(vid, (0.0, 0.0))
            coords[i, 1] = y / 80.0
            coords[i, 2] = z / 80.0 * 0.6
        coords *= SCALE
    else:
        init = _init_from({p["videoId"]: (p["x"], p["y"], p["z"]) for p in points}, list(video_ids))
        raw = _linear(vectors) if kind == "linear" else _umap(vectors, **umap_params(kind), init=init)
        coords = _normalize(raw)
    return {
        "kind": kind,
        "count": len(video_ids),
        "ids": list(video_ids),
        "coords": np.round(coords, 2).ravel().tolist(),
    }
