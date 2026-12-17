const isPublished = item => item?.visibility === 'published'

const one = relation => Array.isArray(relation) ? relation[0] : relation

function isClientVisiblePhase(phase) {
  return isPublished(phase)
}

function isClientVisibleActivity(activity) {
  return isPublished(activity) && isPublished(one(activity?.phase))
}

function isClientVisibleDocument(request) {
  if (!isPublished(request)) return false
  if (!request?.activity_id) return true

  return isClientVisibleActivity(one(request.activity))
}

/**
 * Părinții în pregătire care ascund un element publicat, în ordinea în care
 * trebuie publicați: întâi faza, apoi activitatea. Lista e goală când
 * elementul nu e publicat (atunci e doar „În pregătire”) sau când clientul îl
 * vede. Aceeași regulă ca funcțiile de mai sus, deci ca serverul (#152).
 *
 * @param {{ visibility?: string, activity_id?: string | null, activity?: any, phase?: any }} item
 * @param {'activity' | 'document'} kind
 * @returns {{ kind: 'phase' | 'activity', name: string }[]}
 */
function hiddenByParents(item, kind) {
  if (!isPublished(item)) return []
  const parents = []
  if (kind === 'activity') {
    const phase = one(item?.phase)
    if (!isPublished(phase)) parents.push({ kind: 'phase', name: phase?.name || '' })
    return parents
  }
  if (!item?.activity_id) return parents
  const activity = one(item.activity)
  const phase = one(activity?.phase)
  if (!isPublished(phase)) parents.push({ kind: 'phase', name: phase?.name || '' })
  if (!isPublished(activity)) parents.push({ kind: 'activity', name: activity?.name || '' })
  return parents
}

/**
 * Motivul, în cuvinte: „faza „X” e în pregătire”. `null` când nu e ascuns.
 * Merge în tooltip-ul ochiului tăiat: „Publicat, dar clientul nu-l vede: …”.
 *
 * @param {Parameters<typeof hiddenByParents>[0]} item
 * @param {'activity' | 'document'} kind
 * @returns {string | null}
 */
function clientHiddenReason(item, kind) {
  const parents = hiddenByParents(item, kind)
  if (parents.length === 0) return null
  const names = parents.map(parent => `${parent.kind === 'phase' ? 'faza' : 'activitatea'} „${parent.name || 'fără nume'}”`)
  return parents.length === 1 ? `${names[0]} e în pregătire` : `${names.join(' și ')} sunt în pregătire`
}

module.exports = {
  isPublished,
  isClientVisiblePhase,
  isClientVisibleActivity,
  isClientVisibleDocument,
  hiddenByParents,
  clientHiddenReason,
}
