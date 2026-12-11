"""
UMAP 3D na GPU pelo processo auxiliar gpu_umap_worker.py (cuML, em .venv-gpu-umap). Dezenas de vezes mais
rápido que o umap-learn na CPU (45 mil trechos: ~5 s contra vários minutos). Qualquer falha devolve None e
quem chama usa a CPU. GPU_UMAP=0 desliga.
"""

import json
import os
import select
import subprocess
import tempfile
import threading
import uuid
from pathlib import Path

import numpy as np

_HERE = Path(__file__).resolve().parent
PYTHON = _HERE / ".venv-gpu-umap" / "bin" / "python"
WORKER = _HERE / "gpu_umap_worker.py"
TIMEOUT_SECONDS = 600

_lock = threading.Lock()
_proc: subprocess.Popen | None = None


def available() -> bool:
    return os.environ.get("GPU_UMAP", "1") != "0" and PYTHON.exists()


def _worker() -> subprocess.Popen:
    global _proc
    if _proc is None or _proc.poll() is not None:
        # stderr herdado: avisos e erros do cuML aparecem no log do py-embedder
        _proc = subprocess.Popen(
            [str(PYTHON), str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1, cwd=_HERE
        )
    return _proc


def _ask(request: dict) -> dict:
    proc = _worker()
    proc.stdin.write(json.dumps(request) + "\n")
    proc.stdin.flush()
    ready, _, _ = select.select([proc.stdout], [], [], TIMEOUT_SECONDS)
    line = proc.stdout.readline() if ready else ""
    if not line:
        raise RuntimeError("o processo do UMAP na GPU não respondeu")
    return json.loads(line)


def fit_transform(vectors: np.ndarray, n_neighbors: int, min_dist: float, random_state: int | None = None) -> np.ndarray | None:
    """Coordenadas 3D (métrica cosseno) ou None se a GPU não estiver disponível ou falhar."""
    global _proc
    if not available():
        return None
    folder = Path("/dev/shm") if Path("/dev/shm").is_dir() else Path(tempfile.gettempdir())
    tag = uuid.uuid4().hex
    vin, vout = folder / f"umap-{tag}-in.npy", folder / f"umap-{tag}-out.npy"
    request = {
        "vectors": str(vin),
        "out": str(vout),
        "n_neighbors": int(n_neighbors),
        "min_dist": float(min_dist),
        "random_state": random_state,
    }
    with _lock:
        try:
            np.save(vin, np.asarray(vectors, dtype=np.float32))
            # Duas tentativas: o processo pode ter acabado de sair por ociosidade
            for attempt in range(2):
                try:
                    reply = _ask(request)
                    break
                except (BrokenPipeError, RuntimeError, OSError, ValueError):
                    if _proc is not None:
                        _proc.kill()
                    _proc = None
                    if attempt == 1:
                        raise
            if not reply.get("ok"):
                print(f"UMAP na GPU falhou, usando a CPU: {reply.get('error')}")
                return None
            return np.load(vout)
        except Exception as err:
            print(f"UMAP na GPU indisponível, usando a CPU: {err}")
            return None
        finally:
            vin.unlink(missing_ok=True)
            vout.unlink(missing_ok=True)
