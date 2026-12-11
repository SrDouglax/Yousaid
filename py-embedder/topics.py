"""
Árvore de temas de um canal, sem LLM:
1. k-means esférico (GPU) nos vetores originais agrupa os trechos em micro-temas;
2. aglomeração hierárquica (Ward ponderado pelo tamanho) dos micro-temas monta a árvore até a raiz;
3. c-TF-IDF (como no BERTopic) dá a cada nó as palavras que o distinguem do resto do canal.

O navegador recebe a árvore inteira e escolhe onde cortar (granularidade) sem nova requisição.
"""
import numpy as np
import torch

# Palavras sem conteúdo temático: artigos, pronomes, verbos auxiliares e muletas de fala
STOP_WORDS = set("""
a à ao aos aquela aquelas aquele aqueles aquilo as às até com como da das de dela delas dele deles depois do dos
e ela elas ele eles em entre era eram essa essas esse esses esta está estão estas este estes estou eu foi fomos
for foram há isso isto já lá mais mas me mesmo meu meus minha minhas muito muita muitos muitas na nas não nem no
nos nós num numa um uma uns umas o os ou para pela pelas pelo pelos por qual quando que quem se sem ser seu seus só sua suas também
te tem têm tinha tá tão teu tua você vocês vou vai vão pra pro pras pros né aí ali aqui tipo então assim gente
coisa coisas bem bom boa agora hoje ainda sim ok tá ta tô to aham hum ah eh oh uh olha olhar ver vamos vem vim
fazer faz fez feito fica ficar ficou dar deu dá tudo todo toda todos todas nada algum alguma alguns algumas outro
outra outros outras cara mano sabe sei acho achei falar falei fala disse dizer pode posso podem quero queria
gosto porque pouco pouca dia dias vez vezes lado parte ter tenho tinha teve estar estava estive sendo sido
esse essa daqui dali cadê onde aonde aquilo tal nossa nosso nossas nossos vc vcs pessoal galera obrigado
obrigada canal vídeo vídeos inscreva like comentário comentários vale pena
tava tavam uhum hmm risadas risos música aplausos sou mim parece consegue além acha falo vendo deixa bastante
meio pouquinho mesma cada sempre nunca tanto quanto fiquei estou estamos fui vir trazer mostrar dessa desse
disso nisso nessa nesse hein gostei legal real realmente verdade pouco tão daí gostaria vão viu certo certeza
tentar tentei vezes coisinha jeito forma exemplo hora momento aqui vou voz são somos seria será ser serem
the and of to is it you that in for this on with was are be have
""".split())

TOKEN_PATTERN = r"(?u)\b[^\W\d_]{3,}\b"


def _cluster_color_ranges(children, sizes, root):
    """Divide a roda de cores recursivamente: filhos herdam um pedaço da faixa do pai."""
    ranges = {root: (0.0, 1.0)}
    stack = [root]
    while stack:
        node = stack.pop()
        kids = children.get(node)
        if not kids:
            continue
        lo, hi = ranges[node]
        a, b = kids
        cut = lo + (hi - lo) * sizes[a] / (sizes[a] + sizes[b])
        ranges[a], ranges[b] = (lo, cut), (cut, hi)
        stack.extend(kids)
    return ranges


def _spherical_kmeans(vectors: np.ndarray, k: int, iters: int = 40, seed: int = 42) -> np.ndarray:
    """k-means por similaridade de cosseno na GPU (vetores já normalizados)."""
    device = "cuda" if torch.cuda.is_available() else "cpu"
    X = torch.from_numpy(vectors).to(device)
    gen = torch.Generator(device="cpu").manual_seed(seed)
    C = X[torch.randperm(len(X), generator=gen)[:k].to(device)].clone()
    for _ in range(iters):
        labels = (X @ C.T).argmax(dim=1)
        C_new = torch.zeros_like(C).index_add_(0, labels, X)
        empty = C_new.norm(dim=1) == 0
        C_new[empty] = C[empty]
        C = torch.nn.functional.normalize(C_new, dim=1)
    return (X @ C.T).argmax(dim=1).cpu().numpy()


