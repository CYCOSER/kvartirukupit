import { propertySchema } from '~/shared/property';
import { lockPropertyRelations, validatePropertyRelation, propertyFeatureSelect } from '../../../utils/property-relations';
import { validatePropertyFeatureSelection } from '../../../utils/property-features';
import { syncPropertyFeatureTags } from '../../../utils/tag-assignments';
import { isPropertySlugTaken } from '../../../utils/property-slug';
export default defineEventHandler(async (event) => {
  const parsed = propertySchema.safeParse(await readBody(event));
  if (!parsed.success)
    throw createError({ statusCode: 400, statusMessage: 'Invalid property' });
  return db.$transaction(async (tx) => {
    await lockPropertyRelations(tx);
    if (await isPropertySlugTaken(tx, parsed.data.slug))
      throw createError({ statusCode: 409, statusMessage: 'Slug already exists' });
    await validatePropertyRelation(tx, parsed.data);
    await validatePropertyFeatureSelection(tx, parsed.data);
    const { featureIds, ...data } = parsed.data;
    const property = await tx.property.create({
      data: { ...data, features: { connect: (featureIds ?? []).map(id => ({ id })) } },
      include: { images: true, features: propertyFeatureSelect },
    });
    await syncPropertyFeatureTags(tx, property.id, property.features.map(feature => feature.id));
    return property;
  });
});
