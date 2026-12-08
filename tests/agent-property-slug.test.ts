import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createApp, createRouter, defineEventHandler, toNodeListener } from 'h3';
import { db } from '../server/utils/db';
import { requireAgent } from '../server/utils/agent-auth';
import patch from '../server/api/agent/v1/properties/[id]/slug.patch';

const token = 'slug-test-token-with-at-least-32-characters';
const app = createApp()
  .use(defineEventHandler(requireAgent))
  .use(createRouter().patch('/properties/:id/slug', patch));

async function fixture(t: TestContext) {
  const globals = globalThis as any;
  const originalConfig = globals.useRuntimeConfig;
  globals.useRuntimeConfig = () => ({ agentApiToken: token });
  t.after(() => {
    if (originalConfig === undefined) delete globals.useRuntimeConfig;
    else globals.useRuntimeConfig = originalConfig;
  });
  const current: Record<string, any> = {
    id: 'one', slug: 'rf39-old', title: 'Квартира', description: 'Описание', published: true,
    sourceId: 'rf39:123', sourceUrl: 'https://crm.example.com/123',
    rf39Baseline: { price: 5000000 }, updatedAt: new Date('2026-01-01'),
  };
  const records = [current, { id: 'two', slug: 'occupied' }];
  const aliases = new Map<string, string>([['old-other', 'two']]);
  const events: string[] = [];
  const findUnique = async ({ where, select }: any) => {
    events.push('read');
    const row = records.find(item => where.id ? item.id === where.id : item.slug === where.slug);
    if (!row) return null;
    return select ? Object.fromEntries(Object.keys(select).filter(key => key in row).map(key => [key, row[key]])) : { ...row };
  };
  const update = t.mock.fn(async ({ where, data }: any) => {
    const row = records.find(item => item.id === where.id)!;
    Object.assign(row, data);
    return { ...row };
  });
  const tx = {
    $executeRaw: async () => { events.push('lock'); return 1; },
    property: { findUnique, findUniqueOrThrow: findUnique, update },
    propertySlugAlias: {
      findUnique: async ({ where }: any) => aliases.has(where.slug) ? { propertyId: aliases.get(where.slug) } : null,
      create: async ({ data }: any) => { aliases.set(data.slug, data.propertyId); return data; },
      deleteMany: async ({ where }: any) => {
        if (aliases.get(where.slug) === where.propertyId) aliases.delete(where.slug);
        return { count: 1 };
      },
    },
  };
  const originalTransaction = db.$transaction;
  const transaction = t.mock.fn(async (callback: any) => callback(tx));
  db.$transaction = transaction as any;
  t.after(() => { db.$transaction = originalTransaction; });
  const server = createServer(toNodeListener(app));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const port = (server.address() as { port: number }).port;
  const request = (body: unknown, id = 'one', bearer = token) => {
    const json = JSON.stringify(body);
    return fetch(`http://127.0.0.1:${port}/properties/${id}/slug`, {
      method: 'PATCH',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(json)) },
      body: json,
    });
  };
  return { request, current, aliases, events, update, transaction };
}

test('authenticated slug PATCH preserves source fields and returns only agent content fields', async t => {
  const f = await fixture(t);
  const response = await f.request({ slug: 'kvartira-u-morya' });
  const result = await response.json();
  assert.equal(response.status, 200, JSON.stringify(result));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(result.slug, 'kvartira-u-morya');
  for (const key of ['sourceId', 'sourceUrl', 'rf39Baseline']) assert.equal(key in result, false);
  assert.equal(f.current.sourceId, 'rf39:123');
  assert.equal(f.current.sourceUrl, 'https://crm.example.com/123');
  assert.deepEqual(f.current.rf39Baseline, { price: 5000000 });
  assert.equal(f.current.description, 'Описание');
  assert.deepEqual(f.update.mock.calls[0]!.arguments[0], { where: { id: 'one' }, data: { slug: 'kvartira-u-morya' } });
  assert.equal(f.aliases.get('rf39-old'), 'one');
  assert.equal(f.events[0], 'lock');
});

test('slug PATCH is idempotent and supports returning to its own historical address', async t => {
  const f = await fixture(t);
  assert.equal((await f.request({ slug: 'rf39-old' })).status, 200);
  assert.equal(f.update.mock.callCount(), 0);
  assert.equal((await f.request({ slug: 'new-address' })).status, 200);
  assert.equal((await f.request({ slug: 'new-address' })).status, 200);
  assert.equal(f.update.mock.callCount(), 1);
  assert.equal((await f.request({ slug: 'rf39-old' })).status, 200);
  assert.equal(f.current.slug, 'rf39-old');
  assert.equal(f.aliases.has('rf39-old'), false);
  assert.equal(f.aliases.get('new-address'), 'one');
});

test('slug PATCH rejects current and historical addresses belonging to another object', async t => {
  const f = await fixture(t);
  for (const slug of ['occupied', 'old-other']) {
    assert.equal((await f.request({ slug })).status, 409);
  }
  assert.equal(f.current.slug, 'rf39-old');
  assert.equal(f.aliases.has('rf39-old'), false);
  assert.equal(f.update.mock.callCount(), 0);
});

test('invalid slug bodies and unauthorized PATCH never reach the database', async t => {
  const f = await fixture(t);
  for (const body of [{}, { slug: '' }, { slug: null }, { slug: 123 }, { slug: 'White' }, { slug: 'другое' },
    { slug: 'bad/slug' }, { slug: 'https://other.example' }, { slug: 'double--dash' }, { slug: ' spaced' },
    { slug: 'trailing ' }, { slug: 'x'.repeat(121) }, { slug: 'valid', sourceId: 'rewrite' }]) {
    assert.equal((await f.request(body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await f.request({ slug: 'valid' }, 'one', 'wrong-token')).status, 401);
  assert.equal(f.transaction.mock.callCount(), 0);
});

test('missing properties return 404; draft addresses can be edited without publishing', async t => {
  const f = await fixture(t);
  assert.equal((await f.request({ slug: 'valid' }, 'missing')).status, 404);
  f.current.published = false;
  const response = await f.request({ slug: 'draft-address' });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).published, false);
  assert.equal(f.current.published, false);
});
