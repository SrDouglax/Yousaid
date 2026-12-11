# Yousaid

[![MIT License](https://img.shields.io/badge/license-MIT-2f81f7)](LICENSE) [![Node.js 24](https://img.shields.io/badge/node-24-3c873a)](docs/running.md) [![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6)](tsconfig.json)

Ask anything about the videos of a YouTube channel and get the answer with the exact minute it was said.

https://github.com/user-attachments/assets/798374d9-b0f1-4e13-b7d4-1577b8c11994

Yousaid turns the captions of a channel into a search base that understands meaning. You pick a channel and ask a question in plain language. The answer comes with citations that open the video at the moment the subject was spoken. You can also explore the whole channel as a 3D map and see statistics about what is said the most and when.

The interface is in Portuguese (pt-BR). The code, the docs and the project itself are in English.

## What it does

- **Questions with citations and exact minute.** The answer is written from the videos of the channel, and the citations take you to the moment the subject was said.
- **Deep mode.** Instead of a fixed search, an agent investigates the base in several steps, and you follow every query live.
- **3D vector space.** Every passage of the channel becomes a point in a space you can navigate. Select a passage, walk the trajectory of a video and project a search onto the map.
- **Topic fog.** The subjects of the channel show up as regions of the space, labeled with the words that define each one.
- **When was it said.** Type a word or a subject and see when it appears, how many times and in which videos, by year or by month, and compare it with another term.
- **Many channels.** Switch channels from the selector and ask again, each channel with its own base.
- **Indexing.** A queue that downloads captions, transcribes videos without captions with Whisper and indexes everything, with a daily refresh for new videos.

## Screenshots

| | |
|---|---|
| ![Answer with citations and timestamps](docs/media/query.png) | ![Deep mode with question suggestions](docs/media/deep-mode.png) |
| An answer with citations that open the video at the right minute | Deep mode on, with question suggestions |
| ![3D vector space with a selected passage](docs/media/vector-space.png) | ![Trajectory of a video through the space](docs/media/trajectory.png) |
| The 3D vector space with a selected passage | The trajectory of a video moving through the space |
| ![Topic fog](docs/media/topic-fog.png) | ![Statistics and the When was it said view](docs/media/stats.png) |
| Topic fog over the space | Statistics and the "When was it said" view |

![Channel selector](docs/media/channel-switcher.png)

## How it works

1. The captions of each video are split into passages of 60 to 200 words. Each passage becomes a 1024 dimension vector with the [BGE-M3](https://huggingface.co/BAAI/bge-m3) model, stored in a local [LanceDB](https://lancedb.com) database.
2. When you ask, Gemini plans the search and the API looks up by meaning and by exact word. A reranker reorders the candidates.
3. Gemini writes the answer from the retrieved context only, citing the second of each statement. Questions about counts, lists of videos or dates also query the channel catalog through tools.
4. For the 3D map, UMAP projects the vectors into three dimensions, and an LLM free topic tree (k-means, hierarchical clustering and c-TF-IDF) names the regions.

The details are in [docs/architecture.md](docs/architecture.md).

## Tech stack

- **API.** Node.js, TypeScript and Fastify.
- **Interface.** React, Vite, Tailwind CSS, three.js and Motion.
- **AI.** Gemini to plan and answer, BGE-M3 for embeddings and a BGE reranker to reorder results.
- **py-embedder.** Python, FastAPI, sentence-transformers, UMAP and faster-whisper.
- **Data.** LanceDB and JSON files on disk.

## Getting started

You need Node.js 24, pnpm, Python 3.14 and a Gemini API key. A full walkthrough is in [docs/running.md](docs/running.md). In short.

```bash
pnpm install
cp .env.example .env        # fill in GEMINI_API_KEY

# py-embedder (see docs/running.md to create the .venv)
pnpm embedder               # port 8000
pnpm server                 # port 3000, in another terminal

pnpm ingest --channel @handle --limit 20
```

Then open `http://localhost:3000`. An NVIDIA GPU speeds up embeddings, reranking and UMAP, but it is not required.

## Admin access

The admin area (the channel collection, the indexing queue and telemetry) is hidden from visitors. There are two ways to get in.

**On the machine running the server.** Open `http://localhost:3000` (or `127.0.0.1`) directly in a browser on that same machine. A request counts as local only when the connection and the Host header are both loopback and no proxy header is present (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`, `True-Client-IP` or any `CF-*`).

**From anywhere, with a token.** Set `ADMIN_TOKEN` in `.env` to a long random value, at least 16 characters.

```bash
openssl rand -hex 32
```

Then open `https://your-host/?admin=<token>` once. The server sets an HttpOnly, SameSite=Strict cookie (Secure on HTTPS) that lasts 30 days and redirects you to the same page without the token in the URL. Open `/?admin=logout` to drop the cookie. Scripts and tools can send `Authorization: Bearer <token>` instead. Wrong tokens are rate limited per IP.

Without `ADMIN_TOKEN`, nothing remote is ever admin. A token shorter than 16 characters is ignored and the server logs a warning.

**Behind a reverse proxy.** The local rule looks at the connection, the Host header and the proxy headers. A proxy such as nginx or Caddy on the same machine reaches the API from loopback, and its default settings may rewrite the Host header and send no `X-Forwarded-*` headers, which would make visitors look local. In that setup, set `ADMIN_LOCAL=0` in `.env`. The local rule is then off and only the token gives admin. The Cloudflare Tunnel setup in [docs/running.md](docs/running.md) is safe as is, because every request carries `CF-*` headers.

## Project structure

```
src/
  api/          Fastify server, routes and protection
  core/         search, answers, deep mode, ingestion and the vector store
  cli/          ingest, query and audit commands
  web/          React interface
py-embedder/    Python server for embeddings, reranking, transcription, UMAP and statistics
deploy/examples systemd and Cloudflare Tunnel examples
docs/           architecture, running guide and media
data/           the indexed base, created on your machine and ignored by git
```

## Data and third party content

The transcripts and the videos belong to the channels that published them. This repository ships no transcripts and no indexed base, and the `data/` folder stays out of git. Whoever uses the project chooses the channels and does their own indexing.

The images and the demo video show public YouTube channels and videos only to illustrate how the project works.

## Responsible use

- Indexing downloads captions and audio from YouTube. Use it according to the YouTube terms of service and the rights of the people who made the content.
- Answers are generated by AI from automatic captions, which can contain mistakes. Check the cited passage in the video before treating an answer as correct.
- When you expose the project to the internet, set the per visitor limits and read the admin notes in [docs/running.md](docs/running.md).

## License

Released under the [MIT License](LICENSE).

## Contributing

The repository accepts issues but not pull requests. See [CONTRIBUTING.md](CONTRIBUTING.md).
