import test from 'node:test';
import assert from 'node:assert/strict';
import type { Prisma } from '@prisma/client';
import { availablePropertySlug, changePropertySlug, isPropertySlugTaken } from '../server/utils/property-slug';

function fixture() {
  const properties = new Map([
    ['one', { id: 'one', slug: 'original', published: true }],
    ['two', { id: 'two', slug: 'occupied', published: false }],
  ]);
  const aliases = new Map([['old-occupied', 'two']]);
  const writes: string[] = [];
  const tx = {
    property: {
      findUnique: async ({ where }: any) => [...properties.values()].find(row => row.slug === where.slug) || null,
      update: async ({ where, data }: any) => {
        writes.push('property');
        const row = properties.get(where.id)!;
        Object.assign(row, data);
        return { ...row };
      },
    },
    propertySlugAlias: {
      findUnique: async ({ where }: any) => aliases.has(where.slug) ? { slug: where.slug, propertyId: aliases.get(where.slug) } : null,
      deleteMany: async ({ where }: any) => {
        writes.push('alias-delete');
        if (aliases.get(where.slug) === where.propertyId) aliases.delete(where.slug);
      },
      create: async ({ data }: any) => {
        assert.equal(aliases.has(data.slug), false, 'Historical slugs remain unique');
        writes.push('alias-create');
        aliases.set(data.slug, data.propertyId);
        return { ...data };
      },
    },
  } as unknown as Prisma.TransactionClient;
  return { tx, properties, aliases, writes };
}

test('slug namespace reserves current and historical names, including unpublished owners', async () => {
  const { tx } = fixture();
  assert.equal(await isPropertySlugTaken(tx, 'original'), true);
  assert.equal(await isPropertySlugTaken(tx, 'occupied'), true);
  assert.equal(await isPropertySlugTaken(tx, 'old-occupied'), true);
  assert.equal(await isPropertySlugTaken(tx, 'unused'), false);
  assert.equal(await isPropertySlugTaken(tx, 'old-occupied', 'two'), false);
  assert.equal(await isPropertySlugTaken(tx, 'old-occupied', 'one'), true);
});

test('repeated renames keep direct aliases and allow returning to an owned old URL', async () => {
  const { tx, properties, aliases } = fixture();
  const current = () => ({ ...properties.get('one')! });
  await changePropertySlug(tx, current(), 'second');
  await changePropertySlug(tx, current(), 'third');
  assert.equal(aliases.get('original'), 'one');
  assert.equal(aliases.get('second'), 'one');
  assert.equal(properties.get(aliases.get('original')!)!.slug, 'third');
  await changePropertySlug(tx, current(), 'original');
  assert.equal(aliases.has('original'), false);
  assert.equal(aliases.get('second'), 'one');
  assert.equal(aliases.get('third'), 'one');
  assert.equal(properties.get('one')!.slug, 'original');
});

test('same slug is a no-op and current or historical slugs owned by another object return 409 without writes', async () => {
  const { tx, properties, aliases, writes } = fixture();
  const current = { ...properties.get('one')! };
  await changePropertySlug(tx, current, 'original');
  for (const slug of ['occupied', 'old-occupied'])
    await assert.rejects(changePropertySlug(tx, current, slug), { statusCode: 409 });
  assert.deepEqual(writes, []);
  assert.equal(properties.get('one')!.slug, 'original');
  assert.deepEqual([...aliases], [['old-occupied', 'two']]);
});

test('draft renames reserve their old URLs for eventual publication', async () => {
  const { tx, properties, aliases } = fixture();
  await changePropertySlug(tx, { ...properties.get('two')! }, 'new-draft');
  assert.equal(aliases.get('occupied'), 'two');
  assert.equal(properties.get('two')!.published, false);
  assert.equal(await isPropertySlugTaken(tx, 'occupied', 'one'), true);
});

test('import slug generation avoids historical names and uncommitted batch names without exceeding 120 characters', async () => {
  const { tx, aliases } = fixture();
  assert.equal(await availablePropertySlug(tx, 'fresh'), 'fresh');
  assert.match(await availablePropertySlug(tx, 'old-occupied'), /^old-occupied-[a-f0-9]{8}$/);
  const reserved = new Set(['batch-item']);
  const first = await availablePropertySlug(tx, 'batch-item', reserved);
  reserved.add(first);
  const next = await availablePropertySlug(tx, 'batch-item', reserved);
  assert.equal(reserved.has(next), false);
  const long = 'a'.repeat(120);
  aliases.set(long, 'two');
  const generated = await availablePropertySlug(tx, long);
  assert.equal(generated.length, 120);
  assert.match(generated, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});

test('import slug generation stops after bounded collisions', async () => {
  let checks = 0;
  const tx = {
    property: { findUnique: async () => { checks++; return { id: 'taken' }; } },
    propertySlugAlias: { findUnique: async () => null },
  } as unknown as Prisma.TransactionClient;
  await assert.rejects(availablePropertySlug(tx, 'crowded'), { statusCode: 409 });
  assert.equal(checks, 10);
});
