/**
 * Corpul cererii de salvare a unui șablon, din starea editorului (#150, 7.1).
 *
 * Același corp îl trimit salvarea manuală și cea automată, iar salvarea
 * automată compară corpul nou cu ultimul salvat ca să știe dacă are ce
 * trimite: ce se compară și ce pleacă sunt astfel același lucru. Starea de
 * afișare (faze deschise sau strânse) nu intră în corp, deci deschiderea unei
 * faze nu salvează nimic.
 *
 * Fără importuri cu alias: testele (`node --test`) îl încarcă direct.
 */

import type { DeadlineAnchor } from './template-deadlines.ts'

type Duplication = Record<string, unknown>

type AttachmentLike = {
  id?: string
  storage_path: string
  original_name?: string | null
  mime_type?: string | null
  file_size?: number | null
  order_index?: number
  missing_at?: string | null
  missing_checked_at?: string | null
}

type DocLike = {
  id: string
  name: string
  description?: string | null
  is_outgoing?: boolean
  requirement_type: string
  deadline_offset_days?: number | null
  templateAttachments?: readonly AttachmentLike[]
  templateFileRemoved?: boolean
  duplication?: Duplication
  sourceLocalId?: string
}

type ActivityLike = {
  id: string
  name: string
  default_consultant_id?: string | null
  deadline_offset_days?: number | null
  document_requirements: readonly DocLike[]
  duplication?: Duplication
  sourceLocalId?: string
}

type PhaseLike = {
  id: string
  name: string
  project_status_id: string | null
  activities: readonly ActivityLike[]
  duplication?: Duplication
  sourceLocalId?: string
}

export type TemplateSaveBody = {
  name: string
  description: string | null
  /** De la ce dată se socotesc termenele relative (#152). */
  deadline_anchor: DeadlineAnchor
  phases: Array<{
    id: string
    name: string
    project_status_id: string | null
    duplication?: Duplication
    source_local_id?: string
    activities: Array<{
      id: string
      name: string
      default_consultant_id: string | null
      deadline_offset_days: number | null
      duplication?: Duplication
      source_local_id?: string
      document_requirements: Array<{
        id: string
        name: string
        description: string | null
        is_outgoing?: boolean
        requirement_type: string
        deadline_offset_days: number | null
        attachments: AttachmentLike[]
        duplication?: Duplication
        source_local_id?: string
      }>
    }>
  }>
}

export function buildTemplateSaveBody(form: {
  name: string
  description: string
  deadline_anchor: DeadlineAnchor
  phases: readonly PhaseLike[]
}): TemplateSaveBody {
  return {
    name: form.name.trim(),
    description: form.description.trim() || null,
    deadline_anchor: form.deadline_anchor,
    phases: form.phases.map(phase => ({
      id: phase.id,
      name: phase.name,
      project_status_id: phase.project_status_id || null,
      duplication: phase.duplication,
      source_local_id: phase.sourceLocalId,
      activities: phase.activities.map(activity => ({
        id: activity.id,
        name: activity.name,
        default_consultant_id: activity.default_consultant_id || null,
        deadline_offset_days: activity.deadline_offset_days ?? null,
        duplication: activity.duplication,
        source_local_id: activity.sourceLocalId,
        document_requirements: activity.document_requirements.map(doc => ({
          id: doc.id,
          name: doc.name,
          description: doc.description || null,
          is_outgoing: doc.is_outgoing,
          requirement_type: doc.is_outgoing ? 'optional' : doc.requirement_type,
          // Documentele trimise clientului nu au termen în proiect (#152).
          deadline_offset_days: doc.is_outgoing ? null : doc.deadline_offset_days ?? null,
          // Fișierele se urcă în storage la atașare (D9): în corp intră doar
          // atașamentele urcate deja.
          attachments: doc.templateFileRemoved ? [] : [...(doc.templateAttachments ?? [])],
          duplication: doc.duplication,
          source_local_id: doc.sourceLocalId,
        })),
      })),
    })),
  }
}

/** Corpul ca text, pentru comparația „s-a schimbat ceva?” (cheile `undefined` dispar, ca la trimitere). */
export function saveBodyKey(body: TemplateSaveBody): string {
  return JSON.stringify(body)
}

/** Doar structura (ancora termenelor și fazele): dacă e la fel, s-au schimbat doar numele sau descrierea. */
export function saveBodyStructureKey(body: TemplateSaveBody): string {
  return JSON.stringify([body.deadline_anchor, body.phases])
}
