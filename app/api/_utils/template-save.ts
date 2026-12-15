/* eslint-disable @typescript-eslint/no-explicit-any */
// Salvarea întregului arbore de șablon dintr-o singură cerere. Planul vine din
// `lib/template-save-plan.ts` (pur, testat); aici se aplică într-o singură
// tranzacție, prin funcția Postgres `apply_template_save` (#150, D6): totul
// sau nimic, iar versiunea arborelui crește o dată. supabase-js nu are
// tranzacții, dar un apel `rpc` rulează într-una.
//
// Versiunea (`tree_version`) se verifică de două ori: aici, ca să nu se
// calculeze degeaba un plan pe un arbore depășit, și în funcție, sub blocarea
// rândului șablonului, unde contează.

import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { mapWithConcurrency } from '@/lib/template-tree'
import {
  idsOutsideTree,
  planTemplateSave,
  type SaveAttachmentInput,
  type SavePlan,
  type SaveTreeInput,
} from '@/lib/template-save-plan'
import { computeDiff, logActions, type LogActionParams } from './audit'
import { ATTACHMENT_BUCKET, copyTemplateAttachments, findReferencedPaths } from './attachment-storage'
import { loadTemplateTree } from './template-tree'

export const TEMPLATE_VERSION_CONFLICT = 'template_version_conflict'

export class TemplateSaveError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code?: string,
    /** La conflict: arborele actual, ca editorul să-l poată încărca. */
    readonly template?: any,
  ) {
    super(message)
  }
}

/** Răspunsul unei erori de salvare; la conflict, cu arborele actual (#150, 6.4). */
export function templateSaveErrorResponse(error: TemplateSaveError) {
  const body: Record<string, unknown> = { error: error.message, message: error.message }
  if (error.code) body.code = error.code
  if (error.template) {
    body.template = error.template
    body.tree_version = error.template.tree_version
  }
  return NextResponse.json(body, { status: error.status })
}

// Id-urile se caută în bucăți: o listă lungă în `in(...)` depășește lungimea
// URL-ului acceptată de PostgREST.
const ID_CHUNK = 100

function orThrow<T extends { error: any }>(result: T) {
  if (result.error) throw result.error
  return result
}

// Rândul, fără copiii și relațiile încărcate odată cu arborele.
function plainRow(row: any) {
  const rest = { ...row }
  delete rest.phases
  delete rest.activities
  delete rest.document_requirements
  delete rest.attachments
  delete rest.project_status
  delete rest.default_consultant
  delete rest.measure
  return rest
}

function attachmentRows(documentId: string, attachments: SaveAttachmentInput[]) {
  return attachments.map((attachment, index) => ({
    template_document_requirement_id: documentId,
    storage_path: attachment.storage_path,
    original_name: attachment.original_name ?? null,
    mime_type: attachment.mime_type ?? null,
    file_size: attachment.file_size ?? null,
    order_index: index,
    missing_at: attachment.missing_at || null,
    missing_checked_at: attachment.missing_checked_at || null,
  }))
}

function planIsEmpty(plan: SavePlan) {
  return !plan.templateUpdate && Object.entries(plan)
    .filter(([key]) => key !== 'templateUpdate')
    .every(([, value]) => Array.isArray(value) && value.length === 0)
}

/** Id-urile din `ids` care există deja în tabelele de șablon (active sau nu, în orice șablon). */
async function existingTemplateIds(supabase: SupabaseClient, ids: string[]): Promise<Set<string>> {
  const found = new Set<string>()
  if (ids.length === 0) return found
  const chunks: string[][] = []
  for (let index = 0; index < ids.length; index += ID_CHUNK) chunks.push(ids.slice(index, index + ID_CHUNK))
  const tables = ['template_phases', 'template_activities', 'template_document_requirements']
  await mapWithConcurrency(tables.flatMap(table => chunks.map(chunk => [table, chunk] as const)), 6, async ([table, chunk]) => {
    const { data } = orThrow(await supabase.from(table).select('id').in('id', chunk))
    for (const row of data ?? []) found.add((row as { id: string }).id)
  })
  return found
}

