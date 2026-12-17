import { blockersIntroducedBy, publishBlockers } from './publish-rules.js'

/**
 * Planul unei acțiuni în bloc din tabelul proiectului (#152), calculat fără
 * bază și fără ceas: ruta citește rândurile proiectului, ziua de azi (ora
 * României) și membrii, iar aici se decide, pe element, ce se schimbă, ce se
 * sare și de ce. Funcția SQL `apply_project_bulk` aplică apoi exact
 * `updates`, cu gărzile lor, într-o tranzacție.
 *
 * Regulile de publicare vin doar din `lib/publish-rules.js`, aceleași pe care
 * le aplică rutele pentru un singur element; nu se copiază aici.
 */

export type BulkAction = 'set_deadline' | 'shift_deadline' | 'assign' | 'publish' | 'restore'
export type BulkKind = 'phase' | 'activity' | 'request'
export type BulkItemRef = { kind: BulkKind; id: string }

export type BulkOutcome = 'changed' | 'unchanged' | 'skipped' | 'blocked' | 'not_found'

/** Coduri stabile: interfața și testele se leagă de ele, nu de text. */
export type BulkReason =
  | 'closed'
  | 'completed'
  | 'past_date'
  | 'no_deadline'
  | 'not_member'
  | 'inactive_assignee'
  | 'would_clear_published'
  | 'already_published'
  | 'parent_blocked'
  | 'not_applicable'
  | 'changed_since'

export type BulkFields = { deadline_at?: string | null; assigned_to?: string | null; visibility?: string }

export type BulkResult = {
  kind: BulkKind
  id: string
  name: string
  outcome: BulkOutcome
  reason?: BulkReason
  /** Ce lipsește ca elementul să poată fi publicat: `deadline`, `assignee`. */
  blockers?: string[]
  /** Faza sau activitatea părinte, publicată ca elementul cerut să se vadă. */
  added_as_parent?: boolean
  /** Cererea unei activități selectate, adăugată prin opțiunea lotului. */
  added_as_child?: boolean
  phase_name?: string | null
  activity_name?: string | null
  before?: BulkFields
  after?: BulkFields
}

export type BulkUpdate = {
  kind: BulkKind
  id: string
  set: BulkFields
  guard: { visibility?: string; deadline_at?: string | null; assigned_to?: string | null; status_not?: string }
  /** Doar la „Anulează”: o gardă ratată sare elementul, nu oprește lotul. */
  soft?: boolean
}

export type PlanPhase = { id: string; name: string; visibility: string | null }
export type PlanActivity = {
  id: string
  phase_id: string
  name: string
  status: string | null
  deadline_at: string | null
  assigned_to: string | null
  visibility: string | null
}
export type PlanRequest = {
  id: string
  activity_id: string | null
  name: string
  status: string | null
  deadline_at: string | null
  assigned_to: string | null
  visibility: string | null
  is_outgoing: boolean | null
}
export type PlanMember = {
  id: string
  role: string | null
  is_active: boolean | null
  creation_pending: boolean | null
}

export type RestoreValue = {
  kind: BulkKind
  id: string
  deadline_at?: string | null
  assigned_to?: string | null
  /** Valoarea pusă de lot: se restaurează doar dacă încă e aceasta. */
  expected: string | null
}

export type BulkInput = {
  action: BulkAction
  items: BulkItemRef[]
  today: string
  phases: PlanPhase[]
  activities: PlanActivity[]
  requests: PlanRequest[]
  members: PlanMember[]
  generalConsultantId?: string | null
  deadline_at?: string
  days?: number
  weekend?: 'friday' | 'keep'
  assigned_to?: string | null
  fill_child_requests?: boolean
  include_child_requests?: boolean
  values?: RestoreValue[]
}

export type BulkPlanError = { status: 400 | 409; message: string; code: string }

export type BulkPlan = {
  results: BulkResult[]
  updates: BulkUpdate[]
  summary: Record<BulkOutcome, number>
  error?: BulkPlanError
}

export const BULK_MAX_ITEMS = 500

// ─── Zile, în ora României ────────────────────────────────────────────────────

const BUCHAREST = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Europe/Bucharest',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
})

/** Ziua calendaristică a unui termen, la București: `YYYY-MM-DD`. */
export function bucharestDay(value: string | Date): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value
  return BUCHAREST.format(typeof value === 'string' ? new Date(value) : value)
}

