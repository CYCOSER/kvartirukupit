import { createError, defineEventHandler, getRouterParam, readBody } from 'h3';
import { z } from 'zod';
import { updateAgentPropertySlug } from '../../../../../utils/agent-properties';

const slugSchema = z.object({ slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(120) }).strict();

export default defineEventHandler(async (event) => {
  const parsed = slugSchema.safeParse(await readBody(event));
  if (!parsed.success) throw createError({ statusCode: 400, statusMessage: 'Invalid slug', data: parsed.error.flatten() });
  return updateAgentPropertySlug(getRouterParam(event, 'id')!, parsed.data.slug);
});
