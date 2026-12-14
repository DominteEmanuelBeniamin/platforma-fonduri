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
