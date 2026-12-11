const EMBEDDER_URL = 'http://127.0.0.1:8000/embed';
const RERANK_URL = 'http://127.0.0.1:8000/rerank';
const RETRY_MS = 3_000;
const MAX_WAIT_MS = 180_000;

/** Embeddings BGE-M3 calculados pelo py-embedder (GPU) */
export class Embedder {
  async embedBatch(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    let response: Response | undefined;
    // Religando (carregar os modelos leva ~1 min): espera voltar em vez de pausar a fila na hora
    for (let waited = 0; !response; waited += RETRY_MS) {
      try {
        response = await fetch(EMBEDDER_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ texts })
        });
      } catch {
        if (waited >= MAX_WAIT_MS) {
          throw new Error('py-embedder fora do ar (porta 8000). Inicie com "pnpm embedder".');
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
      }
    }
    if (!response.ok) throw new Error(`py-embedder respondeu HTTP ${response.status}`);

    const data = (await response.json()) as { embeddings: number[][] };
    if (!data.embeddings || data.embeddings.length !== texts.length) {
      throw new Error('py-embedder devolveu um número inesperado de vetores');
    }
    return data.embeddings;
  }

  /** Relevância (0–1) de cada texto para a pergunta, pelo reranker; null se o serviço falhar */
  async rerank(query: string, texts: string[]): Promise<number[] | null> {
    if (texts.length === 0) return [];
    try {
      const response = await fetch(RERANK_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, texts }),
        signal: AbortSignal.timeout(60_000)
      });
      if (!response.ok) return null;
      const data = (await response.json()) as { scores?: number[] };
      return data.scores?.length === texts.length ? data.scores : null;
    } catch {
      return null;
    }
  }

  async embedQuery(text: string): Promise<number[]> {
    const [vector] = await this.embedBatch([text.replace(/[\n\r]+/g, ' ').trim()]);
    return vector;
  }
}

export const embedder = new Embedder();
