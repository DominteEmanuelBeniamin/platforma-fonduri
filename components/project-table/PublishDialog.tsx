'use client'

import { useRef, useState, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { CalendarDays, CircleDashed, Eye, Loader2, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { Calendar, toDayString } from '@/components/ui/DatePicker'
import { deadlinePresets } from '@/lib/deadline-presets'
import { countLabel } from '@/lib/count-label'
import { BULK_REASON_LABEL } from '@/lib/bulk-messages'
import type { BulkItemRef, BulkResult } from '@/lib/project-bulk-plan'
import { AssigneePanel } from './BulkBar'
import type { Member } from './AssigneePicker'

/**
 * Previzualizarea publicării în bloc (#152): ce se publică, pe tipuri; ce se
 * publică în plus ca să se vadă (părinții în pregătire); ce rămâne în
 * pregătire, pe motive, cu reparare pe loc. Un singur clic publică, iar
 * publicarea e totul-sau-nimic: dacă ceva s-a schimbat între timp, serverul
 * răspunde cu o simulare nouă și dialogul se actualizează.
 *
 * E un Radix Dialog, ca confirmarea din `ToastProvider`: focusul intră în el
 * și se întoarce de unde a plecat, Escape și fundalul îl închid.
 */

export type PublishPreview = { results: BulkResult[] }

type Fix = 'deadline' | 'assign' | null

const ref = (row: BulkResult): BulkItemRef => ({ kind: row.kind, id: row.id })

function kindCounts(rows: BulkResult[], outgoing: ReadonlySet<string>) {
  const phases = rows.filter(row => row.kind === 'phase').length
  const activities = rows.filter(row => row.kind === 'activity').length
  const sent = rows.filter(row => row.kind === 'request' && outgoing.has(row.id)).length
  const requests = rows.filter(row => row.kind === 'request' && !outgoing.has(row.id)).length
  return [
    phases && countLabel(phases, 'fază', 'faze'),
    activities && countLabel(activities, 'activitate', 'activități'),
    requests && countLabel(requests, 'cerere', 'cereri'),
    sent && countLabel(sent, 'document trimis', 'documente trimise'),
  ].filter(Boolean).join(', ')
}

function NameList({ rows, limit = 6 }: { rows: BulkResult[]; limit?: number }) {
  const shown = rows.slice(0, limit)
  return (
    <ul className="mt-1 space-y-0.5 pl-5 text-xs leading-5 text-ink-soft">
      {shown.map(row => (
        <li key={`${row.kind}:${row.id}`} className="list-disc">
          {row.name}
          {row.activity_name ? <span className="text-ink-faint"> · {row.activity_name}</span> : row.phase_name ? <span className="text-ink-faint"> · {row.phase_name}</span> : null}
        </li>
      ))}
      {rows.length > limit && <li className="list-none text-ink-faint">și încă {rows.length - limit}</li>}
    </ul>
  )
}

export default function PublishDialog({
  open,
  onClose,
  preview,
  loading,
  error,
  notice,
  busy,
  members,
  outgoingIds,
  showIncludeChildren,
  includeChildren,
  onIncludeChildrenChange,
  onPublish,
  onFixDeadline,
  onFixAssign,
}: {
  open: boolean
  onClose: () => void
  preview: PublishPreview | null
  loading: boolean
  error: string | null
  /** „Ceva s-a schimbat între timp”: după un 409 cu simularea nouă. */
  notice: string | null
  busy: boolean
  members: Member[]
  outgoingIds: ReadonlySet<string>
  /** Opțiunea are sens doar când printre elemente sunt activități. */
  showIncludeChildren: boolean
  includeChildren: boolean
  onIncludeChildrenChange: (value: boolean) => void
  onPublish: (expect: BulkItemRef[]) => void
  onFixDeadline: (items: BulkItemRef[], day: string) => Promise<void>
  onFixAssign: (items: BulkItemRef[], assignee: string) => Promise<void>
}) {
  const [fix, setFix] = useState<Fix>(null)
  const returnFocus = useRef<HTMLElement | null>(null)

  const results = preview?.results ?? []
  const toPublish = results.filter(row => row.outcome === 'changed')
  const explicit = toPublish.filter(row => !row.added_as_parent)
  const parents = toPublish.filter(row => row.added_as_parent)
  const blocked = results.filter(row => row.outcome === 'blocked' || row.outcome === 'skipped')
  const already = results.filter(row => row.outcome === 'unchanged')

  const needDeadline = blocked.filter(row => row.blockers?.includes('deadline'))
  const needAssignee = blocked.filter(row =>
    row.blockers?.includes('assignee') || row.reason === 'inactive_assignee' || row.reason === 'not_member')
  const listed = new Set([...needDeadline, ...needAssignee].map(row => `${row.kind}:${row.id}`))
  const otherReasons = new Map<string, BulkResult[]>()
  for (const row of blocked) {
    if (listed.has(`${row.kind}:${row.id}`)) continue
    const label = row.reason ? BULK_REASON_LABEL[row.reason] : 'nu se poate publica'
    otherReasons.set(label, [...(otherReasons.get(label) ?? []), row])
  }

  const group = (icon: ReactNode, title: string, rows: BulkResult[], action?: ReactNode, body?: ReactNode) => (
    <div className="rounded-[var(--radius-plate)] border border-rule px-3 py-2.5" data-publish-group={title}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="flex items-center gap-2 text-sm font-semibold text-ink">
          {icon}
          {title} <span className="tabular-nums text-ink-faint">({rows.length})</span>
        </p>
        {action}
      </div>
      <NameList rows={rows} />
      {body}
    </div>
  )

  return (
    <Dialog.Root open={open} onOpenChange={next => { if (!next) { setFix(null); onClose() } }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[1000000]" style={{ backgroundColor: 'rgb(22 24 28 / 0.45)' }} />
        <Dialog.Content
          onOpenAutoFocus={() => { returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null }}
          onCloseAutoFocus={event => {
            if (returnFocus.current?.isConnected) { event.preventDefault(); returnFocus.current.focus() }
          }}
          className="fixed left-1/2 top-1/2 z-[1000000] flex max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-lg -translate-x-1/2 -translate-y-1/2 flex-col rounded-[var(--radius-plate-lg)] border border-rule bg-plate focus:outline-none"
          style={{ boxShadow: 'var(--sg-lift)' }}
          data-testid="dialog-publicare"
        >
          <div className="border-b border-rule px-5 pb-3 pt-5">
            <Dialog.Title className="text-lg font-bold text-ink">Publici pentru client?</Dialog.Title>
            <Dialog.Description className="mt-1 text-sm leading-6 text-ink-soft">
              Publicarea nu se poate retrage. Clientul nu primește niciun email până nu apeși „Anunță clientul”.
            </Dialog.Description>
          </div>

          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-5 py-4">
            {notice && (
              <p role="status" className="rounded-[var(--radius-plate)] border border-[var(--sg-warn)] bg-[var(--sg-warn-soft)] px-3 py-2 text-sm text-[var(--sg-warn)]">{notice}</p>
            )}
            {error && (
              <p role="alert" className="rounded-[var(--radius-plate)] border border-[var(--sg-danger)] bg-[var(--sg-danger-soft)] px-3 py-2 text-sm text-[var(--sg-danger)]">{error}</p>
            )}
            {showIncludeChildren && (
              <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm text-ink-soft pointer-fine:min-h-8">
                <input
                  type="checkbox"
                  checked={includeChildren}
                  disabled={loading || busy}
                  onChange={event => onIncludeChildrenChange(event.target.checked)}
                  className="h-6 w-6 shrink-0 rounded-[1px] border-rule-strong text-[var(--sg-accent)]"
                />
                și cererile gata din activitățile selectate
              </label>
            )}

            {loading && !preview ? (
              <p role="status" className="flex items-center gap-2 py-6 text-sm text-ink-soft">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                Verific ce se poate publica…
              </p>
            ) : preview && (
              <div className={`space-y-3 ${loading ? 'opacity-60' : ''}`} aria-busy={loading}>
                <section aria-label="Ce se publică">
                  <p className="text-sm text-ink">
                    <span className="font-semibold">Se publică: {toPublish.length}</span>
                    {explicit.length > 0 && <span className="text-ink-soft"> — {kindCounts(explicit, outgoingIds)}</span>}
                  </p>
                  {parents.length > 0 && (
                    <p className="mt-1 text-sm text-ink-soft">
                      În plus, ca să fie vizibile: {kindCounts(parents, outgoingIds)} (erau în pregătire).
                    </p>
                  )}
                  {toPublish.length === 0 && (
                    <p className="mt-1 text-sm text-ink-soft">Nimic de publicat acum.</p>
                  )}
                </section>

                {blocked.length > 0 && (
                  <section aria-label="Ce rămâne în pregătire" className="space-y-2">
                    <p className="flex items-center gap-2 text-sm font-semibold text-ink">
                      <CircleDashed className="h-4 w-4" style={{ color: 'var(--sg-draft)' }} aria-hidden="true" />
                      Rămân în pregătire: {blocked.length}
                    </p>
                    {needDeadline.length > 0 && group(
                      <CalendarDays className="h-4 w-4 text-ink-faint" aria-hidden="true" />,
                      'Fără termen',
                      needDeadline,
                      <Button size="sm" variant="secondary" disabled={busy || loading} aria-expanded={fix === 'deadline'} onClick={() => setFix(f => (f === 'deadline' ? null : 'deadline'))}>
                        Pune termen la {needDeadline.length === 1 ? 'el' : `cele ${needDeadline.length}`}
                      </Button>,
                      fix === 'deadline' && (
                        <div className="mt-2 border-t border-rule pt-2">
                          <Calendar
                            selected={undefined}
                            minToday
                            presets={deadlinePresets()}
                            onSelect={date => { void onFixDeadline(needDeadline.map(ref), toDayString(date)).then(() => setFix(null)) }}
                          />
                        </div>
                      ),
                    )}
                    {needAssignee.length > 0 && group(
                      <UserRound className="h-4 w-4 text-ink-faint" aria-hidden="true" />,
                      'Fără responsabil activ',
                      needAssignee,
                      <Button size="sm" variant="secondary" disabled={busy || loading} aria-expanded={fix === 'assign'} onClick={() => setFix(f => (f === 'assign' ? null : 'assign'))}>
                        Atribuie {needAssignee.length === 1 ? 'unui consultant' : `cele ${needAssignee.length}`}
                      </Button>,
                      fix === 'assign' && (
                        <div className="mt-2 border-t border-rule pt-2">
                          <AssigneePanel
                            busy={busy}
                            members={members}
                            allowEmpty={false}
                            onPick={id => { if (id) void onFixAssign(needAssignee.map(ref), id).then(() => setFix(null)) }}
                          />
                        </div>
                      ),
                    )}
                    {[...otherReasons].map(([label, rows]) => (
                      <div key={label}>{group(null, label[0].toUpperCase() + label.slice(1), rows)}</div>
                    ))}
                  </section>
                )}

                {already.length > 0 && (
                  <p className="flex items-center gap-2 text-xs text-ink-faint">
                    <Eye className="h-3.5 w-3.5" aria-hidden="true" />
                    Deja publicate: {already.length}
                  </p>
                )}
              </div>
            )}
          </div>

          <div className="flex justify-end gap-3 border-t border-rule px-5 py-4">
            <Dialog.Close asChild>
              <Button variant="secondary">Renunță</Button>
            </Dialog.Close>
            <Button
              variant="primary"
              disabled={busy || loading || toPublish.length === 0}
              onClick={() => onPublish(toPublish.map(ref))}
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Eye className="h-4 w-4" aria-hidden="true" />}
              Publică {toPublish.length}
            </Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