/** Planul în forma citită de `apply_template_save`. */
function rpcPlan(plan: SavePlan) {
  const replaced = plan.docUpdates.filter(item => item.attachments !== undefined)
  return {
    template_update: plan.templateUpdate,
    phase_inserts: plan.phaseInserts.map(item => item.row),
    activity_inserts: plan.activityInserts.map(item => item.row),
    doc_inserts: plan.docInserts.map(item => item.row),
    phase_updates: plan.phaseUpdates.map(item => ({ id: item.id, set: item.update })),
    activity_updates: plan.activityUpdates.map(item => ({ id: item.id, set: item.update })),
    doc_updates: plan.docUpdates.map(item => ({ id: item.id, set: item.update })),
    attachment_replacements: replaced.map(item => item.id),
    attachment_inserts: [
      ...plan.docInserts.flatMap(doc => attachmentRows(doc.row.id, doc.attachments)),
      ...replaced.flatMap(item => attachmentRows(item.id, item.attachments!)),
    ],
    removals: {
      phases: plan.phaseRemovals.map(item => item.before.id),
      activities: plan.activityRemovals.map(item => item.before.id),
      docs: plan.docRemovals.map(item => item.before.id),
    },
  }
}

async function conflict(supabase: SupabaseClient, templateId: string, templateSelect: string | undefined) {
  const template = await loadTemplateTree(supabase, templateId, templateSelect)
  if (!template) return new TemplateSaveError('Template negăsit', 404)
  return new TemplateSaveError(
    'Șablonul a fost modificat între timp de altcineva.',
    409,
    TEMPLATE_VERSION_CONFLICT,
    template,
  )
}

/**
 * Salvează arborele trimis de editor, dacă `baseVersion` e versiunea actuală.
 * Întoarce arborele salvat (cu noul `tree_version`). Aruncă `TemplateSaveError`
 * (cu `code` la conflict sau la un element șters între timp); erorile Postgres
 * (de exemplu numele ocupat, `template_name_taken`) trec mai departe, ca
 * rutele să le traducă la fel ca înainte.
 */
