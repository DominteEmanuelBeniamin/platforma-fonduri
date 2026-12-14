import { randomUUID } from 'node:crypto'
import { NextResponse } from 'next/server'
import { z } from 'zod'
import { guardToResponse, requireProjectAccess } from '@/app/api/_utils/auth'
import { logActions, type LogActionParams } from '@/app/api/_utils/audit'
import { createSupabaseServiceClient } from '@/app/api/_utils/supabase'
import { inactiveReferenceConflict } from '@/app/api/_utils/inactive-reference'
import { userLifecycleConflict } from '@/app/api/_utils/user-lifecycle'
import { sendBulkAssignedEmail, type BulkAssignedItem } from '@/app/api/_utils/activity-assignment-email'
import {
  BULK_MAX_ITEMS,
  bucharestDay,
  bulkKey,
  planProjectBulk,
  publishSet,
  type BulkInput,
  type BulkPlan,
  type BulkResult,
  type PlanActivity,
  type PlanMember,
  type PlanPhase,
  type PlanRequest,
} from '@/lib/project-bulk-plan'
import { PROJECT_CLOSED_READ_ONLY_MESSAGE } from '@/lib/project-lifecycle'

/**
 * POST /api/projects/[id]/bulk — acțiunile în bloc din tabelul proiectului (#152).
 *
 * Un singur endpoint, cu `dry_run`: întâi simularea (ce se schimbă, ce se sare
 * și de ce), apoi aplicarea, într-o tranzacție (`apply_project_bulk`). Aceleași
 * drepturi ca la un singur element: adminul și consultantul membru, juniorul
 * inclusiv, cât proiectul e activ. Clientul primește 403.
 */

const id = z.string().uuid()
const item = z.object({ kind: z.enum(['phase', 'activity', 'request']), id })
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

const BodySchema = z.object({
  action: z.enum(['set_deadline', 'shift_deadline', 'assign', 'publish', 'restore']),
  dry_run: z.boolean().optional(),
  // Cel mult 500 selectate; „Anulează” poate primi mai multe: lotul a putut
  // completa și cererile activităților selectate.
  items: z.array(item).min(1).max(BULK_MAX_ITEMS * 3),
  deadline_at: day.optional(),
  days: z.number().int().min(-365).max(365).optional(),
  weekend: z.enum(['friday', 'keep']).optional(),
  assigned_to: id.nullable().optional(),
  fill_child_requests: z.boolean().optional(),
  include_child_requests: z.boolean().optional(),
  // Publicarea aplicată: exact setul din simulare. Altfel, 409 cu o simulare nouă.
  expect: z.array(item).max(BULK_MAX_ITEMS * 3).optional(),
  // „Anulează”: valorile de dinainte și ce a pus lotul, din răspunsul lui.
  values: z.array(z.object({
    kind: z.enum(['phase', 'activity', 'request']),
    id,
    deadline_at: z.string().nullable().optional(),
    assigned_to: id.nullable().optional(),
    expected: z.string().nullable(),
  })).max(BULK_MAX_ITEMS * 3).optional(),
}).superRefine((body, ctx) => {
  if (body.action !== 'restore' && body.items.length > BULK_MAX_ITEMS) {
    ctx.addIssue({ code: 'custom', path: ['items'], message: 'too_many_items' })
  }
  const need = (field: keyof typeof body, ok: boolean) => {
    if (!ok) ctx.addIssue({ code: 'custom', path: [field], message: `${String(field)} lipsește pentru ${body.action}` })
  }
  if (body.action === 'set_deadline') need('deadline_at', body.deadline_at !== undefined)
  if (body.action === 'shift_deadline') need('days', body.days !== undefined)
  if (body.action === 'assign') need('assigned_to', body.assigned_to !== undefined)
  if (body.action === 'restore') need('values', Array.isArray(body.values))
})

type Body = z.infer<typeof BodySchema>

const PAGE = 1000

