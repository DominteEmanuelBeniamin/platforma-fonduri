/**
 * Copia locală a editorului de șabloane (#150, D12): ce ai lucrat și n-a
 * ajuns pe server stă în `localStorage`, pe utilizator și pe șablon. Așa
 * supraviețuiește unei închideri de tab, unui Înapoi din browser sau unei
 * sesiuni expirate, și se poate restaura la redeschidere.
 *
 * Funcțiile de aici sunt pure (fără `localStorage`), ca să poată fi testate
 * direct cu `node --test`. Fără importuri cu alias.
 */

import { isDeadlineAnchor, type DeadlineAnchor } from './template-deadlines.ts'
import { templateFormDirty, type TemplateFormState } from './template-form.ts'

export const LOCAL_DRAFT_PREFIX = 'bonie:sablon-ciorna:v1:'

/** Cheile unui utilizator încep așa; la ieșirea din cont se șterg toate. */
export function localDraftUserPrefix(userId: string) {
  return `${LOCAL_DRAFT_PREFIX}${userId}:`
}

export function localDraftKey(userId: string, templateId: string) {
  return `${localDraftUserPrefix(userId)}${templateId}`
}

type DraftAttachment = {
  id: string
  storage_path: string
  original_name: string | null
  mime_type?: string | null
  file_size?: number | null
  order_index?: number
  missing_at?: string | null
  missing_checked_at?: string | null
}

type DraftDuplication = {
  source_kind: 'persistent' | 'local'
  source_entity_type: 'template_phase' | 'template_activity' | 'template_document'
  source_id: string | null
  source_name: string
}

export type DraftDoc = {
  id: string
  name: string
  description: string
  is_outgoing: boolean
  requirement_type: string
  deadline_offset_days?: number | null
  templateAttachments: DraftAttachment[]
  templateFileName: string | null
  templateFileMissingAt?: string | null
  templateFileRemoved?: boolean
  duplication?: DraftDuplication
  sourceLocalId?: string
}

export type DraftActivity = {
  id: string
  name: string
  default_consultant_id?: string
  deadline_offset_days?: number | null
  document_requirements: DraftDoc[]
  duplication?: DraftDuplication
  sourceLocalId?: string
}

export type DraftPhase = {
  id: string
  name: string
  project_status_id: string | null
  activities: DraftActivity[]
  duplication?: DraftDuplication
  sourceLocalId?: string
}

export type LocalDraft = {
  v: 1
  templateId: string
  /** `true` dacă șablonul nu exista pe server când s-a scris copia. */
  isNew: boolean
  name: string
  description: string
  /** Ancora termenelor relative (#152); o copie scrisă înainte de ele are `start`. */
  deadline_anchor: DeadlineAnchor
  phases: DraftPhase[]
  /** Versiunea arborelui de la care a pornit editarea (după Faza 2). */
  baseVersion: number | null
  /** `updated_at` al șablonului la deschidere, cât nu există versiune. */
  baseUpdatedAt: string | null
  /** Momentul scrierii copiei, ISO. */
  savedAt: string
}

/** Forma minimă a editorului din care se face copia; `templateFiles` și `expanded` se ignoră. */
type EditorPhase = {
  id: string
  name: string
  project_status_id: string | null
  activities: Array<{
    id: string
    name: string
    default_consultant_id?: string
    deadline_offset_days?: number | null
    document_requirements: Array<{
      id: string
      name: string
      description: string
      is_outgoing: boolean
      requirement_type: string
      deadline_offset_days?: number | null
      templateAttachments: DraftAttachment[]
      templateFileName: string | null
      templateFileMissingAt?: string | null
      templateFileRemoved?: boolean
      duplication?: DraftDuplication
      sourceLocalId?: string
    }>
    duplication?: DraftDuplication
    sourceLocalId?: string
  }>
  duplication?: DraftDuplication
  sourceLocalId?: string
}

/**
 * Copia de scris. Obiectele `File` nu se pot păstra în `localStorage`: un
 * fișier atașat și neurcat se pierde, iar cererea cere după restaurare să fie
 * atașat din nou. Starea de afișare (`expanded`) nu contează.
 */
