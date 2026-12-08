/**
 * arra-embed-openai: the embedder contract (arra-oracle docs/design/embedder-contract.md, version 1) over OpenAI's embeddings API.
 *
 *   POST /embed   { texts, type?, model? } -> { embeddings, model, dimensions }
 *   GET  /health  -> { status: "ok" }       the server is up (it does not call OpenAI: arra waits for this to autostart it)
 *   GET  /info    -> { contract: 1, models: [{ name, dimensions, maxBatch }] }
 *
 * THE KEY: `OPENAI_API_KEY` in this process's environment, and nowhere else. It is not a config field (a config that
 * carries one is refused), it is never logged, and it is never put in an answer: /info lists models only, and every
 * error text is cleaned of the key and of anything shaped like one before it leaves (`redact`).
 * Errors are non-2xx with { error }. 429 and 503 are retryable; anything else is not.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface Settings { model: string; dimensions?: number; baseUrl: string }

const MAX_BATCH = 256;
const TIMEOUT_MS = 30_000;
const DEFAULTS: Settings = { model: 'text-embedding-3-small', baseUrl: 'https://api.openai.com/v1' };
const KNOWN_DIMENSIONS: Record<string, number> = { 'text-embedding-3-small': 1536, 'text-embedding-3-large': 3072, 'text-embedding-ada-002': 1536 };
const KEY_FIELDS = /key|token|secret|authorization|password/i;

/** Read and check the `config` block of a plugin.json. A key-like field is refused: the key comes from the environment. */
export function loadSettings(path = join(import.meta.dir, 'plugin.json')): Settings {
  const config = (JSON.parse(readFileSync(path, 'utf8')).config ?? {}) as Record<string, unknown>;
  const field = Object.keys(config).find((name) => KEY_FIELDS.test(name));
  if (field) throw new Error(`config.${field}: no key belongs in plugin.json. Set OPENAI_API_KEY in the environment of the process that runs arra`);
  const settings = { ...DEFAULTS, ...config } as Settings;
  let url: URL;
  try { url = new URL(settings.baseUrl); } catch { throw new Error(`config.baseUrl must be an http(s) URL, got: ${settings.baseUrl}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`config.baseUrl must be an http(s) URL, got: ${settings.baseUrl}`);
  if (url.username || url.password || url.search) throw new Error('config.baseUrl must not carry credentials or a query');
  if (typeof settings.model !== 'string' || !settings.model.trim()) throw new Error('config.model must be a non-empty string');
  if (settings.dimensions !== undefined && !(Number.isInteger(settings.dimensions) && settings.dimensions > 0)) throw new Error('config.dimensions must be a positive integer');
  return { ...settings, baseUrl: settings.baseUrl.replace(/\/+$/, '') };
}

/** Text that may go into an answer or a log: the key, anything shaped like one, and bearer values are removed. */
export function redact(text: string, key?: string): string {
  let out = key ? text.split(key).join('[redacted]') : text;
  out = out.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[redacted]').replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]');
  return out;
}

class Upstream extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function createService(settings: Settings, apiKey: string | undefined, fetcher: Fetch = fetch) {
  const key = apiKey?.trim() || undefined;
  const dimensions = new Map<string, number>(settings.dimensions ? [[settings.model, settings.dimensions]] : Object.entries(KNOWN_DIMENSIONS));
  const clean = (text: string) => redact(text, key);

  /** One call to POST {baseUrl}/embeddings. Vectors come back in input order. */
  async function openaiEmbed(model: string, input: string[]): Promise<number[][]> {
    if (!key) throw new Upstream(500, 'OPENAI_API_KEY is not set in the plugin environment');
    let res: Response;
    try {
      res = await fetcher(`${settings.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
        body: JSON.stringify({ model, input, ...(settings.dimensions && model.startsWith('text-embedding-3') && { dimensions: settings.dimensions }) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new Upstream(503, clean(`OpenAI is not reachable: ${error instanceof Error ? error.message : String(error)}`));
    }
    if (!res.ok) {
      if (res.status === 401 || res.status === 403) throw new Upstream(502, `OpenAI rejected the API key (HTTP ${res.status}): check OPENAI_API_KEY in the plugin environment`);
      const detail = ((await res.json().catch(() => ({}))) as { error?: { message?: string } }).error?.message ?? `HTTP ${res.status}`;
      const status = res.status === 429 ? 429 : res.status >= 500 ? 503 : 502;
      throw new Upstream(status, clean(`OpenAI answered ${res.status}: ${detail}`));
    }
    const data = ((await res.json().catch(() => ({}))) as { data?: Array<{ embedding?: unknown; index?: number }> }).data;
    const vectors = Array.isArray(data) ? [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0)).map((item) => item.embedding) : [];
    const valid = vectors.length === input.length && vectors.every((v) => Array.isArray(v) && v.length > 0 && v.every((n) => Number.isFinite(n)));
    if (!valid) throw new Upstream(502, `OpenAI returned an unusable embeddings array for ${input.length} text(s)`);
    return vectors as number[][];
  }

  async function dimensionOf(model: string): Promise<number> {
    const known = dimensions.get(model);
    if (known) return known;
    const [vector] = await openaiEmbed(model, ['dimension probe']);
    dimensions.set(model, vector.length);
    return vector.length;
  }

  async function embed(req: Request): Promise<Response> {
    const body = await req.json().catch(() => undefined) as { texts?: unknown; input?: unknown; model?: unknown } | undefined;
    const texts = body?.texts ?? body?.input;
    if (!Array.isArray(texts) || texts.some((t) => typeof t !== 'string')) return Response.json({ error: 'texts must be an array of strings' }, { status: 400 });
    if (body?.model !== undefined && (typeof body.model !== 'string' || !body.model.trim())) return Response.json({ error: 'model must be a non-empty string' }, { status: 400 });
    const model = (body?.model as string | undefined)?.trim() || settings.model;
    const embeddings: number[][] = [];
    for (let i = 0; i < texts.length; i += MAX_BATCH) embeddings.push(...await openaiEmbed(model, (texts as string[]).slice(i, i + MAX_BATCH)));
    if (embeddings[0] && !settings.dimensions) dimensions.set(model, embeddings[0].length);
    return Response.json({ embeddings, model, dimensions: embeddings[0]?.length ?? dimensions.get(model) ?? 0 });
  }

  async function handle(req: Request): Promise<Response> {
    const { pathname } = new URL(req.url);
    try {
      if (req.method === 'GET' && pathname === '/health') return Response.json({ status: 'ok' });
      if (req.method === 'GET' && pathname === '/info') {
        return Response.json({ contract: 1, models: [{ name: settings.model, dimensions: await dimensionOf(settings.model), maxBatch: MAX_BATCH }] });
      }
      if (req.method === 'POST' && pathname === '/embed') return await embed(req);
      return Response.json({ error: 'not found' }, { status: 404 });
    } catch (error) {
      if (error instanceof Upstream) return Response.json({ error: error.message }, { status: error.status });
      return Response.json({ error: clean(error instanceof Error ? error.message : String(error)) }, { status: 500 });
    }
  }
  return { handle };
}

/** Start on `port` (the plugin host passes PORT / ARRA_PLUGIN_PORT). Port 0 picks a free one. */
export function serve(settings: Settings, apiKey: string | undefined, port: number) {
  return Bun.serve({ hostname: '127.0.0.1', port, fetch: createService(settings, apiKey).handle });
}

if (import.meta.main) {
  const server = serve(loadSettings(), process.env.OPENAI_API_KEY, Number(process.env.ARRA_PLUGIN_PORT ?? process.env.PORT ?? 0));
  console.log(`arra-embed-openai listening on 127.0.0.1:${server.port}${process.env.OPENAI_API_KEY?.trim() ? '' : ' (OPENAI_API_KEY is not set: /embed will answer 500)'}`);
}
