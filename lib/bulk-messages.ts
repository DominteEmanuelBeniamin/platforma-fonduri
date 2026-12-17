import { countLabel } from './count-label.ts'
import type { BulkAction, BulkReason, BulkResult, RestoreValue } from './project-bulk-plan.ts'

/**
 * Textele acțiunilor în bloc (#152): ce s-a schimbat și ce s-a sărit, pe
 * motive, într-o singură propoziție de toast. Codurile de motiv vin de la
 * server (`lib/project-bulk-plan.ts`); aici sunt doar cuvintele lor.
 */

export const BULK_REASON_LABEL: Record<BulkReason, string> = {
  closed: 'cerere închisă',
  completed: 'activitate finalizată',
  past_date: 'ar fi ajuns în trecut',
  no_deadline: 'fără termen',
  not_member: 'nu e în echipa proiectului',
  inactive_assignee: 'responsabil dezactivat',
  would_clear_published: 'vizibil clientului, nu poate rămâne gol',
  already_published: 'deja publicat',
  parent_blocked: 'activitatea de deasupra nu se poate publica',
  not_applicable: 'nu se aplică (fază sau document trimis)',
  changed_since: 'schimbat între timp de altcineva',
}

export type BulkMessage = { text: string; variant: 'success' | 'warning' | 'info' }

/** „15 ian.”: ziua aleasă, fără an dacă e anul curent. `YYYY-MM-DD` → text. */
export function bulkDayLabel(day: string, now = new Date()): string {
  const [y, m, d] = day.slice(0, 10).split('-').map(Number)
  const date = new Date(y, m - 1, d)
  return date.toLocaleDateString('ro-RO', y === now.getFullYear()
    ? { day: 'numeric', month: 'short' }
    : { day: 'numeric', month: 'short', year: 'numeric' })
}

/** Ce s-a sărit, grupat pe motiv: „activitate finalizată: 1; fără termen: 2”. */
export function skippedBreakdown(results: readonly BulkResult[]): string {
  const counts = new Map<string, number>()
  for (const row of results) {
    if (row.outcome !== 'skipped' && row.outcome !== 'blocked') continue
    const label = row.reason ? BULK_REASON_LABEL[row.reason] : 'nu se poate'
    counts.set(label, (counts.get(label) ?? 0) + 1)
  }
  return [...counts].map(([label, n]) => `${label}: ${n}`).join('; ')
}

function changedPhrase(action: BulkAction, changed: number, context: { day?: string; days?: number; assigneeName?: string | null }) {
  const many = countLabel(changed, 'element', 'elemente')
  switch (action) {
    case 'set_deadline':
      return `Am pus termenul ${context.day ? bulkDayLabel(context.day) : ''} pentru ${many}.`.replace('  ', ' ')
    case 'shift_deadline': {
      const days = context.days ?? 0
      const span = countLabel(Math.abs(days), 'zi', 'zile')
      return `Am mutat termenul cu ${span} ${days < 0 ? 'mai devreme' : 'mai târziu'} pentru ${many}.`
    }
    case 'assign':
      return context.assigneeName
        ? `Am atribuit ${many} lui ${context.assigneeName}.`
        : `Am scos responsabilul de la ${many}.`
    case 'publish':
      return `Am publicat ${many}.`
    case 'restore':
      return `Am readus ${many} la cum erau.`
  }
}

/**
 * Propoziția toastului de după un lot. Verde doar când s-a aplicat tot; cu
 * ceva sărit, avertisment; fără nicio schimbare, informație.
 */
export function bulkResultMessage(
  action: BulkAction,
  results: readonly BulkResult[],
  context: { day?: string; days?: number; assigneeName?: string | null } = {},
): BulkMessage {
  const changed = results.filter(row => row.outcome === 'changed').length
  const unchanged = results.filter(row => row.outcome === 'unchanged').length
  const skipped = results.filter(row => row.outcome === 'skipped' || row.outcome === 'blocked').length

  const parts: string[] = []
  parts.push(changed > 0 ? changedPhrase(action, changed, context) : 'N-am schimbat nimic.')
  if (unchanged > 0) {
    parts.push(action === 'restore'
      ? `${countLabel(unchanged, 'element era', 'elemente erau')} deja cum fuseseră.`
      : `${countLabel(unchanged, 'element avea', 'elemente aveau')} deja valoarea aleasă.`)
  }
  if (skipped > 0) {
    const onlyChangedSince = results.every(row => (row.outcome !== 'skipped' && row.outcome !== 'blocked') || row.reason === 'changed_since')
    parts.push(action !== 'restore'
      ? `Am sărit ${skipped} — ${skippedBreakdown(results)}.`
      : onlyChangedSince
        ? `${countLabel(skipped, 'element a rămas', 'elemente au rămas')} cum ${skipped === 1 ? 'l-a' : 'le-a'} schimbat altcineva între timp.`
        : `${countLabel(skipped, 'element a rămas', 'elemente au rămas')} neschimbate — ${skippedBreakdown(results)}.`)
  }
  return {
    text: parts.join(' '),
    variant: skipped > 0 ? 'warning' : changed > 0 ? 'success' : 'info',
  }
}

/**
 * Valorile pentru „Anulează”: pe fiecare element schimbat, valoarea de dinainte
 * și cea pusă de lot (garda: se restaurează doar dacă încă e aceea).
 */
export function restoreValues(results: readonly BulkResult[]): RestoreValue[] {
  return results.flatMap((row): RestoreValue[] => {
    if (row.outcome !== 'changed' || !row.before || !row.after) return []
    if ('deadline_at' in row.after) {
      return [{ kind: row.kind, id: row.id, deadline_at: row.before.deadline_at ?? null, expected: row.after.deadline_at ?? null }]
    }
    if ('assigned_to' in row.after) {
      return [{ kind: row.kind, id: row.id, assigned_to: row.before.assigned_to ?? null, expected: row.after.assigned_to ?? null }]
    }
    return []
  })
}
