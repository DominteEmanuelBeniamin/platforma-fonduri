/**
 * Validarea formularului de șablon, fără efecte (#150, 7.1). Înainte, aceeași
 * funcție deschidea și fazele cu erori, deci nu putea rula la fiecare salvare
 * automată; deschiderea a rămas în pagină, doar la „Gata” și „Salvează
 * modificările”.
 *
 * Fără importuri cu alias: testele (`node --test`) îl încarcă direct.
 */

type DocLike = {
  id: string
  name: string
  is_outgoing?: boolean
  templateFileName?: string | null
  templateFiles?: readonly { name: string }[]
  templateAttachments?: readonly unknown[]
  /** Fișierele atașate se urcă imediat (D9); cât durează sau dacă a eșuat. */
  uploadState?: 'uploading' | 'failed'
}

type ActivityLike = { id: string; name: string; document_requirements: readonly DocLike[] }
type PhaseLike = { id: string; name: string; activities: readonly ActivityLike[] }

export type TemplateValidationResult = {
  ok: boolean
  /** Cheile câmpurilor cu erori: `template:name`, `phase:<id>:name`, `doc:<f>:<a>:<d>:templateFile`… */
  errors: Set<string>
  firstMessage: string | null
}

export function validateTemplate(form: { name: string; phases: readonly PhaseLike[] }): TemplateValidationResult {
  const errors = new Set<string>()
  const messages: string[] = []

  if (!form.name.trim()) {
    errors.add('template:name')
    messages.push('Numele template-ului este obligatoriu.')
  }

  form.phases.forEach((phase, phaseIdx) => {
    const phaseLabel = phase.name.trim() || `Faza ${phaseIdx + 1}`
    if (!phase.name.trim()) {
      errors.add(`phase:${phase.id}:name`)
      messages.push(`Faza ${phaseIdx + 1} nu are nume.`)
    }

    phase.activities.forEach((activity, activityIdx) => {
      const activityLabel = activity.name.trim() || `Activitatea ${activityIdx + 1}`
      if (!activity.name.trim()) {
        errors.add(`activity:${phase.id}:${activity.id}:name`)
        messages.push(`Activitatea ${activityIdx + 1} din faza "${phaseLabel}" nu are nume.`)
      }

      activity.document_requirements.forEach((doc, docIdx) => {
        const docLabel = doc.name.trim() || `#${docIdx + 1}`
        if (!doc.name.trim()) {
          errors.add(`doc:${phase.id}:${activity.id}:${doc.id}:name`)
          messages.push(`Cererea de document ${docIdx + 1} din activitatea "${activityLabel}" nu are nume.`)
        }
        if (doc.uploadState === 'failed') {
          errors.add(`doc:${phase.id}:${activity.id}:${doc.id}:templateFile`)
          messages.push(`Fișierul cererii "${docLabel}" nu s-a încărcat. Reîncearcă din cerere.`)
        } else if (doc.is_outgoing && !doc.uploadState && (doc.templateAttachments?.length ?? 0) === 0) {
          errors.add(`doc:${phase.id}:${activity.id}:${doc.id}:templateFile`)
          messages.push(`Documentul de trimis "${docLabel}" din activitatea "${activityLabel}" nu are fișier atașat.`)
        }
      })
    })
  })

  return { ok: errors.size === 0, errors, firstMessage: messages[0] ?? null }
}

/**
 * De ce nu poate pleca încă salvarea manuală din cauza fișierelor: unul se
 * urcă (se așteaptă) sau unul n-a reușit (se reîncearcă din cerere).
 */
export function pendingUploadMessage(phases: readonly PhaseLike[]): string | null {
  const docs = phases.flatMap(phase => phase.activities.flatMap(activity => activity.document_requirements))
  if (docs.some(doc => doc.uploadState === 'failed')) return 'Un fișier nu s-a încărcat. Reîncearcă din cererea lui, apoi salvează.'
  if (docs.some(doc => doc.uploadState === 'uploading')) return 'Așteaptă să se termine încărcarea fișierelor, apoi salvează.'
  return null
}

/** Un fișier încă se urcă: salvarea așteaptă, fără să fie o eroare. */
export function hasPendingUploads(phases: readonly PhaseLike[]): boolean {
  return phases.some(phase => phase.activities.some(activity =>
    activity.document_requirements.some(doc => doc.uploadState === 'uploading')))
}

export const NEW_DRAFT_REASON = 'Ciorna se salvează după ce îi dai un nume și adaugi prima fază.'

/**
 * De ce nu se poate salva automat acum (`null` = se poate). O ciornă nouă se
 * creează abia când are nume și cel puțin o fază (D8).
 */
export function autosaveBlocker(form: { name: string; phases: readonly PhaseLike[] }, isNew: boolean): string | null {
  if (isNew && (!form.name.trim() || form.phases.length === 0)) return NEW_DRAFT_REASON
  const result = validateTemplate(form)
  return result.ok ? null : result.firstMessage
}