def _absorb_small(vectors, labels, min_size):
    """Micro-temas minúsculos (trechos soltos) vão para o micro-tema grande mais parecido."""
    ids, counts = np.unique(labels, return_counts=True)
    big = ids[counts >= min_size]
    centroids = np.stack([vectors[labels == i].mean(axis=0) for i in big])
    small_mask = ~np.isin(labels, big)
    if small_mask.any():
        nearest = (vectors[small_mask] @ centroids.T).argmax(axis=1)
        labels = labels.copy()
        labels[small_mask] = big[nearest]
    remap = {old: new for new, old in enumerate(big)}
    return np.array([remap[l] for l in labels])


def _weighted_ward(centroids: np.ndarray, sizes: np.ndarray):
    """
    Aglomeração Ward com o tamanho real de cada micro-tema:
    custo de juntar A e B = nA·nB/(nA+nB) · ‖cA − cB‖². Devolve [(a, b, altura), ...] no formato do scipy.
    """
    n = len(centroids)
    cents = {i: centroids[i].astype(np.float64) for i in range(n)}
    counts = {i: float(sizes[i]) for i in range(n)}
    active = list(range(n))
    merges = []
    next_id = n
    while len(active) > 1:
        C = np.stack([cents[i] for i in active])
        W = np.array([counts[i] for i in active])
        sq = (C**2).sum(axis=1)
        d2 = np.maximum(sq[:, None] + sq[None, :] - 2 * C @ C.T, 0)
        cost = (W[:, None] * W[None, :] / (W[:, None] + W[None, :])) * d2
        np.fill_diagonal(cost, np.inf)
        i, j = np.unravel_index(np.argmin(cost), cost.shape)
        a, b = active[i], active[j]
        total = counts[a] + counts[b]
        cents[next_id] = (cents[a] * counts[a] + cents[b] * counts[b]) / total
        counts[next_id] = total
        merges.append((a, b, float(np.sqrt(cost[i, j]))))
        active = [x for x in active if x not in (a, b)] + [next_id]
        next_id += 1
    return merges


def _video_leaves(video_ids, labels) -> dict:
    counts: dict[str, dict[int, int]] = {}
    for vid, leaf in zip(video_ids, labels):
        bucket = counts.setdefault(str(vid), {})
        bucket[int(leaf)] = bucket.get(int(leaf), 0) + 1
    return {vid: [[leaf, n] for leaf, n in sorted(b.items(), key=lambda x: -x[1])] for vid, b in counts.items()}


def _item_keywords(counts, vocab, top_words):
    """Termos que distinguem cada linha (trecho ou vídeo) das demais: tf sublinear × idf, sem repetir
    um termo contido em outro já escolhido."""
    counts = counts.tocsr()
    rows = counts.shape[0]
    df = np.bincount(counts.indices, minlength=counts.shape[1])
    idf = np.log((1 + rows) / (1 + df)) + 1.0
    out = []
    for r in range(rows):
        start, end = counts.indptr[r], counts.indptr[r + 1]
        if start == end:
            out.append([])
            continue
        cols = counts.indices[start:end]
        score = (1.0 + np.log(counts.data[start:end])) * idf[cols]
        picked = []
        stems = set()
        for i in np.argsort(-score)[: top_words * 8]:
            term = str(vocab[cols[i]])
            words = term.split()
            # "paz paz" (repetição da fala) e variações da mesma palavra ("blizzard"/"blizard") não somam nada
            # Palavras de 3 letras aqui são quase sempre pedaços de legenda automática ("irm", "gab")
            if (len(words) == 2 and words[0] == words[1]) or min(len(w) for w in words) < 4:
                continue
            if any(term in p or p in term for p in picked) or any(w[:5] in stems for w in words):
                continue
            picked.append(term)
            stems.update(w[:5] for w in words)
            if len(picked) == top_words:
                break
        out.append(picked)
    return out


