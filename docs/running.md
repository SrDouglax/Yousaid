# Running Yousaid

This guide takes you from zero to a question answered. Yousaid has two processes, the API with the site (Node) and py-embedder (Python), which handles embeddings, reranking, transcription, UMAP and statistics.

## Requirements

- Node.js 24 and pnpm. The project was developed and tested on Node 24.
- Python 3.14 for py-embedder. It is the version it was tested with.
- A Gemini API key, created at https://aistudio.google.com/apikey.
- ffmpeg and yt-dlp on the system, only if you will transcribe videos without captions with Whisper.
- An NVIDIA GPU is optional. Without it py-embedder uses the CPU, which is slower.

## 1. Node dependencies

```bash
pnpm install
cp .env.example .env
```

Open `.env` and fill in `GEMINI_API_KEY`. The other variables have default values and are explained in the file itself.

## 2. py-embedder

```bash
cd py-embedder
python3.14 -m venv .venv
source .venv/bin/activate

# PyTorch first, with the right build for your machine (see the top of requirements.txt)
pip install torch --index-url https://download.pytorch.org/whl/cpu

pip install -r requirements.txt
cd ..
```

To transcribe videos without captions, also install `requirements-optional.txt`. GPU UMAP uses cuML in a separate venv, `py-embedder/.venv-gpu-umap`. Without it the 3D space is computed on the CPU.

## 3. Start the two processes

In two terminals, from the project root.

```bash
pnpm embedder   # py-embedder on port 8000 (127.0.0.1)
pnpm server     # API and site on port 3000
```

On the first run py-embedder downloads the `BAAI/bge-m3` model, and the reranker on first use. The API needs py-embedder up for any search or indexing.

To develop the interface with hot reload, also run `pnpm dev`. Vite starts on port 5173 and proxies `/api` to port 3000. To serve the site from the API itself, run `pnpm build:client`, which generates `dist/client`.

## 4. Index a channel

There are two ways.

**From the interface.** Open `http://localhost:3000` on the same computer. Requests that come straight from the local machine, without a proxy in between, are treated as admin and unlock the channel collection, the indexing queue and telemetry. Use "Adicionar canal" (Add channel) and follow the queue. The interface is in Portuguese.

**From the command line.**

```bash
pnpm ingest --channel @handle --limit 20
```

`ingest` downloads the captions of the latest videos of the channel (default 5, adjustable with `--limit`) and indexes them. It does not use Whisper. Videos without captions are only transcribed by the queue in the interface, with py-embedder running and the optional dependencies installed.

The data lives in `data/`, which git ignores. See the structure in [architecture.md](architecture.md).

## 5. Ask

From the interface, pick the channel and ask. From the terminal.

```bash
pnpm run query --channel @handle "what does he say about panettone?"
```

Other useful commands.

```bash
pnpm run audit --channel @handle --refresh   # compares the channel video list with what is indexed
pnpm typecheck                               # tsc --noEmit
pnpm test                                    # tests for the admin access rules
pnpm build                                   # tsc and site build
```

## Admin access

Admin unlocks the channel collection, the indexing queue, telemetry and the limits exemption. There are two ways in.

**Local.** Open `http://localhost:3000` (or `127.0.0.1`) directly on the machine running the server. The request counts as local only when the connection and the Host header are loopback and no proxy header is present (`Forwarded`, `X-Forwarded-*`, `X-Real-IP`, `Via`, `True-Client-IP` or any `CF-*`).

**Remote, with a token.** Generate a strong value and put it in `.env`.

```bash
openssl rand -hex 32
```

```
ADMIN_TOKEN=<the value you generated>
```

The token needs at least 16 characters, otherwise it is ignored and the server logs a warning. Then open `https://your-host/?admin=<token>` once in your browser. The server sets an HttpOnly, SameSite=Strict cookie (Secure on HTTPS) for 30 days and redirects to the same page without the token in the URL. Open `/?admin=logout` to remove it. For scripts, send `Authorization: Bearer <token>` (the older `x-admin-token` header also works). Attempts at `/?admin=` are limited to 10 per minute per IP.

Without `ADMIN_TOKEN`, nothing remote is ever admin.

## Expose it on the internet

By default the API listens on `0.0.0.0`. To expose it with Cloudflare Tunnel, use `HOST=127.0.0.1` and follow the examples in `deploy/examples/`, which include the user systemd units and the tunnel configuration with sample values. Every request through the tunnel carries `CF-*` headers, so visitors are never treated as local.

If you use another reverse proxy on the same machine, such as nginx or Caddy, set `ADMIN_LOCAL=0` in `.env`. Such a proxy reaches the API from loopback, and with its default settings it can rewrite the Host header and send no `X-Forwarded-*` headers, which would make a visitor look local. With `ADMIN_LOCAL=0` the local rule is off and only `ADMIN_TOKEN` gives admin.

With the API exposed, tune the per visitor limits and the daily Gemini budget in `.env` (`LIMIT_*`, `GEMINI_DAILY_QUESTIONS`) and consider turning on Cloudflare Turnstile.
