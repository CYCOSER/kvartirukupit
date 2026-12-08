import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { changePropertySlug, isPropertySlugTaken } from '../server/utils/property-slug';
import { lockPropertyRelations } from '../server/utils/property-relations';

const databaseUrl = process.env.RF39_TEST_DATABASE_URL;

function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

test('PostgreSQL property slugs preserve old links atomically and serialize competing renames', { skip: !databaseUrl, timeout: 180000 }, async t => {
  const url = new URL(databaseUrl!);
  const baseSchema = url.searchParams.get('schema') || '';
  assert.match(baseSchema, /^rf39_test_[a-z0-9_]+$/, 'Use a new rf39_test_* schema; application schemas are forbidden.');
  const schema = `${baseSchema}_slugs`;
  assert.ok(schema.length <= 63, 'The test schema must fit a PostgreSQL identifier.');
  url.searchParams.set('schema', schema);
  url.searchParams.set('connection_limit', '4');
  const isolatedUrl = url.href;
  const setup = new PrismaClient({ datasourceUrl: isolatedUrl });
  let created = false, client: PrismaClient | undefined;
  t.after(async () => {
    await client?.$disconnect();
    try {
      if (created) await setup.$executeRawUnsafe(`DROP SCHEMA "${schema}" CASCADE`);
    } finally { await setup.$disconnect(); }
  });
  // Refuse existing schemas; cleanup may only remove the schema this test creates.
  await setup.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
  created = true;
  await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('../node_modules/prisma/build/index.js', import.meta.url)), 'migrate', 'deploy',
    '--schema', fileURLToPath(new URL('../prisma/schema.prisma', import.meta.url)),
  ], { env: { ...process.env, DATABASE_URL: isolatedUrl }, timeout: 120000 });
  const db = client = new PrismaClient({ datasourceUrl: isolatedUrl });
  const create = (slug: string, published = true) => db.property.create({ data: {
    title: 'Проверка адреса', slug, type: 'complex', location: 'Калининград', readiness: '', finish: '',
    description: '', utilities: [], published,
  } });
  const rename = (id: string, slug: string) => db.$transaction(async tx => {
    await lockPropertyRelations(tx);
    const current = await tx.property.findUniqueOrThrow({ where: { id }, select: { id: true, slug: true } });
    await changePropertySlug(tx, current, slug);
    return tx.property.findUniqueOrThrow({ where: { id } });
  }, { maxWait: 10000, timeout: 10000 });

  await t.test('migration creates alias storage and repeated renames resolve directly to the latest property', async () => {
    assert.equal(await db.propertySlugAlias.count(), 0);
    const original = await create('original');
    await rename(original.id, 'middle');
    await rename(original.id, 'latest');
    const aliases = await db.propertySlugAlias.findMany({ where: { propertyId: original.id },
      include: { property: { select: { slug: true } } }, orderBy: { slug: 'asc' } });
    assert.deepEqual(aliases.map(row => [row.slug, row.property.slug]), [['middle', 'latest'], ['original', 'latest']]);
    await rename(original.id, 'original');
    assert.equal(await db.propertySlugAlias.findUnique({ where: { slug: 'original' } }), null);
    assert.deepEqual((await db.propertySlugAlias.findMany({ where: { propertyId: original.id }, orderBy: { slug: 'asc' } })).map(row => row.slug), ['latest', 'middle']);
    const count = await db.propertySlugAlias.count();
    await rename(original.id, 'original');
    assert.equal(await db.propertySlugAlias.count(), count, 'Repeating the current slug must not create another alias');
  });

  await t.test('current and historical names remain reserved even when their owner is unpublished', async () => {
    const owner = await create('draft-before', false), other = await create('another-property');
    await rename(owner.id, 'draft-current');
    for (const slug of ['draft-before', 'draft-current']) {
      await assert.rejects(rename(other.id, slug), { statusCode: 409 });
      await db.$transaction(async tx => {
        await lockPropertyRelations(tx);
        assert.equal(await isPropertySlugTaken(tx, slug), true);
        assert.equal(await isPropertySlugTaken(tx, slug, owner.id), false);
      });
    }
    assert.equal((await db.property.findUniqueOrThrow({ where: { id: other.id } })).slug, other.slug);
    assert.equal(await db.propertySlugAlias.findUnique({ where: { slug: other.slug } }), null);
  });

  await t.test('rollback restores both the canonical slug and an owned alias removed during a rename', async () => {
    const property = await create('rollback-before');
    await rename(property.id, 'rollback-current');
    await assert.rejects(db.$transaction(async tx => {
      await lockPropertyRelations(tx);
      const current = await tx.property.findUniqueOrThrow({ where: { id: property.id } });
      await changePropertySlug(tx, current, 'rollback-before');
      throw new Error('Cancel the surrounding edit');
    }), /Cancel the surrounding edit/);
    assert.equal((await db.property.findUniqueOrThrow({ where: { id: property.id } })).slug, 'rollback-current');
    assert.equal((await db.propertySlugAlias.findUniqueOrThrow({ where: { slug: 'rollback-before' } })).propertyId, property.id);
    assert.equal(await db.propertySlugAlias.findUnique({ where: { slug: 'rollback-current' } }), null);
  });

  await t.test('advisory lock makes simultaneous claims for one free URL produce one success and one conflict', async () => {
    const one = await create('concurrent-one'), two = await create('concurrent-two');
    const firstLocked = latch(), allowFirst = latch(), secondAttempted = latch();
    const first = db.$transaction(async tx => {
      await lockPropertyRelations(tx);
      firstLocked.release();
      await allowFirst.promise;
      const current = await tx.property.findUniqueOrThrow({ where: { id: one.id } });
      await changePropertySlug(tx, current, 'contested');
    }, { maxWait: 10000, timeout: 10000 });
    await Promise.race([firstLocked.promise, first]);
    const second = db.$transaction(async tx => {
      const [probe] = await tx.$queryRaw<{ locked: boolean }[]>`SELECT pg_try_advisory_xact_lock(hashtext('property-complex-relations')) AS locked`;
      assert.equal(probe!.locked, false, 'The first transaction must still hold the shared namespace lock');
      secondAttempted.release();
      await lockPropertyRelations(tx);
      const current = await tx.property.findUniqueOrThrow({ where: { id: two.id } });
      await changePropertySlug(tx, current, 'contested');
    }, { maxWait: 10000, timeout: 10000 });
    let probeError: unknown;
    try { await Promise.race([secondAttempted.promise, second]); }
    catch (error) { probeError = error; }
    finally { allowFirst.release(); }
    const results = await Promise.allSettled([first, second]);
    if (probeError) throw probeError;
    assert.equal(results[0]!.status, 'fulfilled');
    assert.equal(results[1]!.status, 'rejected');
    if (results[1]!.status === 'rejected') assert.equal(results[1]!.reason.statusCode, 409);
    assert.equal((await db.property.findUniqueOrThrow({ where: { slug: 'contested' } })).id, one.id);
    assert.equal((await db.propertySlugAlias.findUniqueOrThrow({ where: { slug: one.slug } })).propertyId, one.id);
    assert.equal((await db.property.findUniqueOrThrow({ where: { id: two.id } })).slug, two.slug);
    assert.equal(await db.propertySlugAlias.findUnique({ where: { slug: two.slug } }), null);
  });

  await t.test('deleting a property removes its aliases through the migration foreign key', async () => {
    const property = await create('delete-before');
    await rename(property.id, 'delete-current');
    await db.property.delete({ where: { id: property.id } });
    assert.equal(await db.propertySlugAlias.findUnique({ where: { slug: 'delete-before' } }), null);
  });
});