export async function saveTemplateTree(
  supabase: SupabaseClient,
  templateId: string,
  input: SaveTreeInput,
  options: { actorId: string; request: Request; baseVersion: number; templateSelect?: string },
) {
  const { actorId, request, baseVersion, templateSelect } = options
  const [current, slugRows] = await Promise.all([
    loadTemplateTree(supabase, templateId),
    supabase.from('template_phases').select('slug').eq('template_id', templateId).then(orThrow),
  ])
  if (!current) throw new TemplateSaveError('Template negăsit', 404)
  if (current.tree_version !== baseVersion) throw await conflict(supabase, templateId, templateSelect)

  const takenIds = await existingTemplateIds(supabase, idsOutsideTree(current, input))
  const planned = planTemplateSave(
    current,
    input,
    (slugRows.data ?? []).map((row: any) => row.slug),
    () => crypto.randomUUID(),
    takenIds,
  )
  if (!planned.ok) throw new TemplateSaveError(planned.error, planned.code ? 409 : 400, planned.code)
  const plan = planned.plan
  // Nimic de schimbat: versiunea rămâne, ca un alt editor deschis să nu
  // primească un conflict fals, și nici eticheta de propagare nu se pune.
  if (planIsEmpty(plan)) return loadTemplateTree(supabase, templateId, templateSelect)
  const templateName = plan.templateUpdate?.name ?? current.name

  const defaultConsultantIds = [...new Set([
    ...plan.activityInserts.map(item => item.row.default_consultant_id),
    ...plan.activityUpdates.map(item => item.update.default_consultant_id),
  ].filter((id): id is string => typeof id === 'string' && id.length > 0))]
  if (defaultConsultantIds.length > 0) {
    const { data: consultants, error } = await supabase
      .from('profiles')
      .select('id, role, is_active')
      .in('id', defaultConsultantIds)
    if (error) throw error
    const consultantById = new Map((consultants ?? []).map((profile: any) => [profile.id, profile]))
    for (const id of defaultConsultantIds) {
      const consultant = consultantById.get(id) as any
      if (!consultant || consultant.role !== 'consultant') {
        throw new TemplateSaveError('Implicitele de atribuire trebuie să fie consultanți existenți.')
      }
      if (consultant.is_active === false) {
        throw new TemplateSaveError('Implicitele de atribuire trebuie să fie consultanți activi.', 409)
      }
    }
  }

  // Documentele noi duplicate dintr-unul existent primesc propriile obiecte în
  // storage, ca ștergerea modelului de pe unul să nu-l rupă pe celălalt.
  // Copierea rămâne înaintea tranzacției; dacă tranzacția eșuează, copiile se
  // șterg (storage-ul nu intră în tranzacție).
  const createdPaths: string[] = []
  try {
    const reusedPaths = [...new Set(plan.docInserts.flatMap(doc =>
      doc.attachments.filter(item => item.id).map(item => item.storage_path)))]
    const referenced = await findReferencedPaths(supabase, reusedPaths)
    await mapWithConcurrency(plan.docInserts, 4, async doc => {
      if (!doc.attachments.some(item => item.id && referenced.has(item.storage_path))) return
      const copied = await copyTemplateAttachments(supabase, doc.attachments, null, null, referenced, createdPaths)
      doc.attachments = copied.attachments
    })
    for (const doc of plan.docInserts) {
      const first = doc.attachments[0]
      Object.assign(doc.row, {
        attachment_path: first?.storage_path ?? null,
        attachment_original_name: first ? first.original_name ?? null : null,
        attachment_missing_at: first?.missing_at || null,
        attachment_missing_checked_at: first?.missing_checked_at || null,
      })
    }

    const { error } = await supabase.rpc('apply_template_save', {
      p_template_id: templateId,
      p_base_version: baseVersion,
      p_actor: actorId,
      p_plan: rpcPlan(plan),
    })
    if (error) throw error
  } catch (error: any) {
    if (createdPaths.length > 0) {
      await supabase.storage.from(ATTACHMENT_BUCKET).remove(createdPaths).catch(() => undefined)
    }
    if (error?.code === 'P0001' && error.message === TEMPLATE_VERSION_CONFLICT) {
      throw await conflict(supabase, templateId, templateSelect)
    }
    if (error?.code === 'P0001' && error.message === 'template_not_found') {
      throw new TemplateSaveError('Template negăsit', 404)
    }
    // Consultantul a fost dezactivat între verificarea de mai sus și scriere.
    if (error?.code === 'P0001' && error.message === 'INACTIVE_REFERENCE') {
      throw new TemplateSaveError('Implicitele de atribuire trebuie să fie consultanți activi.', 409)
    }
    // Un element nou cu același id, inserat între timp de altă cerere.
    if (error?.code === '23505' && /_pkey"?$/.test(String(error.message ?? ''))) {
      throw await conflict(supabase, templateId, templateSelect)
    }
    throw error
  }

  // Auditul, după tranzacția reușită și în formatul de dinainte. O eroare de
  // audit nu anulează salvarea (`logActions` nu aruncă).
  await logActions(auditEntries(plan, current, templateName, actorId, request))

  return loadTemplateTree(supabase, templateId, templateSelect)
}

