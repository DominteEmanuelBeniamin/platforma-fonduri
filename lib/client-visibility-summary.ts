import { isClientVisibleActivity, isClientVisibleDocument, isClientVisiblePhase } from './client-visibility.js'

/**
 * Câte elemente vede clientul, din câte (#152): „Vizibil clientului: 7 din 12”.
 *
 * Se numără fazele, activitățile și cererile, după aceleași reguli ca serverul
 * (`lib/client-visibility.js`): o cerere publicată sub o activitate sau o fază
 * în pregătire nu se vede, deci nu intră la „vizibile”. Nu se numără cererile
 * închise și nici cele șterse: nu mai așteaptă nimic de la nimeni, iar una
 * rămasă în pregătire n-ar trebui să țină pe loc numărătoarea.
 *
 * Documentele trimise clientului (`is_outgoing`) au grupul lor, deci intră în
 * totalul proiectului și al grupului „trimise”, nu în al fazei.
 */
export type VisibilityCount = { visible: number; total: number }

type PhaseLike = {
  id: string
  name?: string | null
  visibility?: string | null
  activities?: ActivityLike[] | null
}
type ActivityLike = { id: string; name?: string | null; visibility?: string | null }
type RequestLike = {
  id: string
  visibility?: string | null
  status?: string | null
  deleted_at?: string | null
  is_outgoing?: boolean | null
  activity_id?: string | null
  activity?: unknown
}

export type ClientVisibilitySummary = {
  project: VisibilityCount
  byPhase: Map<string, VisibilityCount>
  general: VisibilityCount
  sent: VisibilityCount
}

const empty = (): VisibilityCount => ({ visible: 0, total: 0 })

function add(count: VisibilityCount, visible: boolean) {
  count.total++
  if (visible) count.visible++
}

/** Cererile care contează: nici șterse, nici închise. */
export function countsForVisibility(request: RequestLike) {
  return !request.deleted_at && request.status !== 'closed'
}

export function clientVisibilitySummary(phases: PhaseLike[], requests: RequestLike[]): ClientVisibilitySummary {
  const project = empty()
  const general = empty()
  const sent = empty()
  const byPhase = new Map<string, VisibilityCount>()
  const phaseOfActivity = new Map<string, string>()

  for (const phase of phases) {
    const count = empty()
    add(count, isClientVisiblePhase(phase))
    for (const activity of phase.activities ?? []) {
      phaseOfActivity.set(activity.id, phase.id)
      add(count, isClientVisibleActivity({ ...activity, phase }))
    }
    byPhase.set(phase.id, count)
  }

  for (const request of requests) {
    if (!countsForVisibility(request)) continue
    const visible = isClientVisibleDocument(request)
    if (request.is_outgoing) {
      add(sent, visible)
      continue
    }
    const phaseId = request.activity_id ? phaseOfActivity.get(request.activity_id) : undefined
    const target = phaseId ? byPhase.get(phaseId) : request.activity_id ? undefined : general
    if (target) add(target, visible)
  }

  for (const count of [...byPhase.values(), general, sent]) {
    project.visible += count.visible
    project.total += count.total
  }
  return { project, byPhase, general, sent }
}

/** „7 din 12” — numărul spus în cuvinte, ca să nu depindă de culoare. */
export function visibilityCountLabel(count: VisibilityCount) {
  return `${count.visible} din ${count.total}`
}

export type NotVisibleFilter = { phases: Set<string>; activities: Set<string>; requests: Set<string> }

/**
 * Filtrul „Doar ce nu vede clientul” (#152): ce se scoate din tabel. Rămâne
 * tot ce clientul nu vede încă (în pregătire sau ascuns de un părinte), plus
 * părinții care au dedesubt ceva ascuns: o activitate vizibilă cu o cerere în
 * pregătire rămâne, ca cererea să aibă unde sta. Cererile închise ies: nu mai
 * așteaptă nimic de la nimeni.
 */
export function notVisibleFilter(phases: PhaseLike[], requests: RequestLike[]): NotVisibleFilter {
  const hideRequests = new Set<string>()
  const activitiesWithHidden = new Set<string>()
  for (const request of requests) {
    if (request.deleted_at) continue
    if (request.status === 'closed' || isClientVisibleDocument(request)) { hideRequests.add(request.id); continue }
    const activityId = (request.activity as { id?: string } | null | undefined)?.id ?? request.activity_id
    if (activityId && !request.is_outgoing) activitiesWithHidden.add(activityId)
  }
  const hideActivities = new Set<string>()
  const hidePhases = new Set<string>()
  for (const phase of phases) {
    let somethingHidden = !isClientVisiblePhase(phase)
    for (const activity of phase.activities ?? []) {
      if (isClientVisibleActivity({ ...activity, phase }) && !activitiesWithHidden.has(activity.id)) hideActivities.add(activity.id)
      else somethingHidden = true
    }
    if (!somethingHidden) hidePhases.add(phase.id)
  }
  return { phases: hidePhases, activities: hideActivities, requests: hideRequests }
}
