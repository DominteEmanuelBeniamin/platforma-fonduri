'use client'

import { useState } from 'react'
import { CalendarClock, CircleDashed, Eye, EyeOff, UserRound } from 'lucide-react'
import { BLOCKER_ASSIGNEE, BLOCKER_DEADLINE, PUBLISH_BLOCKERS } from '@/lib/publish-rules'
import InlineDateEditor from '@/components/InlineDateEditor'

const PUBLISH_BLOCKERS_SHORT: Record<string, string> = Object.fromEntries(
  Object.entries(PUBLISH_BLOCKERS as Record<string, { short: string }>).map(([key, value]) => [key, value.short]),
)

interface PublishStatusControlProps {
  status: 'draft' | 'published'
  canPublish: boolean
  /** Publicarea este un detaliu de echipă; clientul vede doar conținutul. */
  showPublishedStatus?: boolean
  onPublish: () => void
  /**
   * Ce lipsește ca elementul să poată fi publicat — codurile din
   * `lib/publish-rules`, aceleași pe care le verifică serverul. Cât timp lista
   * nu e goală, comutatorul apare dezactivat, iar lipsurile se văd fără click.
   */
  blockers?: string[]
  /** Dacă e dat, termenul se completează pe loc, fără a pleca din pagină. */
  onSetDeadline?: (value: string) => Promise<void> | void
  size?: 'sm' | 'md'
  /**
   * Într-o celulă de tabel: ce lipsește se spune pe un singur rând, fără
   * butoane. Termenul și responsabilul au acolo coloanele lor, care se
   * completează pe loc.
   */
  compact?: boolean
  /** Tooltip-ul ochiului din forma compactă. */
  visibleTooltip?: string
  /**
   * Publicat nu înseamnă văzut: clientul vede elementul doar dacă și părinții
   * lui sunt publicați (`lib/client-visibility`). `false` pe un element
   * publicat desenează ochiul tăiat, „Publicat, dar ascuns” (#152). Lipsă =
   * se presupune vizibil, ca până acum.
   */
  clientVisible?: boolean
  /** De ce nu-l vede clientul: „faza „X” e în pregătire”. */
  hiddenBecause?: string | null
}

/**
 * „În pregătire” ca semnal `draft` întreg: fond, cerculeț întrerupt și cuvânt
 * (DESIGN.md: culoarea nu e niciodată singură). E singura stare care iese în
 * evidență în coloană; ce e public rămâne liniștit.
 */
