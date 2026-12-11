"""
Ações do espaço vetorial: caminhos e escolhas feitos com os vetores originais (1024 dim), não com o 3D.
Valem nos dois níveis do espaço: trechos (um ponto por trecho) e vídeos (média dos trechos de cada vídeo).

Tudo é medido no espaço centrado do canal (vetor menos a média do canal, renormalizado): no bge-m3 todos os
trechos de um canal apontam quase para o mesmo lado (cosseno ~0,95 entre temas opostos), e sem centrar as
pontes "escorregam" logo para o destino. Centrar os trechos não exige copiar a matriz:
    cos'(x, t) = (x·t − c·t) / |x − c|, com t já no espaço centrado.
"""

import numpy as np

# Trechos curtos são sobras de fim de vídeo ("um beijo, tchau [Música]"): não servem de parada
MIN_TEXT_CHARS = 300
# Vídeo com menos trechos de texto completo que isso não entra nas escolhas do nível de vídeos
MIN_VIDEO_CHUNKS = 4
# Pares de vídeos (ou trechos) parecidos demais são reenvios do mesmo conteúdo
DUPLICATE_SIMILARITY = 0.95
# No nível de vídeos, um vídeo "é" de um tema quando pelo menos esta fração dos trechos dele está no tema
VIDEO_GROUP_SHARE = 0.5


class Context:
    """Dados do canal compartilhados pelos dois níveis: vetores, média, temas."""

    def __init__(self, ids, video_ids, texts, vectors, assignments: dict, n_leaves: int):
        self.vectors = vectors
        self.video_list, self.video_idx = np.unique(np.asarray(video_ids), return_inverse=True)
        self.text_ok = np.array([len(t) >= MIN_TEXT_CHARS for t in texts])
        self.leaf = np.array([assignments.get(cid, -1) for cid in ids], dtype=np.int64)
        self.n_leaves = n_leaves

        self.mean = vectors.mean(axis=0).astype(np.float32)
        self.norms = np.maximum(np.linalg.norm(vectors - self.mean, axis=1), 1e-6).astype(np.float32)
        # Soma dos vetores centrados por micro-tema: dá o centro de qualquer grupo de micro-temas
        self.leaf_sums = np.zeros((max(1, n_leaves), vectors.shape[1]), np.float32)
        if n_leaves:
            has = np.flatnonzero(self.leaf >= 0)
            for start in range(0, len(has), 4096):
                rows = has[start : start + 4096]
                np.add.at(self.leaf_sums, self.leaf[rows], (vectors[rows] - self.mean) / self.norms[rows, None])
        self.center = _unit(self.leaf_sums.sum(axis=0)) if n_leaves else np.zeros(vectors.shape[1], np.float32)
        self.chunks = ChunkView(self, ids)
        self._videos = None
        self._twins = None

    def view(self, level: str) -> "View":
        if level != "videos":
            return self.chunks
        if self._videos is None:
            self._videos = VideoView(self)
        return self._videos

    def group_vector(self, leaves) -> np.ndarray:
        leaves = [l for l in leaves if 0 <= l < self.n_leaves]
        return _unit(self.leaf_sums[leaves].sum(axis=0)) if leaves else self.center

    def leaf_centroids(self) -> np.ndarray:
        return self.leaf_sums / np.maximum(np.linalg.norm(self.leaf_sums, axis=1, keepdims=True), 1e-6)

    def spread(self, video_id: str) -> list[dict]:
        """Os 2 trechos mais diferentes entre si dentro de um vídeo: até onde o vídeo vai."""
        videos = self.view("videos")
        if video_id not in videos.row_of:
            return []
        v = videos.row_of[video_id]
        rows = videos.rows_of[v]
        if len(rows) < 2:
            rows = np.flatnonzero(self.video_idx == v)
        if len(rows) < 2:
            return []
        c = (self.vectors[rows] - self.mean) / self.norms[rows, None]
        sims = c @ c.T
        i, j = np.unravel_index(int(np.argmin(sims)), sims.shape)
        return [{"id": self.chunks.ids[int(rows[k])], "score": round(float(sims[i, j]), 4)} for k in (i, j)]

    def twins(self, limit: int) -> list[dict]:
        """Pares de vídeos mais parecidos, cada um com os trechos que mais "conversam" entre os dois."""
        if self._twins is None:
            self._twins = self._find_twins(40)
        return self._twins[:limit]

    def _find_twins(self, limit: int) -> list[dict]:
        videos = self.view("videos")
        sims = videos.matrix @ videos.matrix.T
        sims[~videos.ok, :] = -np.inf
        sims[:, ~videos.ok] = -np.inf
        sims[np.tril_indices(len(sims))] = -np.inf
        sims[sims >= DUPLICATE_SIMILARITY] = -np.inf
        chunk_ids = self.chunks.ids
        pairs = []
        for f in np.argsort(-sims, axis=None)[:limit]:
            a, b = np.unravel_index(int(f), sims.shape)
            if not np.isfinite(sims[a, b]):
                break
            ra, rb = videos.rows_of[a], videos.rows_of[b]
            ca = (self.vectors[ra] - self.mean) / self.norms[ra, None]
            cb = (self.vectors[rb] - self.mean) / self.norms[rb, None]
            chunk_sims = ca @ cb.T
            matches, used_a, used_b = [], set(), set()
            for g in np.argsort(-chunk_sims, axis=None):
                i, j = np.unravel_index(int(g), chunk_sims.shape)
                if i in used_a or j in used_b:
                    continue
                used_a.add(i)
                used_b.add(j)
                matches.append({"a": chunk_ids[int(ra[i])], "b": chunk_ids[int(rb[j])], "score": round(float(chunk_sims[i, j]), 4)})
                if len(matches) >= 3:
                    break
            pairs.append({"a": videos.ids[a], "b": videos.ids[b], "score": round(float(sims[a, b]), 4), "matches": matches})
        return pairs