def build_topics(ids, video_ids, texts, vectors, max_leaves=160, top_words=4):
    from sklearn.feature_extraction.text import CountVectorizer

    n = len(ids)
    k = int(max(4, min(max_leaves, n // 25)))
    labels = _spherical_kmeans(vectors, k)
    labels = _absorb_small(vectors, labels, min_size=max(5, n // 1000))
    n_leaves = int(labels.max()) + 1
    leaf_sizes = np.bincount(labels, minlength=n_leaves)
    centroids = np.stack([vectors[labels == i].mean(axis=0) for i in range(n_leaves)])
    Z = _weighted_ward(centroids, leaf_sizes)

    # Contagem de termos por folha (unigramas e bigramas)
    vectorizer = CountVectorizer(
        token_pattern=TOKEN_PATTERN,
        ngram_range=(1, 2),
        stop_words=list(STOP_WORDS),
        min_df=3,
        max_df=0.25,
        lowercase=True,
    )
    X = vectorizer.fit_transform(texts).tocsc()
    vocab = np.array(vectorizer.get_feature_names_out())

    # Termos ditos em boa parte dos vídeos (nome do apresentador, bordões de abertura e despedida)
    # não distinguem tema nenhum: saem da conta
    from scipy.sparse import csr_matrix

    video_names, video_idx = np.unique(np.asarray(video_ids), return_inverse=True)
    n_videos = int(video_idx.max()) + 1
    video_onehot = csr_matrix((np.ones(n, dtype=np.float32), (video_idx, np.arange(n))), shape=(n_videos, n))
    per_video = video_onehot @ X
    if n_videos >= 10:
        video_df = np.asarray((per_video > 0).sum(axis=0)).ravel() / n_videos
        keep = video_df < 0.35
        X = X[:, keep]
        vocab = vocab[keep]
        per_video = per_video[:, keep]
    onehot = np.zeros((n_leaves, n), dtype=np.float32)
    onehot[labels, np.arange(n)] = 1.0
    leaf_tf = np.asarray((X.T @ onehot.T).T)  # folhas × vocabulário

    total_nodes = 2 * n_leaves - 1
    tf = np.zeros((total_nodes, leaf_tf.shape[1]), dtype=np.float32)
    tf[:n_leaves] = leaf_tf
    sizes = np.zeros(total_nodes, dtype=np.int64)
    sizes[:n_leaves] = np.bincount(labels, minlength=n_leaves)
    heights = np.zeros(total_nodes, dtype=np.float64)
    children = {}
    for i, (a, b, h) in enumerate(Z):
        node = n_leaves + i
        a, b = int(a), int(b)
        children[node] = (a, b)
        tf[node] = tf[a] + tf[b]
        sizes[node] = sizes[a] + sizes[b]
        heights[node] = float(h)
    root = total_nodes - 1

    # c-TF-IDF: frequência no nó × raridade no canal inteiro
    global_tf = tf[root] + 1.0
    avg_words = global_tf.sum() / n_leaves
    idf = np.log(1.0 + avg_words / global_tf)
    norm_tf = tf / np.maximum(tf.sum(axis=1, keepdims=True), 1.0)
    scores = norm_tf * idf

    def keywords(node):
        order = np.argsort(-scores[node])
        picked = []
        for idx in order[: top_words * 6]:
            term = vocab[idx]
            if scores[node, idx] <= 0:
                break
            # Evita "ovo páscoa" + "páscoa": fica o termo mais completo que veio primeiro
            if any(term in p or p in term for p in picked):
                continue
            picked.append(term)
            if len(picked) == top_words:
                break
        return picked

    # Palavras de cada trecho e de cada vídeo (TF-IDF contra o canal): o "resumo" de um ponto longe dos temas
    point_words = _item_keywords(X, vocab, 3)
    video_words = _item_keywords(per_video, vocab, 4)

    hue = _cluster_color_ranges(children, sizes, root)
    nodes = [
        {
            "id": node,
            "size": int(sizes[node]),
            "height": round(heights[node], 4),
            "children": list(children[node]) if node in children else None,
            "hue": round((hue[node][0] + hue[node][1]) / 2, 4),
            "keywords": keywords(node),
        }
        for node in range(total_nodes)
    ]
    return {
        "leaves": n_leaves,
        "root": root,
        "nodes": nodes,
        "assignments": {str(pid): int(leaf) for pid, leaf in zip(ids, labels)},
        # Por vídeo, quantos trechos caem em cada micro-tema: o navegador decide o tema do vídeo em qualquer corte
        "videoLeaves": _video_leaves(video_ids, labels),
        # Saem num arquivo à parte (o navegador pede só as dos pontos que precisa)
        "keywords": {
            **{str(pid): w for pid, w in zip(ids, point_words) if w},
            **{str(vid): w for vid, w in zip(video_names, video_words) if w},
        },
    }
