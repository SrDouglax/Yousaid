# Architecture

Yousaid has three parts that talk over local HTTP.

```
Browser (React, three.js)
        |
        v
Fastify API (Node, port 3000)  -------->  Gemini (answers, search plan, deep mode)
        |
        v
py-embedder (FastAPI, 127.0.0.1:8000)
   bge-m3, reranker, Whisper, UMAP, statistics
        |
        v
data/  (LanceDB, transcripts and JSON files per channel)
```

The API stores and reads data in `data/`. py-embedder also reads `data/` directly for the statistics, the 3D space and the topic tree.

## Code

| Folder | What it holds |
|---|---|
| `src/api` | Fastify server, routes, per visitor limits, Turnstile and admin detection (`protection.ts`, `admin-access.ts`) |
| `src/core` | Search and answers (`rag.ts`), deep mode (`agent.ts`), ingestion (`ingest-engine.ts`, `scraper.ts`, `chunker.ts`), the vector store (`vector-store.ts`), the channel and video catalog |
| `src/cli` | The `ingest`, `query` and `audit` commands |
| `src/web` | React interface, with the 3D view in `components/Rag3D*` and the statistics in `components/StatsView.tsx` |
| `py-embedder` | Python server with embeddings, reranker, transcription, 3D layouts, the topic tree and statistics |
| `deploy/examples` | Example systemd units and Cloudflare Tunnel config |

## How a question is answered

1. **Search plan.** A light Gemini model (`LIGHT_MODEL`) turns the question into alternative queries, exact match words and a time hint. If the call fails, the API falls back to the words of the question itself.
2. **Embeddings.** The queries become vectors in py-embedder (`POST /embed`, model `BAAI/bge-m3`).
3. **Retrieval.** In the LanceDB of the channel, a cosine vector search brings up to 50 passages, with a small bonus for the ones that also match by exact word (full text index). A search in the video index, by title and description, brings candidate videos and some of their passages. Recent videos can join as candidates when the question asks for something current.
4. **Reranker.** py-embedder reorders the candidates (`POST /rerank`, default `BAAI/bge-reranker-v2-m3`). The final score mixes the reranker score with the search score, and questions about the present give more weight to recent videos.
5. **Context with time.** Contiguous passages are merged and each passage gets its sentences with the exact second they were said, read from the transcripts of the channel.
6. **Answer.** Gemini streams the answer from that context only, citing the minute, and says it did not find the information when it is not in the videos. Questions about the set of videos, such as counts, lists and dates, also use the channel catalog tools. The interface turns the citations into links to the video at the right moment. Identical answers are reused for `ANSWER_CACHE_HOURS` and can be saved as a snapshot to share.

The API relays progress to the browser (embedding, retrieval, reranking, writing) so the interface can show the pipeline live.

## Deep mode

Instead of a fixed search, `agent.ts` hands Gemini a set of tools and lets the model investigate over several rounds, up to `AGENT_MAX_STEPS`. The tools are searching passages, reading the transcript of a video, viewing the details of a video and querying the channel catalog (find videos by subject, list videos with a date filter and count videos per period). The interface shows each query and step as it happens. It is an experimental feature and costs more Gemini calls, so it weighs more on the daily budget (`AGENT_QUESTION_COST`) and has its own per person limits.

## Ingestion

The indexing queue (`ingest-engine.ts`) works with three independent tracks.

- **Captions.** Downloads the captions of the videos from YouTube (`youtubei.js` and `youtube-transcript`).
- **Whisper.** For videos without captions, py-embedder downloads the audio with yt-dlp and transcribes it with `faster-whisper` (model `large-v3-turbo`), one video at a time, without blocking the indexing of the others.
- **Indexer.** Splits each transcript into passages of 60 to 200 words, with an overlap of 2 segments, generates the vectors in py-embedder and writes them to LanceDB.

Each channel uses the machine for a slice of time (`INGEST_SLICE_MINUTES`, default 20) before the next channel gets its turn. If YouTube limits the requests, only the affected track pauses, for 5 minutes doubling up to 1 hour, and resumes with one test request at a time (`youtube-gate.ts`). By default there is a daily refresh at 4 am that reads the video list of the indexed channels and queues the new ones (`auto-index.ts`). The time and the on and off switch live in the admin interface.

After indexing, the 3D space of the channel is synced (`POST /space/sync` in py-embedder).

## 3D vector space

py-embedder projects the 1024 dimension vectors into 3D with UMAP, on the GPU through cuML when available and on the CPU otherwise. The result is saved in `vector_space_3d.json`, and the browser draws it with three.js, with one point per passage or, in Videos mode, one point per video (the mean of its passages).

- **Layouts.** Besides the default map there are `local`, `global`, `linear` and `tempo`, computed on demand and stored in `layouts/`, plus manual UMAP tuning in the format `umap-<neighbors>-<distance>`.
- **Topic tree.** No LLM involved. Spherical k-means groups the passages, hierarchical clustering builds the tree and c-TF-IDF picks the words of each node. This is the topic fog in the interface.
- **Space actions.** They work on the original vectors, not on the 3D ones. They live in `walks.py` and include a bridge between passages, neighbors, typical, central, outliers, twins and the spread of a video.
- **Video trajectory.** The interface walks through the passages of a video in the order they were said.
- **Projected search.** The typed question becomes a point in the space, and the closest passages are highlighted.

## Statistics

`py-embedder/stats.py` computes everything from the transcripts of the channel. There is an overview, the most spoken words, trending words, the "When was it said" view that counts mentions of a term per period and lists the videos, topics over time and passing topics. The date is the exact one of the video when it was already fetched from YouTube (`video-info.json`) and, when missing, the approximate one from the channel list (for example "3 years ago"). The response says how many dates are exact.

## API protection

`src/api/protection.ts` applies per visitor limits per minute or per day (questions, 3D searches, channel requests, deep mode), a question queue with a maximum concurrency, a daily budget of AI questions and, optionally, Cloudflare Turnstile. Visitors are identified by IP, and IPv6 blocks count as one (/64). In the run logs the IP becomes a hash with a local salt, to group by person without storing the address.

Admin is decided in `src/api/admin-access.ts`, a pure function with tests (`pnpm test`). A request is admin when it comes straight from the same machine, meaning the connection and the Host header are loopback and no proxy header is present, or when it proves `ADMIN_TOKEN` with a bearer header, `x-admin-token` or the cookie set by `/?admin=<token>`. Without `ADMIN_TOKEN` nothing remote is admin, and `ADMIN_LOCAL=0` turns the local rule off for setups behind a reverse proxy. See [running.md](running.md).

## Data

Everything that gets indexed lives in `data/`, ignored by git. The folder is created as the API and the queue work.

```
data/
  auto-index.json          daily refresh settings
  ingest-queue.json        indexing queue
  pricing.json             price table per model, which you create to estimate the cost of calls
  usage.json               count for the daily budget of AI questions
  runs/YYYY-MM-DD.jsonl    one line per question or background task, with tokens and time
  snapshots/               saved answers to share
  channels/<handle>/
    channel.json           channel profile
    metadata.json          video list
    video-info.json        video details (exact date, description)
    transcripts/           one transcript per video, with the seconds of each sentence
    lancedb/               passages and vectors (vector and text search)
    vector_space_3d.json   3D positions of the passages
    topics.json            topic tree
    keywords.json          keywords of the space
    suggestions.json       question suggestions for the channel
    layouts/               alternative 3D layouts
    settings.json          channel settings (for example captions only)
```

Transcripts are public third party content, downloaded from YouTube videos. That is why `data/` never ships with the repository. Each person indexes the channels they want.