class View:
    """Um nível do espaço (trechos ou vídeos). As ações só usam esta interface."""

    ctx: Context
    ids: list[str]
    ok: np.ndarray

    def scores(self, target: np.ndarray, rows=None) -> np.ndarray:
        raise NotImplementedError

    # De qual vídeo vem cada item: as pontes e os vizinhos não repetem vídeo
    sources: np.ndarray

    def scores_many(self, targets: np.ndarray, rows) -> np.ndarray:
        """Similaridade de `rows` com vários alvos de uma vez: (len(rows), len(targets))"""
        raise NotImplementedError

    def centered(self, i: int) -> np.ndarray:
        raise NotImplementedError

    def group_rows(self, leaves) -> np.ndarray:
        raise NotImplementedError

    def best_row(self, vector, rows=None, exclude=()) -> int:
        """Item mais parecido com `vector` (entre `rows`, se dado), preferindo os válidos."""
        rows = np.arange(len(self.ids)) if rows is None or len(rows) == 0 else rows
        scores = self.scores(vector, rows)
        scores = np.where(self.ok[rows], scores, scores - 2.0)
        if exclude:
            scores[np.isin(rows, list(exclude))] = -np.inf
        return int(rows[int(np.argmax(scores))])

    def typical(self, leaves, limit: int) -> list[tuple[int, float]]:
        rows = self.group_rows(leaves)
        if self.ok[rows].any():
            rows = rows[self.ok[rows]]
        scores = self.scores(self.ctx.group_vector(leaves), rows)
        order = np.argsort(-scores)[:limit]
        return [(int(rows[i]), float(scores[i])) for i in order]

    def anchor(self, spec: dict, encode) -> tuple[np.ndarray, int]:
        """Âncora de uma ponte: item, texto, tema ou centro do canal → (vetor centrado, item que a representa)"""
        if spec.get("id") in self.row_of:
            row = self.row_of[spec["id"]]
            return self.centered(row), row
        if spec.get("text"):
            vec = _unit(encode(spec["text"]) - self.ctx.mean)
            return vec, self.best_row(vec)
        if spec.get("leaves"):
            vec = self.ctx.group_vector(spec["leaves"])
            return vec, self.best_row(vec, self.group_rows(spec["leaves"]))
        return self.ctx.center, self.best_row(self.ctx.center)

    def central(self, limit: int) -> list[tuple[int, float]]:
        scores = np.where(self.ok, self.scores(self.ctx.center), -np.inf)
        order = np.argsort(-scores)[:limit]
        return [(int(i), float(scores[i])) for i in order]

    def geometry(self, groups: list[list[int]]) -> dict:
        """Distância (1 − cosseno) entre os centros dos grupos de micro-temas e o item típico de cada um."""
        vecs = np.stack([self.ctx.group_vector(g) for g in groups])
        distances = np.clip(1.0 - vecs @ vecs.T, 0.0, 2.0)
        reps = [self.best_row(v, self.group_rows(g)) for v, g in zip(vecs, groups)]
        return {"distances": distances.round(4).tolist(), "representatives": [self.ids[r] for r in reps]}

    def bridge(self, anchors: list[dict], steps: int, encode) -> list[dict]:
        """
        Liga as âncoras em ordem. Entre duas âncoras, interpola os vetores (slerp) e em cada ponto intermediário
        pega o item real mais parecido, sem repetir vídeo: cada parada é o que o canal disse "no meio do caminho".
        """
        resolved = [self.anchor(a, encode) for a in anchors]
        sources = self.sources
        path: list[dict] = []
        used_rows: set[int] = set()
        used_sources: set[int] = set()

        def add(row: int, anchor_index=None):
            used_rows.add(row)
            used_sources.add(int(sources[row]))
            path.append({"id": self.ids[row], "anchor": anchor_index})

        add(resolved[0][1], 0)
        for leg in range(len(resolved) - 1):
            (a, _), (b, end_row) = resolved[leg], resolved[leg + 1]
            for k in range(1, steps + 1):
                scores = self.scores(_slerp(a, b, k / (steps + 1)))
                scores = np.where(self.ok, scores, scores - 2.0)
                scores[list(used_rows | {end_row})] = -np.inf
                fresh = np.where(np.isin(sources, list(used_sources)), -np.inf, scores)
                pool = fresh if np.isfinite(fresh.max()) else scores
                add(self._first_distinct(np.argsort(-pool)[:30], used_rows))
            if end_row in used_rows:
                end_row = self.best_row(b, exclude=used_rows)
            add(end_row, leg + 1)
        return path

    def _first_distinct(self, candidates, taken) -> int:
        """Primeiro candidato que não é cópia (reenvio) de um item já escolhido."""
        taken = list(taken)
        if not taken:
            return int(candidates[0])
        chosen = np.stack([self.centered(r) for r in taken])
        for c in candidates:
            if (chosen @ self.centered(int(c))).max() < DUPLICATE_SIMILARITY:
                return int(c)
        return int(candidates[0])

    def neighbors(self, item_id: str, k: int) -> list[dict]:
        """Itens mais parecidos, um por vídeo e nunca do mesmo vídeo do item de partida."""
        row = self.row_of[item_id]
        scores = np.where(self.ok, self.scores(self.centered(row)), -np.inf)
        seen = {int(self.sources[row])}
        out = []
        for i in np.argsort(-scores):
            if not np.isfinite(scores[i]):
                break
            source = int(self.sources[i])
            # Mesmo vídeo, ou cópia do item de partida num reenvio: não é vizinho, é o mesmo
            if source in seen or scores[i] >= DUPLICATE_SIMILARITY:
                continue
            seen.add(source)
            out.append({"id": self.ids[int(i)], "score": round(float(scores[i]), 4)})
            if len(out) >= k:
                break
        return out

    def outliers(self, limit: int) -> list[dict]:
        """Itens que menos se parecem com qualquer micro-tema do canal."""
        if getattr(self, "_outliers", None) is None:
            centroids = self.ctx.leaf_centroids() if self.ctx.n_leaves else self.ctx.center[None, :]
            closeness = np.full(len(self.ids), np.inf, np.float32)
            for start in range(0, len(self.ids), 8192):
                rows = np.arange(start, min(start + 8192, len(self.ids)))
                closeness[rows] = self.scores_many(centroids, rows).max(axis=1)
            closeness = np.where(self.ok, closeness, np.inf)
            order = np.argsort(closeness)[:200]
            self._outliers = [{"id": self.ids[int(i)], "score": round(float(closeness[i]), 4)} for i in order]
        return self._outliers[:limit]


