import test from 'node:test';
import assert from 'node:assert/strict';
import { createApp, createError, createRouter, defineEventHandler, getRouterParam, toWebHandler } from 'h3';

test('public lookup returns the current slug for old links and hides unpublished or missing objects', async (t) => {
  const property = { id: 'one', slug: 'current', title: 'ЖК Тест', type: 'complex', published: true,
    description: 'Описание', images: [], complex: null, apartments: [] };
  const aliases = ['original', 'intermediate'];
  const globals = globalThis as any;
  const replacements = {
    defineEventHandler, getRouterParam, createError,
    db: { property: { findFirst: async ({ where }: any) => {
      assert.equal(where.published, true, 'Historical links must never expose drafts');
      assert.equal(where.OR.length, 2);
      const currentMatch = where.OR[0].slug === property.slug;
      const aliasMatch = aliases.includes(where.OR[1].slugAliases.some.slug);
      return property.published && (currentMatch || aliasMatch) ? { ...property } : null;
    } } },
  };
  const originals = Object.keys(replacements).map(name => [name, globals[name]] as const);
  Object.assign(globals, replacements);
  t.after(() => {
    for (const [name, value] of originals) {
      if (value === undefined) delete globals[name];
      else globals[name] = value;
    }
  });
  const { default: handler } = await import('../server/api/properties/[slug].get');
  const handle = toWebHandler(createApp().use(createRouter().get('/properties/:slug', handler)));
  const request = (slug: string) => handle(new Request('http://localhost/properties/' + slug));
  for (const slug of ['current', ...aliases]) {
    const response = await request(slug);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).slug, 'current');
  }
  assert.equal((await request('missing')).status, 404);
  property.published = false;
  for (const slug of ['current', ...aliases]) assert.equal((await request(slug)).status, 404);
});
