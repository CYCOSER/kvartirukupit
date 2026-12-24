import { createError, defineEventHandler, readBody } from 'h3';
import { z } from 'zod';
import { propertySchema } from '../../../../../shared/property';
import { agentPropertySelect } from '../../../../utils/agent-properties';
import { db } from '../../../../utils/db';
import { validateNewProperty } from '../../../../utils/property-relations';

// Keep the agent's field allowlist separate from the broader admin form.
const draftSchema = z.record(z.enum([
  'type', 'title', 'slug', 'location', 'address', 'latitude', 'longitude',
  'description', 'status', 'readiness', 'finish', 'utilities', 'seaDistance',
  'area', 'bedrooms', 'floors', 'availableFloors', 'housingMarket', 'complexId', 'published',
]), z.unknown()).transform(input => ({
  status: 'available', readiness: 'Уточняется', finish: 'Уточняется',
  description: '', utilities: [], area: null, bedrooms: null, floors: null,
  price: null, landArea: null, published: false, featured: false, demo: false,
  ...input,
})).pipe(propertySchema).refine(data => !data.published, {
  path: ['published'], message: 'Можно создавать только черновики',
});

export default defineEventHandler(async (event) => {
  const parsed = draftSchema.safeParse(await readBody(event));
  if (!parsed.success)
    throw createError({ statusCode: 400, statusMessage: 'Invalid property', data: parsed.error.flatten() });
  return db.$transaction(async (tx) => {
    await validateNewProperty(tx, parsed.data);
    return tx.property.create({ data: parsed.data, select: agentPropertySelect });
  });
});
