"""
Recalcula os vetores de todos os trechos já indexados com o texto normalizado (text_norm.py)
e apaga o espaço 3D e a árvore de temas, que são refeitos na próxima abertura.

Uso (com a API e o py-embedder parados): py-embedder/.venv/bin/python py-embedder/reembed.py
"""
import sys
import time
from pathlib import Path

import lancedb
import numpy as np
import pyarrow as pa
import torch
from sentence_transformers import SentenceTransformer

sys.path.insert(0, str(Path(__file__).parent))
from text_norm import normalize_for_embedding

DERIVED = ["vector_space_3d.json", "umap_model.pkl", "topics.json"]


def main():
    device = "cuda" if torch.cuda.is_available() else "cpu"
    model = SentenceTransformer("BAAI/bge-m3", device=device)
    if device == "cuda":
        model = model.half()

    for base in sorted(Path("data/channels").iterdir()):
        db = lancedb.connect(str(base / "lancedb"))
        if "knowledge" not in (getattr(db.list_tables(), "tables", None) or []):
            continue
        table = db.open_table("knowledge").to_arrow()
        texts = [normalize_for_embedding(t) for t in table.column("text").to_pylist()]
        started = time.time()
        with torch.inference_mode():
            vectors = model.encode(texts, batch_size=64, normalize_embeddings=True, show_progress_bar=False)
        vectors = vectors.astype(np.float32)
        dim = vectors.shape[1]
        column = pa.FixedSizeListArray.from_arrays(pa.array(vectors.ravel(), type=pa.float32()), dim)
        table = table.set_column(table.schema.get_field_index("vector"), table.schema.field("vector"), column)
        db.create_table("knowledge", data=table, mode="overwrite")
        for name in DERIVED:
            (base / name).unlink(missing_ok=True)
        print(f"@{base.name}: {table.num_rows} trechos em {time.time() - started:.0f}s")


if __name__ == "__main__":
    main()
