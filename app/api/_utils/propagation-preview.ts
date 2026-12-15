/* eslint-disable @typescript-eslint/no-explicit-any */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isProjectActive } from '@/lib/project-lifecycle'

function normalizeLabel(value: string | null | undefined) {
  return (value ?? '').trim().toLowerCase()
}

function normalizeSlug(value: string | null | undefined) {
  return normalizeLabel(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
}

function addBlockedReason(blocked: string[], reason: string) {
  if (!blocked.includes(reason)) blocked.push(reason)
}

/**
 * Proiectul mai are ceva de primit din șablon sau e blocat de un conflict.
 * Eticheta „Modificări neaplicate” se stinge când niciun proiect în lucru nu
 * mai e așa. Cele încheiate nu se întreabă: nu primesc nimic din șablon (D8),
 * deci ar ține eticheta aprinsă până la redeschidere.
 */
export function needsPropagation(preview: Awaited<ReturnType<typeof buildProjectPreview>>) {
  const { phases, activities, document_requests } = preview.totals
  return !preview.eligible || phases + activities + document_requests > 0
}

export async function buildProjectPreview(supabaseAdmin: SupabaseClient, project: any, template: any) {
  const { data: phases, error: phasesError } = await supabaseAdmin
    .from('project_phases')
    .select('id, source_template_phase_id, name, slug, project_status_id')
    .eq('project_id', project.id)

  if (phasesError) throw phasesError

  const phaseRows = phases ?? []
  const phaseBySource = new Map(
    phaseRows
      .filter((phase: any) => phase.source_template_phase_id)
      .map((phase: any) => [phase.source_template_phase_id, phase])
  )
  const phaseByName = new Map(phaseRows.map((phase: any) => [normalizeLabel(phase.name), phase]))
  const phaseBySlug = new Map(phaseRows.map((phase: any) => [normalizeSlug(phase.slug || phase.name), phase]))

  const phaseIds = phaseRows.map((phase: any) => phase.id)
  const { data: activities, error: activitiesError } = phaseIds.length
      ? await supabaseAdmin
        .from('project_activities')
        .select('id, phase_id, source_template_activity_id, name')
        .in('phase_id', phaseIds)
    : { data: [], error: null }

  if (activitiesError) throw activitiesError

  const activityRows = activities ?? []
  const activityBySource = new Map(
    activityRows
      .filter((activity: any) => activity.source_template_activity_id)
      .map((activity: any) => [activity.source_template_activity_id, activity])
  )
  const activitiesByPhase = new Map<string, any[]>()
  for (const activity of activityRows) {
    const phaseActivities = activitiesByPhase.get(activity.phase_id) ?? []
    phaseActivities.push(activity)
    activitiesByPhase.set(activity.phase_id, phaseActivities)
  }

  const { data: docs, error: docsError } = await supabaseAdmin
    .from('document_requirements')
    .select('id, activity_id, name, status, source_template_document_requirement_id, attachment_path, attachment_original_name, is_outgoing, attachments:document_requirement_attachments(id, storage_path, original_name, order_index)')
    .eq('project_id', project.id)
    .is('deleted_at', null)

  if (docsError) throw docsError

  const docRows = docs ?? []
  const docBySource = new Map(
    docRows
      .filter((doc: any) => doc.source_template_document_requirement_id)
      .map((doc: any) => [doc.source_template_document_requirement_id, doc])
  )
  const docsByActivity = new Map<string, any[]>()
  for (const doc of docRows) {
    if (!doc.activity_id) continue
    const activityDocs = docsByActivity.get(doc.activity_id) ?? []
    activityDocs.push(doc)
    docsByActivity.set(doc.activity_id, activityDocs)
  }

  const additions = {
    phases: [] as any[],
    activities: [] as any[],
    document_requests: [] as any[],
  }
  const updates = {
    phases: [] as any[],
    activities: [] as any[],
    document_requests: [] as any[],
  }
  const blocked: string[] = []

  for (const tPhase of template.phases ?? []) {
    const phase = phaseBySource.get(tPhase.id)
    if (!phase) {
      const phaseName = normalizeLabel(tPhase.name)
      const phaseSlug = normalizeSlug(tPhase.slug || tPhase.name)
      const conflictingPhase = phaseByName.get(phaseName) || phaseBySlug.get(phaseSlug)
      if (conflictingPhase && conflictingPhase.source_template_phase_id !== tPhase.id) {
        addBlockedReason(
          blocked,
          `Proiectul are deja faza "${conflictingPhase.name}" fără legătură cu faza "${tPhase.name}" din template.`
        )
      }
      additions.phases.push({ id: tPhase.id, name: tPhase.name })
    } else if (phase.name !== tPhase.name || phase.project_status_id !== tPhase.project_status_id) {
      updates.phases.push({ id: tPhase.id, name: tPhase.name })
    }

    for (const tActivity of tPhase.activities ?? []) {
      const activity = activityBySource.get(tActivity.id)
      if (!activity) {
        if (phase) {
          const conflictingActivity = (activitiesByPhase.get(phase.id) ?? []).find((projectActivity: any) =>
            normalizeLabel(projectActivity.name) === normalizeLabel(tActivity.name) &&
            projectActivity.source_template_activity_id !== tActivity.id
          )
          if (conflictingActivity) {
            addBlockedReason(
              blocked,
              `Faza "${phase.name}" are deja activitatea "${conflictingActivity.name}" fără legătură cu activitatea "${tActivity.name}" din template. Redenumește activitatea locală sau leag-o manual de template înainte de propagare.`
            )
          }
        }
        additions.activities.push({ id: tActivity.id, name: tActivity.name, parent_phase_id: tPhase.id })
      } else if (activity.name !== tActivity.name) {
        updates.activities.push({ id: tActivity.id, name: tActivity.name, parent_phase_id: tPhase.id })
      }

      for (const tDoc of tActivity.document_requirements ?? []) {
        const doc = docBySource.get(tDoc.id)
        if (!doc) {
          if (activity) {
            const conflictingDoc = (docsByActivity.get(activity.id) ?? []).find((projectDoc: any) =>
              normalizeLabel(projectDoc.name) === normalizeLabel(tDoc.name) &&
              projectDoc.source_template_document_requirement_id !== tDoc.id
            )
            if (conflictingDoc) {
              addBlockedReason(
                blocked,
                `Activitatea "${activity.name}" are deja cererea de document "${conflictingDoc.name}" fără legătură cu cererea "${tDoc.name}" din template. Redenumește cererea locală sau leag-o manual de template înainte de propagare.`
              )
            }
          }
          additions.document_requests.push({
            id: tDoc.id,
            name: tDoc.name,
            parent_activity_id: tActivity.id,
          })
        } else if (
          // O cerere închisă nu se modifică până la redeschidere (D13), deci nici
          // propagarea nu o atinge: aplicarea o sare, cu avertisment.
          doc.status !== 'closed' &&
          activity &&
          (doc.activity_id !== activity.id ||
          Boolean(doc.is_outgoing) !== Boolean(tDoc.is_outgoing) ||
          (
            // Un model marcat lipsă nu ajunge în proiect ca `attachment_path`,
            // iar aplicarea îl sare; fără excepția asta, preview-ul l-ar arăta
            // „de propagat” la nesfârșit.
            (!tDoc.attachment_missing_at && (
              doc.attachment_path !== tDoc.attachment_path ||
              doc.attachment_original_name !== (tDoc.attachment_original_name || null)
            )) ||
            JSON.stringify((doc.attachments ?? []).map((a: any) => [a.storage_path, a.original_name])) !==
              JSON.stringify((tDoc.attachments ?? []).map((a: any) => [a.storage_path, a.original_name]))
          )
          )
        ) {
          updates.document_requests.push({
            id: tDoc.id,
            name: tDoc.name,
            parent_activity_id: tActivity.id,
          })
        }
      }
    }
  }

  const totals = {
    phases: additions.phases.length + updates.phases.length,
    activities: additions.activities.length + updates.activities.length,
    document_requests: additions.document_requests.length + updates.document_requests.length,
  }

  // Un proiect încheiat nu primește nimic din șablon (D8). Apare ca blocat doar
  // dacă ar fi avut ce primi: altfel dialogul s-ar deschide degeaba, pentru un
  // proiect fără nicio modificare de propagat.
  if (!isProjectActive(project) && (totals.phases + totals.activities + totals.document_requests > 0 || blocked.length > 0)) {
    addBlockedReason(blocked, 'Proiectul e încheiat; nu primește modificări din șablon. Redeschide-l ca să le primească.')
  }

  return {
    project_id: project.id,
    project_title: project.title,
    eligible: blocked.length === 0,
    blocked_reasons: blocked,
    additions,
    updates,
    totals,
  }
}
