import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createService, loadSettings, redact, type Settings } from './serve.ts';

const KEY = 'sk-test-SENTINEL-0123456789abcdef';
type Seen = { path: string; authorization: string | null; body: any };
const stops: Array<() => void> = [];
afterEach(() => { for (const stop of stops.splice(0)) stop(); });

/** A fake OpenAI: /embeddings answers `answer(body)`; records what it was sent. Vectors come back in reverse order, with `index`. */
function fakeOpenAI(answer?: (body: any) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const reversed = (body: any) => Response.json({ data: body.input.map((t: string, index: number) => ({ index, embedding: [Number(t) || 0, 0.5, 0.25] })).reverse() });
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      const body = req.method === 'POST' ? await req.json() : undefined;
      seen.push({ path, authorization: req.headers.get('authorization'), body });
      return path === '/v1/embeddings' ? (answer ?? reversed)(body) : new Response('not found', { status: 404 });
    },
  });
  stops.push(() => server.stop(true));
  return { baseUrl: `http://127.0.0.1:${server.port}/v1`, seen };
}

const settingsFor = (baseUrl: string, extra: Partial<Settings> = {}): Settings => ({ model: 'text-embedding-3-small', baseUrl, ...extra });
const call = (service: ReturnType<typeof createService>, path: string, body?: unknown) =>
  service.handle(new Request(`http://plugin${path}`, body === undefined ? undefined : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));

describe('the contract', () => {
  test('POST /embed sends the key as a bearer token, the model and the texts; vectors come back in input order', async () => {
    const openai = fakeOpenAI();
    const res = await call(createService(settingsFor(openai.baseUrl), KEY), '/embed', { texts: ['1', '2', '3'], type: 'query' });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ embeddings: [[1, 0.5, 0.25], [2, 0.5, 0.25], [3, 0.5, 0.25]], model: 'text-embedding-3-small', dimensions: 3 });
    expect(openai.seen[0]).toMatchObject({ path: '/v1/embeddings', authorization: `Bearer ${KEY}`, body: { model: 'text-embedding-3-small', input: ['1', '2', '3'] } });
  });

  test('a requested model wins over the configured one', async () => {
    const openai = fakeOpenAI();
    const body = await (await call(createService(settingsFor(openai.baseUrl), KEY), '/embed', { texts: ['1'], model: 'text-embedding-3-large' })).json();
    expect(body.model).toBe('text-embedding-3-large');
    expect(openai.seen[0].body.model).toBe('text-embedding-3-large');
  });

  test('a configured dimension is asked of OpenAI for the v3 models only', async () => {
    const openai = fakeOpenAI();
    const service = createService(settingsFor(openai.baseUrl, { dimensions: 256 }), KEY);
    await call(service, '/embed', { texts: ['1'] });
    await call(service, '/embed', { texts: ['1'], model: 'text-embedding-ada-002' });
    expect(openai.seen.map((s) => s.body.dimensions)).toEqual([256, undefined]);
  });

  test('a large request is split into batches of 256', async () => {
    const openai = fakeOpenAI();
    const texts = Array.from({ length: 300 }, (_, i) => String(i));
    const body = await (await call(createService(settingsFor(openai.baseUrl), KEY), '/embed', { texts })).json();
    expect(openai.seen.map((s) => s.body.input.length)).toEqual([256, 44]);
    expect(body.embeddings.map((v: number[]) => v[0])).toEqual(texts.map(Number));
  });

  test('GET /health and GET /info need neither the key nor the network for a known model', async () => {
    const openai = fakeOpenAI();
    const service = createService(settingsFor(openai.baseUrl), undefined);
    expect(await (await call(service, '/health')).json()).toEqual({ status: 'ok' });
    expect(await (await call(service, '/info')).json()).toEqual({ contract: 1, models: [{ name: 'text-embedding-3-small', dimensions: 1536, maxBatch: 256 }] });
    expect(openai.seen).toHaveLength(0);
  });

  test('GET /info for a model it does not know probes once, with the key', async () => {
    const openai = fakeOpenAI();
    const service = createService(settingsFor(openai.baseUrl, { model: 'my-embedder' }), KEY);
    expect((await (await call(service, '/info')).json()).models).toEqual([{ name: 'my-embedder', dimensions: 3, maxBatch: 256 }]);
    await call(service, '/info');
    expect(openai.seen).toHaveLength(1);
  });

  test('bad requests are 400 and unknown paths 404', async () => {
    const service = createService(settingsFor(fakeOpenAI().baseUrl), KEY);
    expect((await call(service, '/embed', { texts: 'a' })).status).toBe(400);
    expect((await call(service, '/embed', { texts: [1] })).status).toBe(400);
    expect((await call(service, '/embed', { texts: ['a'], model: '' })).status).toBe(400);
    expect((await call(service, '/nope')).status).toBe(404);
  });
});

