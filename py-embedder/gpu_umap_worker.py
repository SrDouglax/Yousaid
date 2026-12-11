"""
Processo auxiliar do UMAP na GPU (cuML). Roda no ambiente .venv-gpu-umap (Python 3.12): o cuML ainda não tem
pacote para o Python do py-embedder. Carrega a biblioteca uma vez e atende pedidos, um por linha (JSON):
    {"vectors": "<arquivo .npy>", "out": "<arquivo .npy>", "n_neighbors": 15, "min_dist": 0.1, "random_state": 42}
Responde uma linha {"ok": true} ou {"error": "..."}. Sai sozinho depois de IDLE_SECONDS sem pedidos, para
devolver a VRAM (o py-embedder abre de novo no próximo pedido).
"""

import json
import select
import sys

import numpy as np
from cuml.manifold import UMAP

IDLE_SECONDS = 300


def main() -> None:
    while True:
        ready, _, _ = select.select([sys.stdin], [], [], IDLE_SECONDS)
        if not ready:
            return
        line = sys.stdin.readline()
        if not line:
            return
        try:
            req = json.loads(line)
            vectors = np.load(req["vectors"])
            coords = UMAP(
                n_components=3,
                n_neighbors=int(req["n_neighbors"]),
                min_dist=float(req["min_dist"]),
                metric="cosine",
                init="spectral",
                random_state=req.get("random_state"),
            ).fit_transform(vectors)
            np.save(req["out"], np.asarray(coords, dtype=np.float32))
            reply = {"ok": True}
        except Exception as err:  # o py-embedder cai para a CPU
            reply = {"error": f"{type(err).__name__}: {err}"}
        sys.stdout.write(json.dumps(reply) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
