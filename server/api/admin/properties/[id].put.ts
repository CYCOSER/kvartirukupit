import { parsePropertyUpdate, mergePropertyUpdate, propertyEditFields } from '~/shared/property-edit';
import { rf39ManualBaseline } from '~/shared/rf39-feed-merge';
import { lockPropertyRelations, validatePropertyRelation, propertyFeatureSelect } from '../../../utils/property-relations';
import { validatePropertyFeatureSelection } from '../../../utils/property-features';
import { syncPropertyFeatureTags } from '../../../utils/tag-assignments';
import { changePropertySlug } from '../../../utils/property-slug';
export default defineEventHandler(async (event) => {
  let submitted: ReturnType<typeof parsePropertyUpdate>;
  try { submitted = parsePropertyUpdate(await readBody(event)); }
  catch {
    throw createError({ statusCode: 400, statusMessage: 'Invalid property' });
  }
  const id = getRouterParam(event, 'id')!;
  return db.$transaction(async (tx) => {
    await lockPropertyRelations(tx);
    const existing = await tx.property.findUnique({ where: { id }, include: { features: propertyFeatureSelect } });
    if (!existing)
      throw createError({ statusCode: 404, statusMessage: 'Not found' });
    let data: ReturnType<typeof mergePropertyUpdate>;
    const current = { ...existing, featureIds: existing.features.map(feature => feature.id) };
    try { data = mergePropertyUpdate(current, submitted); }
    catch {
      throw createError({ statusCode: 409, data: { message: 'Объект изменился во время редактирования. Обновите страницу и проверьте связанные поля.' } });
    }
    await validatePropertyRelation(tx, data, existing);
    await validatePropertyFeatureSelection(tx, data, existing);
    await changePropertySlug(tx, existing, data.slug);
    const edited = propertyEditFields.filter(field => JSON.stringify(current[field]) !== JSON.stringify(data[field]));
    const { featureIds, ...fields } = data;
    const property = await tx.property.update({
      where: { id },
      data: { ...fields, ...(featureIds !== undefined ? { features: { set: featureIds.map(id => ({ id })) } } : {}), ...(existing.sourceId?.startsWith('rf39:') && edited.length
        ? { rf39Baseline: JSON.parse(JSON.stringify(rf39ManualBaseline(existing.rf39Baseline, edited))) } : {}) },
      include: { images: { orderBy: { order: 'asc' } }, features: propertyFeatureSelect },
    });
    if (submitted.changedFields === undefined || submitted.changedFields.includes('featureIds'))
      await syncPropertyFeatureTags(tx, property.id, property.features.map(feature => feature.id));
    return property;
  });
});