/** Toate rândurile unei interogări, pe pagini: PostgREST întoarce cel mult 1000. */
async function allRows<T>(query: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const rows: T[] = []
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await query(from, from + PAGE - 1)
    if (error) throw error
    rows.push(...(data ?? []))
    if (!data || data.length < PAGE) return rows
  }
}

/** Rândurile proiectului și membrii lui: doar din proiectul cerut. */
async function loadProject(projectId: string) {
  const admin = createSupabaseServiceClient()
  const { data: project, error: projectError } = await admin
    .from('projects')
    .select('id, title, general_consultant_id')
    .eq('id', projectId)
    .maybeSingle()
  if (projectError) throw projectError
  if (!project) return null

  const phases = await allRows<PlanPhase>((from, to) => admin
    .from('project_phases')
    .select('id, name, visibility')
    .eq('project_id', projectId)
    .order('id')
    .range(from, to))
  const phaseIds = phases.map(phase => phase.id)
  const activities = phaseIds.length === 0 ? [] : await allRows<PlanActivity>((from, to) => admin
    .from('project_activities')
    .select('id, phase_id, name, status, deadline_at, assigned_to, visibility')
    .in('phase_id', phaseIds)
    .order('id')
    .range(from, to))
  const requests = await allRows<PlanRequest>((from, to) => admin
    .from('document_requirements')
    .select('id, activity_id, name, status, deadline_at, assigned_to, visibility, is_outgoing')
    .eq('project_id', projectId)
    .is('deleted_at', null)
    .order('id')
    .range(from, to))
  const { data: memberRows, error: membersError } = await admin
    .from('project_members')
    .select('consultant_id, profile:consultant_id(id, role, is_active, creation_pending)')
    .eq('project_id', projectId)
  if (membersError) throw membersError
  const members: PlanMember[] = (memberRows ?? []).flatMap(row => {
    const profile = Array.isArray(row.profile) ? row.profile[0] : row.profile
    return profile ? [profile as PlanMember] : []
  })
  return { project, phases, activities, requests, members }
}

type Loaded = NonNullable<Awaited<ReturnType<typeof loadProject>>>

function plan(body: Body, loaded: Loaded): BulkPlan {
  const input: BulkInput = {
    action: body.action,
    items: body.items,
    today: bucharestDay(new Date()),
    phases: loaded.phases,
    activities: loaded.activities,
    requests: loaded.requests,
    members: loaded.members,
    generalConsultantId: loaded.project.general_consultant_id,
    deadline_at: body.deadline_at,
    days: body.days,
    weekend: body.weekend,
    assigned_to: body.assigned_to,
    fill_child_requests: body.fill_child_requests,
    include_child_requests: body.include_child_requests,
    values: body.values?.map(value => ({ ...value, expected: value.expected ?? null })),
  }
  return planProjectBulk(input)
}

const response = (batchId: string | null, result: BulkPlan, extra: Record<string, unknown> = {}, status = 200) =>
  NextResponse.json({ batch_id: batchId, results: result.results, summary: result.summary, ...extra }, { status })

const ENTITY: Record<BulkResult['kind'], string> = { phase: 'project_phase', activity: 'project_activity', request: 'document' }
const NOUN: Record<BulkResult['kind'], string> = { phase: 'fază', activity: 'activitate', request: 'cerere' }

function describeChange(body: Body, count: number, memberName: (id: string | null | undefined) => string) {
  const many = `${count === 1 ? '1 element' : `${count} elemente`}`
  switch (body.action) {
    case 'publish': return `Publicare în bloc (${many})`
    case 'set_deadline': return `Modificare în bloc (${many}): termen ${body.deadline_at}`
    case 'shift_deadline': return `Modificare în bloc (${many}): termen mutat cu ${body.days! > 0 ? '+' : ''}${body.days} zile`
    case 'assign': return `Modificare în bloc (${many}): responsabil ${memberName(body.assigned_to)}`
    case 'restore': return `Modificare în bloc (${many}): anularea unui lot`
  }
}