export function buildLocalDraft(input: {
  templateId: string
  isNew: boolean
  name: string
  description: string
  deadline_anchor: DeadlineAnchor
  phases: readonly EditorPhase[]
  baseVersion?: number | null
  baseUpdatedAt?: string | null
  now?: Date
}): LocalDraft {
  return {
    v: 1,
    templateId: input.templateId,
    isNew: input.isNew,
    name: input.name,
    description: input.description,
    deadline_anchor: input.deadline_anchor,
    phases: input.phases.map(phase => ({
      id: phase.id,
      name: phase.name,
      project_status_id: phase.project_status_id ?? null,
      ...(phase.duplication ? { duplication: phase.duplication } : {}),
      ...(phase.sourceLocalId ? { sourceLocalId: phase.sourceLocalId } : {}),
      activities: phase.activities.map(activity => ({
        id: activity.id,
        name: activity.name,
        default_consultant_id: activity.default_consultant_id || '',
        deadline_offset_days: activity.deadline_offset_days ?? null,
        ...(activity.duplication ? { duplication: activity.duplication } : {}),
        ...(activity.sourceLocalId ? { sourceLocalId: activity.sourceLocalId } : {}),
        document_requirements: activity.document_requirements.map(doc => ({
          id: doc.id,
          name: doc.name,
          description: doc.description ?? '',
          is_outgoing: doc.is_outgoing === true,
          requirement_type: doc.requirement_type,
          deadline_offset_days: doc.deadline_offset_days ?? null,
          templateAttachments: (doc.templateAttachments ?? []).map(attachment => ({ ...attachment })),
          // Numele vine din atașamente: un fișier neurcat nu mai există după restaurare.
          templateFileName: doc.templateAttachments?.[0]?.original_name
            || doc.templateAttachments?.[0]?.storage_path.split('/').pop()
            || null,
          templateFileMissingAt: doc.templateFileMissingAt ?? null,
          templateFileRemoved: doc.templateFileRemoved === true,
          ...(doc.duplication ? { duplication: doc.duplication } : {}),
          ...(doc.sourceLocalId ? { sourceLocalId: doc.sourceLocalId } : {}),
        })),
      })),
    })),
    baseVersion: input.baseVersion ?? null,
    baseUpdatedAt: input.baseUpdatedAt ?? null,
    savedAt: (input.now ?? new Date()).toISOString(),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const isString = (value: unknown): value is string => typeof value === 'string'
const isOptionalOffset = (value: unknown) => value === undefined || value === null || Number.isInteger(value)

function validDoc(value: unknown): value is DraftDoc {
  return isRecord(value) && isString(value.id) && isString(value.name) && isString(value.description)
    && typeof value.is_outgoing === 'boolean' && isString(value.requirement_type)
    && isOptionalOffset(value.deadline_offset_days)
    && Array.isArray(value.templateAttachments)
    && value.templateAttachments.every(item => isRecord(item) && isString(item.id) && isString(item.storage_path))
}

function validActivity(value: unknown): value is DraftActivity {
  return isRecord(value) && isString(value.id) && isString(value.name)
    && isOptionalOffset(value.deadline_offset_days)
    && Array.isArray(value.document_requirements) && value.document_requirements.every(validDoc)
}

function validPhase(value: unknown): value is DraftPhase {
  return isRecord(value) && isString(value.id) && isString(value.name)
    && (value.project_status_id === null || isString(value.project_status_id))
    && Array.isArray(value.activities) && value.activities.every(validActivity)
}

/**
 * Citește o copie. Una stricată, dintr-o altă versiune a formatului sau a
 * altui șablon se ignoră (`null`): mai bine nimic decât un editor rupt.
 */
export function parseLocalDraft(raw: string | null, templateId?: string): LocalDraft | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(value) || value.v !== 1) return null
  if (!isString(value.templateId) || (templateId !== undefined && value.templateId !== templateId)) return null
  if (!isString(value.name) || !isString(value.description) || !isString(value.savedAt)) return null
  if (typeof value.isNew !== 'boolean') return null
  if (!Array.isArray(value.phases) || !value.phases.every(validPhase)) return null
  if (value.baseVersion !== null && typeof value.baseVersion !== 'number') return null
  if (value.baseUpdatedAt !== null && !isString(value.baseUpdatedAt)) return null
  if (value.deadline_anchor !== undefined && !isDeadlineAnchor(value.deadline_anchor)) return null
  return { ...value, deadline_anchor: value.deadline_anchor ?? 'start' } as LocalDraft
}