function DraftSignal({ textClass }: { textClass: string }) {
  return (
    <span
      className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-[var(--radius-plate)] px-1.5 font-semibold leading-none ${textClass}`}
      style={{ background: 'var(--sg-draft-soft)', color: 'var(--sg-draft)' }}
    >
      <CircleDashed className="h-3 w-3 shrink-0" strokeWidth={2.25} aria-hidden="true" />
      În pregătire
    </span>
  )
}

/**
 * Comutatorul de stare „În pregătire" / „Public" (#53), cu regulile de
 * publicare din #70: un element incomplet nu poate deveni public.
 *
 * Responsabilul se atribuie din controlul care există deja pe fiecare ecran
 * (selectul din antetul activității, rândul „Responsabil" din fișa cererii);
 * aici doar se vede că lipsește.
 */
export default function PublishStatusControl({
  status,
  canPublish,
  showPublishedStatus = true,
  onPublish,
  blockers = [],
  onSetDeadline,
  size = 'md',
  compact = false,
  visibleTooltip = 'Vizibil clientului: clientul vede acest element',
  clientVisible,
  hiddenBecause,
}: PublishStatusControlProps) {
  const [editingDeadline, setEditingDeadline] = useState(false)
  const [saving, setSaving] = useState(false)

  const isDraft = status === 'draft'
  const textClass = size === 'sm' ? 'text-xs' : 'text-[13px]'

  // Cine nu poate publica și pentru care nu vrem statusuri de publicare nu are
  // ce vedea, nici „Public", nici „În pregătire". Legat doar de `published`,
  // condiția se sprijinea tăcut pe filtrarea draft-urilor de pe server.
  if (!canPublish && !showPublishedStatus) return null

  // Publicat sub un părinte în pregătire: ochiul ar fi mințit (#152). Gri
  // `draft`, ca restul a ceea ce clientul încă nu vede, cu motivul în tooltip
  // și cuvântul pentru cititoare.
  const hidden = !isDraft && clientVisible === false
  const hiddenTooltip = `Publicat, dar clientul nu-l vede${hiddenBecause ? `: ${hiddenBecause}` : ''}`

  // În tabel, „Vizibil clientului” e starea obișnuită a aproape fiecărui rând:
  // rămâne doar ochiul, cu cuvântul în tooltip și pentru cititoare. Ce iese
  // în evidență e excepția — ce încă nu vede clientul.
  if (compact && hidden) {
    return (
      <span data-tooltip={hiddenTooltip} data-client-visibility="hidden" className="inline-flex min-h-6 min-w-6 items-center justify-center p-1.5" style={{ color: 'var(--sg-draft)' }}>
        <EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="sr-only">Publicat, dar ascuns clientului{hiddenBecause ? `: ${hiddenBecause}` : ''}</span>
      </span>
    )
  }

  if (compact && !isDraft) {
    return (
      // Ținta e cât un buton mic, nu cât iconița de 14 px: tooltip-ul nu apărea
      // decât dacă nimereai exact ochiul (S-03).
      <span data-tooltip={visibleTooltip} data-client-visibility="visible" className="inline-flex min-h-6 min-w-6 items-center justify-center p-1.5 text-ink-faint">
        <Eye className="h-3.5 w-3.5" aria-hidden="true" />
        <span className="sr-only">Vizibil clientului</span>
      </span>
    )
  }

  if (!canPublish || !isDraft) {
    if (isDraft) return <span data-client-visibility="draft" className="inline-flex"><DraftSignal textClass={textClass} /></span>
    return (
      <span
        data-client-visibility={hidden ? 'hidden' : 'visible'}
        title={hidden ? hiddenTooltip : undefined}
        className={`inline-flex flex-shrink-0 items-center gap-1 ${hidden ? '' : 'text-ink-faint'} ${textClass}`}
        style={hidden ? { color: 'var(--sg-draft)' } : undefined}
      >
        {hidden
          ? <EyeOff className="h-3 w-3 shrink-0" aria-hidden="true" />
          : <Eye className="h-3 w-3 shrink-0" aria-hidden="true" />}
        {hidden ? 'Publicat, dar ascuns clientului' : 'Vizibil clientului'}
      </span>
    )
  }

  // Sub acest punct elementul e sigur „În pregătire" și poate fi publicat:
  // restul componentei arată doar comutatorul de dinaintea publicării.
  const toggleVisual = (
    <span className="relative inline-flex h-4 w-7 flex-shrink-0 items-center rounded-full bg-rule-strong transition-colors">
      <span className="inline-block h-3 w-3 translate-x-0.5 transform rounded-full bg-white shadow transition-transform" />
    </span>
  )

  if (blockers.length === 0) {
    return (
      <button
        type="button"
        role="switch"
        aria-checked={false}
        onClick={e => { e.stopPropagation(); onPublish() }}
        title="Apasă ca să publici — devine vizibil clientului"
        data-client-visibility="draft"
        className={`inline-flex min-h-7 pointer-coarse:min-h-11 items-center gap-1.5 flex-shrink-0 rounded-[var(--radius-plate)] bg-transparent px-1 transition-colors duration-[120ms] hover:bg-[var(--sg-accent-soft)] ${textClass}`}
      >
        {toggleVisual}
        <DraftSignal textClass={textClass} />
      </button>
    )
  }

  if (compact) {
    const missing = blockers.map(blocker => PUBLISH_BLOCKERS_SHORT[blocker] ?? blocker)
    return (
      <span
        role="switch"
        aria-checked={false}
        aria-disabled
        onClick={e => e.stopPropagation()}
        title={`Nu poate fi publicat: lipsește ${missing.join(' și ')}`}
        data-client-visibility="draft"
        className="inline-flex cursor-not-allowed flex-col items-center gap-0.5 text-center text-[11px] leading-tight text-ink-faint"
      >
        <DraftSignal textClass="text-[11px]" />
        <span>Lipsă: {missing.join(', ')}</span>
      </span>
    )
  }

  // Părintele arată motivul eșecului și aruncă mai departe; ținem editorul
  // deschis, ca omul să nu tasteze data a doua oară.
  const saveDeadline = async (value: string) => {
    if (!onSetDeadline) return
    setSaving(true)
    try {
      await onSetDeadline(value)
      setEditingDeadline(false)
    } catch {
      // motivul e deja pe ecran, sub formă de toast
    } finally {
      setSaving(false)
    }
  }

  const labels: Record<string, { short: string; long: string }> = PUBLISH_BLOCKERS
  const missingLabel = (blocker: string) => labels[blocker]?.short ?? blocker
  const chipClass = 'inline-flex min-h-6 items-center gap-1 rounded-[var(--radius-plate)] border border-dashed border-rule-strong px-1.5 py-0.5 text-ink-soft transition-colors'

  return (
    // Oprim propagarea și pentru taste: controlul stă în interiorul unor rânduri
    // care se deschid la click.
    <span
      onClick={e => e.stopPropagation()}
      onKeyDown={e => e.stopPropagation()}
      className={`inline-flex flex-col items-start gap-1 flex-shrink-0 ${textClass}`}
    >
      <span
        role="switch"
        aria-checked={false}
        aria-disabled
        title={`Nu poate fi publicat: lipsește ${blockers.map(missingLabel).join(' și ')}`}
        data-client-visibility="draft"
        className="inline-flex min-h-6 items-center gap-2 cursor-not-allowed"
      >
        <span className="opacity-60">{toggleVisual}</span>
        <DraftSignal textClass={textClass} />
      </span>

      <span className="inline-flex flex-wrap items-center gap-1 text-[11px] leading-tight text-ink-faint">
        <span>Ca să publici:</span>

        {blockers.map(blocker => {
          if (blocker === BLOCKER_DEADLINE && editingDeadline && onSetDeadline) {
            return (
              <InlineDateEditor
                key={blocker}
                size="sm"
                minToday
                saving={saving}
                onSave={saveDeadline}
                onCancel={() => setEditingDeadline(false)}
              />
            )
          }

          const icon = blocker === BLOCKER_ASSIGNEE
            ? <UserRound className="w-3 h-3" />
            : <CalendarClock className="w-3 h-3" />

          if (blocker === BLOCKER_DEADLINE && onSetDeadline) {
            return (
              <button
                key={blocker}
                type="button"
                onClick={() => setEditingDeadline(true)}
                title="Completează termenul limită"
                className={`${chipClass} hover:border-[var(--sg-accent)] hover:bg-[var(--sg-accent-soft)] hover:text-[var(--sg-accent)]`}
              >
                {icon}
                {missingLabel(blocker)}
              </button>
            )
          }

          return (
            <span key={blocker} className={chipClass}>
              {icon}
              {missingLabel(blocker)}
            </span>
          )
        })}
      </span>
    </span>
  )
}