export async function POST(request: Request, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id: projectId } = await ctx.params
    const json = await request.json().catch(() => null)
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
    }

    const access = await requireProjectAccess(request, projectId, { write: true })
    if (!access.ok) return guardToResponse(access)
    if (access.profile.role === 'client') {
      return NextResponse.json({ error: 'Nu ai permisiunea' }, { status: 403 })
    }

    const parsed = BodySchema.safeParse(json)
    if (!parsed.success) {
      const tooMany = parsed.error.issues.some(issue => issue.path[0] === 'items' && (issue.code === 'too_big' || issue.message === 'too_many_items'))
      return NextResponse.json({
        error: 'Invalid body',
        message: tooMany ? `Cel mult ${BULK_MAX_ITEMS} de elemente deodată.` : 'Cererea nu e validă.',
        details: z.treeifyError(parsed.error),
      }, { status: 400 })
    }
    const body = parsed.data

    let loaded = await loadProject(projectId)
    if (!loaded) return NextResponse.json({ error: 'Project not found' }, { status: 404 })
    let result = plan(body, loaded)
    if (result.error) {
      return NextResponse.json({ error: result.error.message, message: result.error.message, code: result.error.code }, { status: result.error.status })
    }
    if (body.dry_run) return response(null, result, { dry_run: true })

    // Un id din alt proiect sau inexistent: nimic scris.
    if (result.summary.not_found > 0) {
      return response(null, result, {
        error: 'not_found',
        code: 'not_found',
        message: 'Unele elemente nu mai există sau nu sunt ale acestui proiect. Nu am schimbat nimic.',
      }, 404)
    }

    if (body.action === 'publish') {
      if (!body.expect) {
        return NextResponse.json({ error: 'expect lipsește', message: 'Publicarea se aplică doar după previzualizare.' }, { status: 400 })
      }
      const expected = [...new Set(body.expect.map(bulkKey))].sort()
      if (JSON.stringify(expected) !== JSON.stringify(publishSet(result))) {
        return response(null, result, {
          code: 'plan_changed',
          message: 'Ceva s-a schimbat de la previzualizare. Verifică din nou ce se publică.',
          dry_run: true,
        }, 409)
      }
    }

    if (result.updates.length === 0) return response(null, result)

    const batchId = randomUUID()
    const admin = createSupabaseServiceClient()
    const { data: applied, error: applyError } = await admin.rpc('apply_project_bulk', {
      p_project_id: projectId,
      p_actor_id: access.user.id,
      p_batch_id: batchId,
      p_updates: result.updates,
    })

    if (applyError) {
      const message = typeof applyError.message === 'string' ? applyError.message : ''
      if (applyError.code === 'P0001' && message === 'PROJECT_CLOSED') {
        return NextResponse.json({ error: 'Project is closed', message: PROJECT_CLOSED_READ_ONLY_MESSAGE }, { status: 409 })
      }
      if (applyError.code === 'P0001' && (message === 'BULK_GUARD_FAILED' || message === 'BULK_NOT_FOUND')) {
        // Între simulare și aplicare ceva s-a schimbat: nimic scris. Publicarea
        // primește simularea nouă, ca dialogul să se actualizeze.
        loaded = await loadProject(projectId)
        if (loaded) result = plan(body, loaded)
        return response(null, result, {
          error: message === 'BULK_NOT_FOUND' ? 'not_found' : 'conflict',
          code: message === 'BULK_NOT_FOUND' ? 'not_found' : 'guard_failed',
          message: 'Ceva s-a schimbat între timp, așa că n-am schimbat nimic. Verifică din nou și reîncearcă.',
          ...(body.action === 'publish' ? { dry_run: true } : {}),
        }, message === 'BULK_NOT_FOUND' ? 404 : 409)
      }
      const conflict = userLifecycleConflict(applyError)
      if (conflict) return NextResponse.json({ ...conflict.body, error: conflict.body.message }, { status: conflict.status })
      const inactive = inactiveReferenceConflict(applyError, 'Nu poți atribui sau publica pentru un cont dezactivat.')
      if (inactive) return NextResponse.json({ ...inactive.body, error: inactive.body.message }, { status: inactive.status })
      throw applyError
    }

    // „Anulează”: ce s-a schimbat între timp a fost sărit de gardă, în tranzacție.
    const skipped = new Set(((applied as { skipped?: { kind: string; id: string }[] } | null)?.skipped ?? [])
      .map(row => `${row.kind}:${row.id}`))
    if (skipped.size > 0) {
      for (const row of result.results) {
        if (row.outcome === 'changed' && skipped.has(bulkKey(row))) {
          row.outcome = 'skipped'
          row.reason = 'changed_since'
          delete row.after
        }
      }
      result.summary = { changed: 0, unchanged: 0, skipped: 0, blocked: 0, not_found: 0 }
      for (const row of result.results) result.summary[row.outcome]++
    }
    const changed = result.results.filter(row => row.outcome === 'changed')

    const memberProfiles = new Map<string, { full_name: string | null; email: string | null }>()
    const peopleIds = [...new Set(changed.flatMap(row => [row.before?.assigned_to, row.after?.assigned_to]).filter((v): v is string => !!v))]
    if (peopleIds.length > 0) {
      const { data: people } = await admin.from('profiles').select('id, full_name, email').in('id', peopleIds)
      for (const person of people ?? []) memberProfiles.set(person.id, person)
    }
    const memberName = (id: string | null | undefined) => {
      if (!id) return 'niciunul'
      const person = memberProfiles.get(id)
      return person?.full_name || person?.email || id
    }

    // Un singur email pe destinatar, pe lot (D5). „Anulează” nu trimite nimic.
    if (body.action === 'assign' && body.assigned_to) {
      const items: BulkAssignedItem[] = changed
        .filter(row => row.kind !== 'phase')
        .map(row => ({
          kind: row.kind as 'activity' | 'request',
          name: row.name,
          phaseName: row.phase_name ?? null,
          activityName: row.activity_name ?? null,
          deadlineAt: row.kind === 'activity'
            ? loaded.activities.find(activity => activity.id === row.id)?.deadline_at ?? null
            : loaded.requests.find(req => req.id === row.id)?.deadline_at ?? null,
        }))
      await sendBulkAssignedEmail({
        consultantId: body.assigned_to,
        projectId,
        projectTitle: loaded.project.title,
        items,
        idempotencyKey: `bulk-assign:${batchId}:${body.assigned_to}`,
      })
    }

    // Auditul: câte o intrare pe element schimbat, cu `batch_id` comun (D6).
    const summary = describeChange(body, changed.length, memberName)
    const entries: LogActionParams[] = changed.map(row => {
      const base = { project_id: projectId, project_title: loaded.project.title, batch_id: batchId, ...(row.kind === 'request' ? { is_outgoing: Boolean(loaded.requests.find(req => req.id === row.id)?.is_outgoing) } : {}) }
      return {
        actorId: access.user.id,
        actionType: body.action === 'publish' ? 'publish' : 'update',
        entityType: ENTITY[row.kind],
        entityId: row.id,
        entityName: row.name,
        oldValues: { ...row.before, ...base },
        newValues: { ...row.after, ...base },
        description: `${summary} — ${NOUN[row.kind]} "${row.name}" în proiectul "${loaded.project.title}"`,
        request,
      }
    })
    await logActions(entries)

    return response(batchId, result)
  } catch (error) {
    console.error('POST /api/projects/[id]/bulk error:', error)
    return NextResponse.json({ error: 'Nu am putut aplica modificarea în bloc.' }, { status: 500 })
  }
}
