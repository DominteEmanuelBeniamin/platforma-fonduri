import { clientHiddenReason, isClientVisibleDocument } from './client-visibility.js'
import { countLabel } from './count-label.ts'

/**
 * Documentul trimis clientului (`is_outgoing`): clientul îl vede și îl
 * descarcă, dar nu răspunde la el. Cât clientul nu-l vede, nu e trimis, ci de
 * trimis — indiferent dacă e în pregătire el însuși sau faza ori activitatea
 * lui. Regula stă aici ca rândul, fișa și coloana „Documente” să spună la fel.
 */
type SentDocumentLike = {
  id?: string
  visibility?: string | null
  activity_id?: string | null
  /** Activitatea cu faza ei, ca în răspunsul API-ului. */
  activity?: unknown
  is_outgoing?: boolean | null
  deleted_at?: string | null
}

export type SentDocumentState = {
  label: 'De trimis' | 'Trimis clientului' | 'De la consultant'
  /** Explicația din tooltip. */
  hint: string
}

export function sentDocumentState(doc: SentDocumentLike, viewer: 'team' | 'client'): SentDocumentState {
  if (viewer === 'client') {
    return { label: 'De la consultant', hint: 'Document de citit sau de completat; nu trebuie încărcat nimic înapoi.' }
  }
  if ((doc.visibility ?? 'draft') !== 'published') {
    return { label: 'De trimis', hint: 'Documentul e în pregătire: clientul nu-l vede încă.' }
  }
  if (!isClientVisibleDocument(doc)) {
    const reason = clientHiddenReason(doc as Parameters<typeof clientHiddenReason>[0], 'document')
    return { label: 'De trimis', hint: `Publicat, dar clientul nu-l vede${reason ? `: ${reason}` : ''}.` }
  }
  return { label: 'Trimis clientului', hint: 'Document de citit sau de completat; clientul nu trebuie să răspundă.' }
}

/** Grupul documentelor trimise direct din proiect, fără activitate: titlul din pagină și din căutare. */
export function sentGroupTitle(viewer: 'team' | 'client'): string {
  return viewer === 'client' ? 'Documente de la consultant' : 'Documente trimise clientului'
}

export type SentDocumentCount = { total: number; visible: number }

/** Documentele trimise puse într-o activitate; cele șterse nu se numără. */
export function activitySentDocuments(activityId: string, requests: readonly SentDocumentLike[]): SentDocumentCount {
  const count = { total: 0, visible: 0 }
  for (const request of requests) {
    if (!request.is_outgoing || request.deleted_at) continue
    const parentId = (request.activity as { id?: string } | null | undefined)?.id ?? request.activity_id
    if (parentId !== activityId) continue
    count.total++
    if (isClientVisibleDocument(request)) count.visible++
  }
  return count
}

/** „1 document trimis clientului”, „2 documente de trimis clientului”, „1 document de la consultant”. */
export function sentDocumentsLabel(count: SentDocumentCount, viewer: 'team' | 'client'): string {
  if (viewer === 'client') return countLabel(count.total, 'document de la consultant', 'documente de la consultant')
  return count.visible === count.total
    ? countLabel(count.total, 'document trimis clientului', 'documente trimise clientului')
    : countLabel(count.total, 'document de trimis clientului', 'documente de trimis clientului')
}
