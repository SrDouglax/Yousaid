"""
Normalização do texto antes do embedding.

As legendas do YouTube mudaram de estilo com o tempo: as antigas vêm em minúsculas e sem pontuação,
as novas com pontuação, maiúsculas e ">>" nas trocas de fala. O modelo de embedding capta esse estilo
e aproxima trechos pela época, não pelo assunto. Normalizar tira o estilo e mantém o conteúdo
(o texto exibido continua o original).
"""
import re

_TAGS = re.compile(r"\[[^\]]*\]|\([^)]*(música|risos|aplausos|music|laughter|applause)[^)]*\)", re.IGNORECASE)
_PUNCT = re.compile(r"[^\w\s]")
_SPACES = re.compile(r"\s+")


def normalize_for_embedding(text: str) -> str:
    text = _TAGS.sub(" ", text).replace(">>", " ").lower()
    text = _PUNCT.sub(" ", text)
    return _SPACES.sub(" ", text).strip()
