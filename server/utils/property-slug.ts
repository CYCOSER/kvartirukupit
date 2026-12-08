import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { createError } from 'h3';

// Callers hold lockPropertyRelations so current and historical slugs share one namespace.
export async function isPropertySlugTaken(tx: Prisma.TransactionClient, slug: string, exceptPropertyId?: string): Promise<boolean> {
  const [property, alias] = await Promise.all([
    tx.property.findUnique({ where: { slug }, select: { id: true } }),
    tx.propertySlugAlias.findUnique({ where: { slug }, select: { propertyId: true } }),
  ]);
  return !!((property && property.id !== exceptPropertyId) || (alias && alias.propertyId !== exceptPropertyId));
}

export async function availablePropertySlug(tx: Prisma.TransactionClient, preferred: string, reserved?: ReadonlySet<string>): Promise<string> {
  let slug = preferred;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (!reserved?.has(slug) && !await isPropertySlugTaken(tx, slug)) return slug;
    slug = `${preferred.slice(0, 111).replace(/-+$/, '')}-${randomUUID().slice(0, 8)}`;
  }
  throw createError({ statusCode: 409, statusMessage: 'Slug already exists', data: { message: 'Не удалось выбрать свободный адрес объекта. Повторите импорт.' } });
}

export async function changePropertySlug(tx: Prisma.TransactionClient, current: { id: string; slug: string }, nextSlug: string): Promise<void> {
  if (current.slug === nextSlug) return;
  if (await isPropertySlugTaken(tx, nextSlug, current.id))
    throw createError({ statusCode: 409, statusMessage: 'Slug already exists', data: { message: 'Этот адрес уже используется другим объектом или сохранён для его старой ссылки.' } });
  await tx.propertySlugAlias.deleteMany({ where: { slug: nextSlug, propertyId: current.id } });
  await tx.propertySlugAlias.create({ data: { slug: current.slug, propertyId: current.id } });
  await tx.property.update({ where: { id: current.id }, data: { slug: nextSlug } });
}
