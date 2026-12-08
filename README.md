# arra-embed-openai

An embedding service for [arra-oracle](https://github.com/Soul-Brews-Studio/arra-oracle-v3): it serves the embedder contract (`POST /embed`, `GET /health`, `GET /info`) over OpenAI's embeddings API. Once installed, arra registers it as the embedding service `embed:arra-embed-openai`, and any collection can choose it. It owns the OpenAI key; arra core never reads one.

## Install

```
maw plugin install Soul-Brews-Studio/arra-embed-openai
arra plugin install Soul-Brews-Studio/arra-embed-openai
```

Update: `maw plugin update arra-embed-openai`

## Quick start

Set the key in the environment of the process that runs arra (never in a file in this repo), restart arra, then check:

```
export OPENAI_API_KEY=...            # in the shell or service unit that starts arra
curl http://127.0.0.1:47778/api/vector/embedders
curl -X POST http://127.0.0.1:47778/api/vector/embedders/embed:arra-embed-openai/test
```

Make a collection use it (Studio: Vector, Embedders; or the API):

```
curl -X PUT http://127.0.0.1:47778/api/vector/config/my-collection \
  -H 'content-type: application/json' -d '{"embedderService":"embed:arra-embed-openai"}'
```

| Route | What it does |
|---|---|
| `POST /embed` | `{ "texts": [...], "type": "query" \| "passage", "model": "<optional>" }` gives `{ "embeddings": [[...]], "model", "dimensions" }`, one vector per text, same order |
| `GET /health` | `{ "status": "ok" }` while the server is up. It does not call OpenAI: arra waits for it to autostart the plugin |
| `GET /info` | `{ "contract": 1, "models": [{ "name", "dimensions", "maxBatch" }] }`. Dimensions of the three known models are built in; another model is probed once |

Behind arra the routes are at `/api/plugins/arra-embed-openai/server/...`.

## Configuration

Settings are the `config` block of `plugin.json` (checked by its `configSchema`).

| Key | Default | Meaning |
|---|---|---|
| `model` | `text-embedding-3-small` | the model used when a request names none (`text-embedding-3-large` and `text-embedding-ada-002` are known) |
| `dimensions` | the model's own | shorten the vectors (sent to OpenAI for `text-embedding-3-*` only) |
| `baseUrl` | `https://api.openai.com/v1` | an OpenAI-compatible endpoint; the key is sent to it |

| Environment | Meaning |
|---|---|
| `OPENAI_API_KEY` | **required for `/embed`.** The only place the key is read from |

## Key safety

- The key comes from `OPENAI_API_KEY` in the plugin's environment and nowhere else. A `config` that carries a field named like a key (`apiKey`, `token`, `secret`, ...) is refused at start.
- It is never written to a file, never logged, and never in an answer: `/info` lists models only, and every error text is cleaned of the key and of anything shaped like `sk-...` before it leaves. OpenAI's 401 becomes a fixed message that names the variable, not the value.
- Without a key, `/health` and `/info` for a known model still answer, and `/embed` answers `500` naming `OPENAI_API_KEY`.

## Notes

- A collection keeps one model and one dimension. Pointing it at a service that reports another dimension is refused before anything is written; reindex into a new collection instead.
- Errors are non-2xx with `{ "error": "..." }`. `429` and `503` (rate limit, OpenAI down) are retryable; a rejected key, a bad model or a bad request is `502` and is not.
- Requests go to OpenAI in batches of 256 texts. Texts leave the machine: use this service only for content you are willing to send to OpenAI.
- If the plugin is uninstalled, a collection that chose it turns `degraded` and search answers from full text until another service is chosen.

## Development

```
git clone https://github.com/Soul-Brews-Studio/arra-embed-openai
cd arra-embed-openai
just test      # bun test, against a fake OpenAI: no network, no real key
just check     # the server file builds
just serve     # PORT=47902 OPENAI_API_KEY=... bun serve.ts
```

Versioning: CalVer `yy.m.d-alpha.HMM`, `just calver` to bump.