describe('errors are non-2xx with { error }', () => {
  test('429 and 5xx are retryable (429, 503); 400 is not (502); a wrong vector count is 502', async () => {
    const cases: Array<[number, number]> = [[429, 429], [500, 503], [503, 503], [400, 502], [404, 502]];
    for (const [upstream, expected] of cases) {
      const openai = fakeOpenAI(() => Response.json({ error: { message: 'because' } }, { status: upstream }));
      const res = await call(createService(settingsFor(openai.baseUrl), KEY), '/embed', { texts: ['a'] });
      expect([upstream, res.status]).toEqual([upstream, expected]);
      expect((await res.json()).error).toContain('because');
    }
    const short = fakeOpenAI(() => Response.json({ data: [{ index: 0, embedding: [1] }] }));
    expect((await call(createService(settingsFor(short.baseUrl), KEY), '/embed', { texts: ['a', 'b'] })).status).toBe(502);
  });

  test('OpenAI not reachable is 503 (retryable)', async () => {
    const dead = fakeOpenAI(); const url = dead.baseUrl; stops.pop()!();
    expect((await call(createService(settingsFor(url), KEY), '/embed', { texts: ['a'] })).status).toBe(503);
  });

  test('no key: /embed is a 500 that names the variable, not 503, and OpenAI is never called', async () => {
    const openai = fakeOpenAI();
    const res = await call(createService(settingsFor(openai.baseUrl), ''), '/embed', { texts: ['a'] });
    expect(res.status).toBe(500);
    expect((await res.json()).error).toContain('OPENAI_API_KEY');
    expect(openai.seen).toHaveLength(0);
  });
});

describe('the key never leaves', () => {
  test('no answer carries it: success, 401, an upstream error that echoes it, a mangled key, an unreachable host', async () => {
    const echo = (status: number, message: string) => fakeOpenAI(() => Response.json({ error: { message } }, { status }));
    const upstreams = [
      fakeOpenAI(),
      echo(401, `Incorrect API key provided: ${KEY}. You can find your API key at https://platform.openai.com/account/api-keys.`),
      echo(400, `bad request for key ${KEY} (Bearer ${KEY})`),
      echo(429, 'Incorrect API key provided: sk-proj-abcdef123456XYZ'),
      echo(500, `server error ${KEY}`),
    ];
    const answers: string[] = [];
    for (const openai of upstreams) {
      const service = createService(settingsFor(openai.baseUrl), KEY);
      for (const path of ['/health', '/info']) answers.push(await (await call(service, path)).text());
      const res = await call(service, '/embed', { texts: ['1'] });
      answers.push(`${res.status} ${await res.text()}`);
    }
    const dead = fakeOpenAI(); const url = dead.baseUrl; stops.pop()!();
    answers.push(await (await call(createService(settingsFor(url), KEY), '/embed', { texts: ['1'] })).text());
    expect(answers.length).toBeGreaterThan(10);
    for (const answer of answers) { expect(answer).not.toContain(KEY); expect(answer).not.toMatch(/sk-[A-Za-z0-9]/); }
  });

  test('redact removes the key, anything shaped like one, and bearer values', () => {
    expect(redact(`a ${KEY} b`, KEY)).toBe('a [redacted] b');
    expect(redact('key sk-proj-abcdef123456 here')).toBe('key [redacted] here');
    expect(redact('Authorization: Bearer abc.def-123')).toBe('Authorization: Bearer [redacted]');
    expect(redact('nothing to hide', KEY)).toBe('nothing to hide');
  });

  test('the process prints no key: not on start, not when asked for /health and /info', async () => {
    const child = Bun.spawn(['bun', 'serve.ts'], { cwd: import.meta.dir, env: { ...process.env, OPENAI_API_KEY: KEY, ARRA_PLUGIN_PORT: '0' }, stdout: 'pipe', stderr: 'pipe' });
    try {
      const reader = child.stdout.getReader();
      const first = new TextDecoder().decode((await reader.read()).value);
      const port = /127\.0\.0\.1:(\d+)/.exec(first)?.[1];
      expect(port).toBeDefined();
      const info = await (await fetch(`http://127.0.0.1:${port}/info`)).text();
      expect(await (await fetch(`http://127.0.0.1:${port}/health`)).json()).toEqual({ status: 'ok' });
      expect(`${first}${info}`).not.toContain(KEY);
      child.kill();
      const rest = (await new Response(child.stderr).text()) + new TextDecoder().decode((await reader.read()).value ?? new Uint8Array());
      expect(rest).not.toContain(KEY);
    } finally { child.kill(); }
  });
});

describe('settings from plugin.json', () => {
  const write = (config: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), 'embed-openai-'));
    writeFileSync(join(dir, 'plugin.json'), JSON.stringify({ name: 'x', config }));
    stops.push(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, 'plugin.json');
  };

  test('the repo\'s own plugin.json loads, and carries no key', () => {
    expect(loadSettings()).toMatchObject({ model: 'text-embedding-3-small', baseUrl: 'https://api.openai.com/v1' });
  });

  test('a config that carries a key is refused, whatever the field is called', () => {
    for (const field of ['apiKey', 'api_key', 'OPENAI_API_KEY', 'token', 'secret', 'authorization']) {
      expect(() => loadSettings(write({ [field]: KEY }))).toThrow(/no key belongs in plugin.json/);
    }
  });

  test('model, dimensions and baseUrl are checked', () => {
    expect(loadSettings(write({ model: 'text-embedding-3-large', dimensions: 1024, baseUrl: 'http://127.0.0.1:9/v1/' }))).toMatchObject({ model: 'text-embedding-3-large', dimensions: 1024, baseUrl: 'http://127.0.0.1:9/v1' });
    expect(() => loadSettings(write({ baseUrl: 'api.openai.com' }))).toThrow(/config.baseUrl/);
    expect(() => loadSettings(write({ baseUrl: 'https://user:pw@host/v1' }))).toThrow(/credentials/);
    expect(() => loadSettings(write({ model: '' }))).toThrow(/config.model/);
    expect(() => loadSettings(write({ dimensions: 1.5 }))).toThrow(/config.dimensions/);
  });
});