function auditEntries(
  plan: SavePlan,
  current: any,
  templateName: string,
  actorId: string,
  request: Request,
): LogActionParams[] {
  const entries: LogActionParams[] = []
  const add = (entry: Omit<LogActionParams, 'actorId' | 'request'>) => entries.push({ ...entry, actorId, request })
  const withDuplication = (duplication: unknown) => (duplication ? { duplication } : {})

  if (plan.templateUpdate) {
    const diff = computeDiff(current, plan.templateUpdate)
    if (!diff.isEmpty) {
      add({
        actionType: 'update',
        entityType: 'template',
        entityId: current.id,
        entityName: templateName,
        oldValues: diff.oldValues,
        newValues: diff.newValues,
        description: `Modificare sablon "${templateName}" (${diff.changedKeys.join(', ')})`,
      })
    }
  }

  for (const { row, duplication } of plan.phaseInserts) {
    add({
      actionType: duplication ? 'create' : 'add',
      entityType: 'template_phase',
      entityId: row.id,
      entityName: row.name,
      newValues: { ...row, template_name: templateName, ...withDuplication(duplication) },
      description: `${duplication ? 'Duplicare' : 'Adaugare'} faza "${row.name}" in sablonul "${templateName}"`,
    })
  }
  for (const { row, duplication, phaseName } of plan.activityInserts) {
    add({
      actionType: duplication ? 'create' : 'add',
      entityType: 'template_activity',
      entityId: row.id,
      entityName: row.name,
      newValues: { ...row, template_name: templateName, phase_name: phaseName, ...withDuplication(duplication) },
      description: `${duplication ? 'Duplicare' : 'Adaugare'} activitate "${row.name}" in faza "${phaseName}" (sablonul "${templateName}")`,
    })
  }
  for (const { row, duplication, phaseName, activityName } of plan.docInserts) {
    add({
      actionType: duplication ? 'create' : 'add',
      entityType: 'template_document',
      entityId: row.id,
      entityName: row.name,
      newValues: {
        ...row,
        template_name: templateName,
        phase_name: phaseName,
        activity_name: activityName,
        ...withDuplication(duplication),
      },
      description: `${duplication ? 'Duplicare' : 'Adaugare'} cerinta document "${row.name}" in activitatea "${activityName}" (faza "${phaseName}", sablonul "${templateName}")`,
    })
  }

  for (const { id, before, update } of plan.phaseUpdates) {
    const diff = computeDiff(before, update)
    const name = update.name ?? before.name
    add({
      actionType: 'update',
      entityType: 'template_phase',
      entityId: id,
      entityName: name,
      oldValues: { ...diff.oldValues, template_name: templateName },
      newValues: { ...diff.newValues, template_name: templateName },
      description: `Modificare faza "${name}" in sablonul "${templateName}" (${diff.changedKeys.join(', ')})`,
    })
  }
  for (const { id, before, update, phaseName } of plan.activityUpdates) {
    const diff = computeDiff(before, update)
    const name = update.name ?? before.name
    const names = { template_name: templateName, phase_name: phaseName }
    add({
      actionType: 'update',
      entityType: 'template_activity',
      entityId: id,
      entityName: name,
      oldValues: { ...diff.oldValues, ...names },
      newValues: { ...diff.newValues, ...names },
      description: `Modificare activitate "${name}" in faza "${phaseName}" (sablonul "${templateName}") (${diff.changedKeys.join(', ')})`,
    })
  }
  for (const { id, before, update, phaseName, activityName } of plan.docUpdates) {
    const diff = computeDiff(plainRow(before), update)
    const name = update.name ?? before.name
    const names = { template_name: templateName, phase_name: phaseName, activity_name: activityName }
    add({
      actionType: 'update',
      entityType: 'template_document',
      entityId: id,
      entityName: name,
      oldValues: { ...diff.oldValues, ...names },
      newValues: { ...diff.newValues, ...names },
      description: `Modificare cerinta document "${name}" in activitatea "${activityName}" (faza "${phaseName}", sablonul "${templateName}") (${diff.changedKeys.join(', ')})`,
    })
  }

  for (const { before } of plan.phaseRemovals) {
    add({
      actionType: 'delete',
      entityType: 'template_phase',
      entityId: before.id,
      entityName: before.name,
      oldValues: { ...plainRow(before), template_name: templateName },
      description: `Eliminare faza "${before.name}" din sablonul "${templateName}"`,
    })
  }
  for (const { before, parentName } of plan.activityRemovals) {
    add({
      actionType: 'delete',
      entityType: 'template_activity',
      entityId: before.id,
      entityName: before.name,
      oldValues: { ...plainRow(before), template_name: templateName, phase_name: parentName },
      description: `Eliminare activitate "${before.name}" din faza "${parentName}" (sablonul "${templateName}")`,
    })
  }
  for (const { before, parentName, grandparentName } of plan.docRemovals) {
    add({
      actionType: 'delete',
      entityType: 'template_document',
      entityId: before.id,
      entityName: before.name,
      oldValues: {
        ...plainRow(before),
        template_name: templateName,
        phase_name: grandparentName,
        activity_name: parentName,
      },
      description: `Eliminare cerinta document "${before.name}" din activitatea "${parentName}" (faza "${grandparentName}", sablonul "${templateName}")`,
    })
  }

  return entries
}