/** Copia diferă de ce e acum pe server (sau în editor)? Aceeași amprentă ca „modificări nesalvate”. */
export function localDraftDiffers(draft: LocalDraft, current: TemplateFormState): boolean {
  return templateFormDirty(
    { name: draft.name, description: draft.description, deadline_anchor: draft.deadline_anchor, phases: draft.phases },
    current,
  )
}

/**
 * Șablonul s-a schimbat pe server după ce a pornit copia: restaurarea ar
 * înlocui ce a salvat altcineva între timp.
 */
export function localDraftIsStale(
  draft: LocalDraft,
  server: { tree_version?: number | null; updated_at?: string | null },
): boolean {
  if (draft.baseVersion !== null && typeof server.tree_version === 'number') {
    return draft.baseVersion !== server.tree_version
  }
  if (draft.baseUpdatedAt !== null && server.updated_at) {
    return draft.baseUpdatedAt !== server.updated_at
  }
  return false
}

/** Ce folosim din `Storage`; testele dau un obiect simplu. */
export type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

/**
 * Scrie copia. Spațiul plin (`QuotaExceededError`) sau un `localStorage`
 * blocat nu au voie să strice editorul: copia e o plasă de siguranță.
 */
export function writeLocalDraft(storage: DraftStorage, userId: string, draft: LocalDraft): boolean {
  try {
    storage.setItem(localDraftKey(userId, draft.templateId), JSON.stringify(draft))
    return true
  } catch (error) {
    console.warn('Copia locală a șablonului nu s-a putut scrie:', error)
    return false
  }
}

export function readLocalDraft(storage: DraftStorage, userId: string, templateId: string): LocalDraft | null {
  try {
    return parseLocalDraft(storage.getItem(localDraftKey(userId, templateId)), templateId)
  } catch {
    return null
  }
}

export function removeLocalDraft(storage: DraftStorage, userId: string, templateId: string) {
  try {
    storage.removeItem(localDraftKey(userId, templateId))
  } catch {
    // Un localStorage blocat n-are ce șterge.
  }
}

function userKeys(storage: DraftStorage, userId: string): string[] {
  const prefix = localDraftUserPrefix(userId)
  const keys: string[] = []
  try {
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (key?.startsWith(prefix)) keys.push(key)
    }
  } catch {
    return []
  }
  return keys
}

/** La ieșirea din cont: copiile utilizatorului nu rămân pe un calculator comun. */
export function clearUserLocalDrafts(storage: DraftStorage, userId: string) {
  for (const key of userKeys(storage, userId)) {
    try {
      storage.removeItem(key)
    } catch {
      // idem
    }
  }
}

/**
 * Cea mai nouă copie a unui șablon nou, încă necreat pe server. „Șablon nou”
 * primește alt id la fiecare deschidere, deci copia se caută după formă, nu
 * după cheie. Copiile șabloanelor create între timp (`existingIds`) nu contează.
 */
export function findNewLocalDraft(
  storage: DraftStorage,
  userId: string,
  existingIds: ReadonlySet<string>,
): LocalDraft | null {
  let newest: LocalDraft | null = null
  for (const key of userKeys(storage, userId)) {
    let draft: LocalDraft | null = null
    try {
      draft = parseLocalDraft(storage.getItem(key))
    } catch {
      draft = null
    }
    if (!draft || !draft.isNew || existingIds.has(draft.templateId)) continue
    if (!newest || draft.savedAt > newest.savedAt) newest = draft
  }
  return newest
}