/** 0 = duminică … 6 = sâmbătă, pentru o zi `YYYY-MM-DD`. */
function weekday(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

/**
 * Mută un termen cu `days` zile, păstrând ora la care era pus. Cu `friday`,
 * un termen căzut sâmbătă sau duminică trece pe vinerea dinainte.
 */
export function shiftDeadline(value: string, days: number, weekend: 'friday' | 'keep' = 'friday'): string {
  const DAY = 86_400_000
  let ms = Date.parse(value) + days * DAY
  if (weekend === 'friday') {
    const dow = weekday(bucharestDay(new Date(ms)))
    if (dow === 6) ms -= DAY
    else if (dow === 0) ms -= 2 * DAY
  }
  return new Date(ms).toISOString()
}

/** Același moment, indiferent cum e scris (`2027-01-15` față de ISO-ul din bază). */
function sameInstant(a: string | null | undefined, b: string | null | undefined) {
  if (!a || !b) return !a && !b
  return Date.parse(a) === Date.parse(b)
}

// ─── Planul ───────────────────────────────────────────────────────────────────

const key = (kind: BulkKind, id: string) => `${kind}:${id}`

const emptySummary = (): Record<BulkOutcome, number> =>
  ({ changed: 0, unchanged: 0, skipped: 0, blocked: 0, not_found: 0 })

export function planProjectBulk(input: BulkInput): BulkPlan {
  const phases = new Map(input.phases.map(phase => [phase.id, phase]))
  const activities = new Map(input.activities.map(activity => [activity.id, activity]))
  const requests = new Map(input.requests.map(request => [request.id, request]))
  const members = new Map(input.members.map(member => [member.id, member]))

  const results: BulkResult[] = []
  const updates: BulkUpdate[] = []
  const seen = new Set<string>()

  const context = (kind: BulkKind, id: string) => {
    if (kind === 'activity') {
      const activity = activities.get(id)
      return { phase_name: activity ? phases.get(activity.phase_id)?.name ?? null : null, activity_name: null }
    }
    if (kind === 'request') {
      const request = requests.get(id)
      const activity = request?.activity_id ? activities.get(request.activity_id) : undefined
      return {
        phase_name: activity ? phases.get(activity.phase_id)?.name ?? null : null,
        activity_name: activity?.name ?? null,
      }
    }
    return { phase_name: null, activity_name: null }
  }

  const push = (result: Omit<BulkResult, 'phase_name' | 'activity_name'>, update?: BulkUpdate) => {
    seen.add(key(result.kind, result.id))
    results.push({ ...context(result.kind, result.id), ...result })
    if (update) updates.push(update)
  }

  const nameOf = (kind: BulkKind, id: string) =>
    (kind === 'phase' ? phases.get(id)?.name : kind === 'activity' ? activities.get(id)?.name : requests.get(id)?.name) ?? ''

  const exists = (kind: BulkKind, id: string) =>
    kind === 'phase' ? phases.has(id) : kind === 'activity' ? activities.has(id) : requests.has(id)

  // Cererile cerute de două ori (sau o cerere selectată și ca a unei activități
  // selectate) se tratează o singură dată.
  const items: BulkItemRef[] = []
  {
    const unique = new Set<string>()
    for (const item of input.items) {
      const k = key(item.kind, item.id)
      if (unique.has(k)) continue
      unique.add(k)
      items.push(item)
    }
  }

  for (const item of items) {
    if (!exists(item.kind, item.id)) push({ kind: item.kind, id: item.id, name: '', outcome: 'not_found' })
  }
  const known = items.filter(item => exists(item.kind, item.id))

  /** Eligibil ca responsabil: consultant activ, cu contul gata, membru (ca triggerul). */
  const assigneeProblem = (userId: string | null | undefined): BulkReason | null => {
    if (!userId) return null
    const member = members.get(userId)
    if (!member) return 'not_member'
    if (member.role !== 'consultant' || member.is_active !== true || member.creation_pending) return 'inactive_assignee'
    return null
  }

  /** Consultantul general acoperă cererile generale doar dacă e membru (ca ruta de cerere). */
  const generalOwner = input.generalConsultantId && members.has(input.generalConsultantId) ? input.generalConsultantId : null
  const parentAssigneeOf = (request: PlanRequest) =>
    request.activity_id ? activities.get(request.activity_id)?.assigned_to ?? null : generalOwner

  const finish = (error?: BulkPlanError): BulkPlan => {
    const summary = emptySummary()
    for (const result of results) summary[result.outcome]++
    return { results, updates, summary, ...(error ? { error } : {}) }
  }

  switch (input.action) {
    case 'set_deadline': {
      const day = input.deadline_at ?? ''
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || Number.isNaN(Date.parse(day))) {
        return finish({ status: 400, code: 'invalid_date', message: 'Alege o dată validă.' })
      }
      // Nicio cale nu pune prin lot un termen în trecut: nici interfața, nici API-ul.
      if (day < input.today) {
        return finish({ status: 400, code: 'past_date', message: 'Termenul nu poate fi în trecut.' })
      }
      const setDeadline = (kind: 'activity' | 'request', id: string, extra: Partial<BulkResult> = {}) => {
        const row = kind === 'activity' ? activities.get(id)! : requests.get(id)!
        const name = row.name
        if (kind === 'request' && (row as PlanRequest).is_outgoing) return push({ kind, id, name, outcome: 'skipped', reason: 'not_applicable', ...extra })
        if (kind === 'activity' && row.status === 'completed') return push({ kind, id, name, outcome: 'skipped', reason: 'completed', ...extra })
        if (kind === 'request' && row.status === 'closed') return push({ kind, id, name, outcome: 'skipped', reason: 'closed', ...extra })
        if (row.deadline_at && bucharestDay(row.deadline_at) === day) return push({ kind, id, name, outcome: 'unchanged', ...extra })
        push(
          { kind, id, name, outcome: 'changed', before: { deadline_at: row.deadline_at }, after: { deadline_at: day }, ...extra },
          {
            kind,
            id,
            set: { deadline_at: day },
            guard: { deadline_at: row.deadline_at, status_not: kind === 'activity' ? 'completed' : 'closed' },
          },
        )
      }
      for (const item of known) {
        if (item.kind === 'phase') {
          push({ kind: 'phase', id: item.id, name: nameOf('phase', item.id), outcome: 'skipped', reason: 'not_applicable' })
          continue
        }
        setDeadline(item.kind, item.id)
      }
      // „Și cererilor fără termen din activitățile selectate”: doar completează.
      if (input.fill_child_requests) {
        for (const item of known) {
          if (item.kind !== 'activity') continue
          for (const request of input.requests) {
            if (request.activity_id !== item.id || request.deadline_at || request.is_outgoing || request.status === 'closed') continue
            if (seen.has(key('request', request.id))) continue
            setDeadline('request', request.id, { added_as_child: true })
          }
        }
      }
      return finish()
    }

    case 'shift_deadline': {
      const days = input.days ?? 0
      if (!Number.isInteger(days) || days < -365 || days > 365) {
        return finish({ status: 400, code: 'invalid_days', message: 'Mută cu cel mult 365 de zile, înainte sau înapoi.' })
      }
      for (const item of known) {
        const name = nameOf(item.kind, item.id)
        if (item.kind === 'phase') { push({ kind: 'phase', id: item.id, name, outcome: 'skipped', reason: 'not_applicable' }); continue }
        const row = item.kind === 'activity' ? activities.get(item.id)! : requests.get(item.id)!
        if (item.kind === 'request' && (row as PlanRequest).is_outgoing) { push({ ...item, name, outcome: 'skipped', reason: 'not_applicable' }); continue }
        if (item.kind === 'activity' && row.status === 'completed') { push({ ...item, name, outcome: 'skipped', reason: 'completed' }); continue }
        if (item.kind === 'request' && row.status === 'closed') { push({ ...item, name, outcome: 'skipped', reason: 'closed' }); continue }
        if (!row.deadline_at) { push({ ...item, name, outcome: 'skipped', reason: 'no_deadline' }); continue }
        const next = shiftDeadline(row.deadline_at, days, input.weekend ?? 'friday')
        if (bucharestDay(next) < input.today) { push({ ...item, name, outcome: 'skipped', reason: 'past_date' }); continue }
        if (sameInstant(next, row.deadline_at)) { push({ ...item, name, outcome: 'unchanged' }); continue }
        push(
          { ...item, name, outcome: 'changed', before: { deadline_at: row.deadline_at }, after: { deadline_at: next } },
          {
            ...item,
            set: { deadline_at: next },
            guard: { deadline_at: row.deadline_at, status_not: item.kind === 'activity' ? 'completed' : 'closed' },
          },
        )
      }
      return finish()
    }

    case 'assign': {
      const target = input.assigned_to ?? null
      // Aceleași răspunsuri ca ruta de activitate, pentru tot lotul: un om
      // nepotrivit nu se atribuie nimănui.
      if (target) {
        const member = members.get(target)
        if (!member) return finish({ status: 400, code: 'not_member', message: 'Consultantul nu este membru al acestui proiect' })
        if (member.role !== 'consultant') return finish({ status: 400, code: 'invalid_consultant', message: 'Alege un consultant valid.' })
        if (member.is_active !== true || member.creation_pending) {
          return finish({ status: 409, code: 'inactive_assignee', message: 'Alege un consultant activ pentru o atribuire nouă.' })
        }
      }
      for (const item of known) {
        const name = nameOf(item.kind, item.id)
        if (item.kind === 'phase') { push({ kind: 'phase', id: item.id, name, outcome: 'skipped', reason: 'not_applicable' }); continue }
        if (item.kind === 'request') {
          const request = requests.get(item.id)!
          if (request.is_outgoing) { push({ ...item, name, outcome: 'skipped', reason: 'not_applicable' }); continue }
          if (request.status === 'closed') { push({ ...item, name, outcome: 'skipped', reason: 'closed' }); continue }
          if (request.assigned_to === target) { push({ ...item, name, outcome: 'unchanged' }); continue }
          if (request.visibility === 'published' && blockersIntroducedBy({
            kind: 'document',
            isOutgoing: false,
            currentDeadline: request.deadline_at,
            currentAssignee: request.assigned_to,
            incomingAssignee: target,
            parentAssignee: parentAssigneeOf(request),
          }).length > 0) {
            push({ ...item, name, outcome: 'blocked', reason: 'would_clear_published' })
            continue
          }
          push(
            { ...item, name, outcome: 'changed', before: { assigned_to: request.assigned_to }, after: { assigned_to: target } },
            {
              ...item,
              set: { assigned_to: target },
              guard: { assigned_to: request.assigned_to, status_not: 'closed', ...(target ? {} : { visibility: request.visibility ?? 'draft' }) },
            },
          )
          continue
        }
        const activity = activities.get(item.id)!
        if (activity.assigned_to === target) { push({ ...item, name, outcome: 'unchanged' }); continue }
        if (activity.visibility === 'published' && blockersIntroducedBy({
          kind: 'activity',
          currentDeadline: activity.deadline_at,
          currentAssignee: activity.assigned_to,
          incomingAssignee: target,
        }).length > 0) {
          push({ ...item, name, outcome: 'blocked', reason: 'would_clear_published' })
          continue
        }
        push(
          { ...item, name, outcome: 'changed', before: { assigned_to: activity.assigned_to }, after: { assigned_to: target } },
          {
            ...item,
            set: { assigned_to: target },
            guard: { assigned_to: activity.assigned_to, ...(target ? {} : { visibility: activity.visibility ?? 'draft' }) },
          },
        )
      }
      return finish()
    }

    case 'publish':
      return planPublish()

    case 'restore':
      return planRestore()
  }

  // ─── Publicarea ─────────────────────────────────────────────────────────────

  function planPublish(): BulkPlan {
    /** Ce împiedică o activitate în pregătire să fie publicată. */
    const activityBlock = (activity: PlanActivity): { blockers: string[]; reason?: BulkReason } => {
      const blockers = publishBlockers({ kind: 'activity', currentDeadline: activity.deadline_at, currentAssignee: activity.assigned_to })
      if (blockers.length > 0) return { blockers }
      const problem = assigneeProblem(activity.assigned_to)
      return problem ? { blockers: [], reason: problem } : { blockers: [] }
    }
    const requestBlock = (request: PlanRequest): { blockers: string[]; reason?: BulkReason } => {
      const parentAssignee = parentAssigneeOf(request)
      const blockers = publishBlockers({
        kind: 'document',
        isOutgoing: Boolean(request.is_outgoing),
        currentDeadline: request.deadline_at,
        currentAssignee: request.assigned_to,
        parentAssignee,
      })
      if (blockers.length > 0 || request.is_outgoing) return { blockers }
      const problem = assigneeProblem(request.assigned_to ?? parentAssignee)
      return problem ? { blockers: [], reason: problem } : { blockers: [] }
    }

    const toPublish = new Set<string>()
    const blockedActivities = new Map<string, { blockers: string[]; reason?: BulkReason }>()
    const publish = (kind: BulkKind, id: string, extra: Partial<BulkResult> = {}) => {
      const k = key(kind, id)
      if (toPublish.has(k)) return
      toPublish.add(k)
      push(
        { kind, id, name: nameOf(kind, id), outcome: 'changed', before: { visibility: 'draft' }, after: { visibility: 'published' }, ...extra },
        { kind, id, set: { visibility: 'published' }, guard: { visibility: 'draft', ...(kind === 'request' ? { status_not: 'closed' } : {}) } },
      )
    }
    /** Faza părinte în pregătire intră automat: fără ea, publicarea n-ar folosi la nimic. */
    const publishPhaseParent = (phaseId: string) => {
      const phase = phases.get(phaseId)
      if (phase && phase.visibility !== 'published' && !seen.has(key('phase', phaseId))) {
        publish('phase', phaseId, { added_as_parent: true })
      }
    }
    /** O activitate în pregătire: se publică dacă trece regulile; altfel apare blocată, o singură dată. */
    const tryActivity = (activity: PlanActivity, extra: Partial<BulkResult> = {}): boolean => {
      if (activity.visibility === 'published') return true
      if (toPublish.has(key('activity', activity.id))) return true
      if (blockedActivities.has(activity.id)) return false
      const block = activityBlock(activity)
      if (block.blockers.length > 0 || block.reason) {
        blockedActivities.set(activity.id, block)
        push({
          kind: 'activity',
          id: activity.id,
          name: activity.name,
          outcome: 'blocked',
          ...(block.reason ? { reason: block.reason } : {}),
          ...(block.blockers.length ? { blockers: block.blockers } : {}),
          ...extra,
        })
        return false
      }
      publishPhaseParent(activity.phase_id)
      publish('activity', activity.id, extra)
      return true
    }

    const handleRequest = (request: PlanRequest, extra: Partial<BulkResult> = {}) => {
      const k = key('request', request.id)
      if (seen.has(k)) return
      const name = request.name
      if (request.visibility === 'published') return push({ kind: 'request', id: request.id, name, outcome: 'unchanged', reason: 'already_published', ...extra })
      if (request.status === 'closed') return push({ kind: 'request', id: request.id, name, outcome: 'skipped', reason: 'closed', ...extra })
      const block = requestBlock(request)
      if (block.blockers.length > 0 || block.reason) {
        return push({
          kind: 'request',
          id: request.id,
          name,
          outcome: 'blocked',
          ...(block.reason ? { reason: block.reason } : {}),
          ...(block.blockers.length ? { blockers: block.blockers } : {}),
          ...extra,
        })
      }
      if (request.activity_id) {
        const activity = activities.get(request.activity_id)
        if (activity && !tryActivity(activity, { added_as_parent: true })) {
          return push({ kind: 'request', id: request.id, name, outcome: 'blocked', reason: 'parent_blocked', ...extra })
        }
        if (activity) publishPhaseParent(activity.phase_id)
      }
      publish('request', request.id, extra)
    }

    // Întâi fazele, apoi activitățile, apoi cererile: un părinte cerut explicit
    // nu apare „adăugat ca părinte”.
    const order: Record<BulkKind, number> = { phase: 0, activity: 1, request: 2 }
    const sorted = [...known].sort((a, b) => order[a.kind] - order[b.kind])

    for (const item of sorted) {
      if (item.kind === 'phase') {
        const phase = phases.get(item.id)!
        if (phase.visibility === 'published') push({ ...item, name: phase.name, outcome: 'unchanged', reason: 'already_published' })
        else if (!seen.has(key('phase', item.id))) publish('phase', item.id)
        continue
      }
      if (item.kind === 'activity') {
        const activity = activities.get(item.id)!
        if (activity.visibility === 'published') {
          // Publicată, dar poate ascunsă de fază: o publicare care o face vizibilă.
          publishPhaseParent(activity.phase_id)
          if (!seen.has(key('activity', item.id))) push({ ...item, name: activity.name, outcome: 'unchanged', reason: 'already_published' })
        } else {
          // Explicit cerută: dacă a fost deja adăugată ca părinte, rămâne așa.
          tryActivity(activity)
        }
        continue
      }
      const request = requests.get(item.id)!
      if (request.visibility === 'published' && request.activity_id) {
        const activity = activities.get(request.activity_id)
        if (activity && tryActivity(activity, { added_as_parent: true })) publishPhaseParent(activity.phase_id)
      }
      handleRequest(request)
    }

    // „Și cererile gata din activitățile selectate”: copiii intră doar prin opțiune.
    if (input.include_child_requests) {
      for (const item of sorted) {
        if (item.kind !== 'activity') continue
        const activity = activities.get(item.id)!
        const activityVisible = activity.visibility === 'published' || toPublish.has(key('activity', activity.id))
        for (const request of input.requests) {
          if (request.activity_id !== activity.id || seen.has(key('request', request.id))) continue
          if (request.visibility === 'published' || request.status === 'closed') continue
          if (!activityVisible) {
            push({ kind: 'request', id: request.id, name: request.name, outcome: 'blocked', reason: 'parent_blocked', added_as_child: true })
            continue
          }
          handleRequest(request, { added_as_child: true })
        }
      }
    }
    return finish()
  }

  // ─── „Anulează” ─────────────────────────────────────────────────────────────

  function planRestore(): BulkPlan {
    const values = new Map((input.values ?? []).map(value => [key(value.kind, value.id), value]))
    for (const item of known) {
      const value = values.get(key(item.kind, item.id))
      const name = nameOf(item.kind, item.id)
      if (!value || item.kind === 'phase') { push({ ...item, name, outcome: 'skipped', reason: 'not_applicable' }); continue }
      const row = item.kind === 'activity' ? activities.get(item.id)! : requests.get(item.id)!
      const field: 'deadline_at' | 'assigned_to' = Object.hasOwn(value, 'deadline_at') ? 'deadline_at' : 'assigned_to'
      const current = row[field]
      const restored = (field === 'deadline_at' ? value.deadline_at : value.assigned_to) ?? null
      const unchangedSince = field === 'deadline_at' ? sameInstant(current, value.expected) : current === (value.expected ?? null)
      if (!unchangedSince) { push({ ...item, name, outcome: 'skipped', reason: 'changed_since' }); continue }
      if (field === 'deadline_at' ? sameInstant(current, restored) : current === restored) { push({ ...item, name, outcome: 'unchanged' }); continue }
      if (item.kind === 'request' && (row as PlanRequest).status === 'closed') { push({ ...item, name, outcome: 'skipped', reason: 'closed' }); continue }
      if (field === 'deadline_at' && item.kind === 'activity' && row.status === 'completed') { push({ ...item, name, outcome: 'skipped', reason: 'completed' }); continue }
      // Nici „Anulează” nu golește un element publicat (#70).
      if (row.visibility === 'published') {
        const introduced = item.kind === 'activity'
          ? blockersIntroducedBy({
            kind: 'activity',
            currentDeadline: row.deadline_at,
            currentAssignee: row.assigned_to,
            ...(field === 'deadline_at' ? { incomingDeadline: restored } : { incomingAssignee: restored }),
          })
          : blockersIntroducedBy({
            kind: 'document',
            isOutgoing: Boolean((row as PlanRequest).is_outgoing),
            currentDeadline: row.deadline_at,
            currentAssignee: row.assigned_to,
            parentAssignee: parentAssigneeOf(row as PlanRequest),
            ...(field === 'deadline_at' ? { incomingDeadline: restored } : { incomingAssignee: restored }),
          })
        if (introduced.length > 0) { push({ ...item, name, outcome: 'blocked', reason: 'would_clear_published' }); continue }
      }
      if (field === 'assigned_to' && restored) {
        const problem = assigneeProblem(restored)
        if (problem) { push({ ...item, name, outcome: 'skipped', reason: problem }); continue }
      }
      push(
        { ...item, name, outcome: 'changed', before: { [field]: current }, after: { [field]: restored } },
        {
          ...item,
          set: { [field]: restored },
          guard: { [field]: current, ...(restored ? {} : { visibility: row.visibility ?? 'draft' }) },
          soft: true,
        },
      )
    }
    return finish()
  }
}

/** Cheia folosită de selecție și de `expect`: `activity:<id>`. */
export function bulkKey(item: BulkItemRef) {
  return key(item.kind, item.id)
}

/** Setul publicat de un plan, pentru comparația simulare ↔ aplicare. */
export function publishSet(plan: BulkPlan): string[] {
  return plan.results.filter(result => result.outcome === 'changed').map(bulkKey).sort()
}