class ChunkView(View):
    def __init__(self, ctx: Context, ids):
        self.ctx = ctx
        self.ids = ids
        self.row_of = {cid: i for i, cid in enumerate(ids)}
        self.ok = ctx.text_ok
        self.sources = ctx.video_idx

    def scores_many(self, targets, rows):
        c = self.ctx
        return (c.vectors[rows] @ targets.T - (c.mean @ targets.T)[None, :]) / c.norms[rows, None]

    def scores(self, target, rows=None):
        c = self.ctx
        if rows is None:
            return (c.vectors @ target - c.mean @ target) / c.norms
        return (c.vectors[rows] @ target - c.mean @ target) / c.norms[rows]

    def centered(self, i):
        return _unit(self.ctx.vectors[i] - self.ctx.mean)

    def group_rows(self, leaves):
        leaves = [l for l in leaves if 0 <= l < self.ctx.n_leaves]
        return np.flatnonzero(np.isin(self.ctx.leaf, leaves))


class VideoView(View):
    """Cada vídeo é a média (centrada) dos seus trechos de texto completo."""

    def __init__(self, ctx: Context):
        self.ctx = ctx
        self.ids = [str(v) for v in ctx.video_list]
        self.row_of = {v: i for i, v in enumerate(self.ids)}
        n_videos = len(self.ids)
        rows_of = [[] for _ in range(n_videos)]
        for row in np.flatnonzero(ctx.text_ok):
            rows_of[int(ctx.video_idx[row])].append(int(row))
        self.rows_of = [np.array(r, dtype=np.int64) for r in rows_of]
        sums = np.zeros((n_videos, ctx.vectors.shape[1]), np.float32)
        for v, rows in enumerate(self.rows_of):
            if len(rows):
                sums[v] = ((ctx.vectors[rows] - ctx.mean) / ctx.norms[rows, None]).sum(axis=0)
        self.matrix = sums / np.maximum(np.linalg.norm(sums, axis=1, keepdims=True), 1e-6)
        self.ok = np.array([len(r) >= MIN_VIDEO_CHUNKS for r in self.rows_of])
        self.sources = np.arange(n_videos)
        # Quantos trechos de cada vídeo caem em cada micro-tema
        self.leaf_counts = np.zeros((n_videos, max(1, ctx.n_leaves)), np.float32)
        has = ctx.leaf >= 0
        np.add.at(self.leaf_counts, (ctx.video_idx[has], ctx.leaf[has]), 1.0)

    def scores(self, target, rows=None):
        return self.matrix @ target if rows is None else self.matrix[rows] @ target

    def scores_many(self, targets, rows):
        return self.matrix[rows] @ targets.T

    def centered(self, i):
        return self.matrix[i]

    def group_rows(self, leaves):
        leaves = [l for l in leaves if 0 <= l < self.ctx.n_leaves]
        totals = self.leaf_counts.sum(axis=1)
        share = self.leaf_counts[:, leaves].sum(axis=1) / np.maximum(totals, 1)
        rows = np.flatnonzero(share >= VIDEO_GROUP_SHARE)
        return rows if len(rows) else np.flatnonzero(share > 0)


def _unit(v: np.ndarray) -> np.ndarray:
    return (v / max(float(np.linalg.norm(v)), 1e-6)).astype(np.float32)


def _slerp(a: np.ndarray, b: np.ndarray, t: float) -> np.ndarray:
    dot = float(np.clip(a @ b, -1.0, 1.0))
    omega = np.arccos(dot)
    if omega < 1e-4:
        return _unit((1 - t) * a + t * b)
    return _unit((np.sin((1 - t) * omega) * a + np.sin(t * omega) * b) / np.sin(omega))
