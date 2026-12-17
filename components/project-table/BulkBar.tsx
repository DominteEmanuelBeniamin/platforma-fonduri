'use client'

import { useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import * as Toolbar from '@radix-ui/react-toolbar'
import { CalendarDays, Eye, Loader2, Search, UserRound, X } from 'lucide-react'
import { Calendar, toDayString } from '@/components/ui/DatePicker'
import { Sheet, SheetBody, SheetContent, SheetHeader } from '@/components/ui/Sheet'
import { Button } from '@/components/ui/Button'
import { deadlinePresets } from '@/lib/deadline-presets'
import { countLabel } from '@/lib/count-label'
import { profileDisplayName } from '@/lib/profile-display'
import { filterItems } from '@/lib/search'
import { Initials, type Member } from './AssigneePicker'

/**
 * Bara acțiunilor în bloc (#152): apare la primul element selectat, lipită jos,
 * peste conținut — „Selectate: N” · Termen · Responsabil · Publică… · ✕.
 *
 * E un `role="toolbar"` (Radix Toolbar): un singur pas de Tab, iar în ea te
 * miști cu săgețile. Pe desktop, acțiunile se deschid într-un panou deasupra
 * barei; pe touch, într-o foaie (`ui/Sheet`). Numărul selectat se anunță
 * separat (`SelectionAnnouncer`), ca să nu repete butoanele.
 *
 * Stă `sticky`, nu `fixed`: tabelul e într-un `@container`, iar containerul
 * ar fi devenit blocul lui `fixed`. Așa, bara are și locul ei la capătul
 * tabelului, deci nu acoperă ultimul rând.
 */

type Panel = 'deadline' | 'assign' | null

export type BulkBarProps = {
  count: number
  busy: boolean
  members: Member[]
  /** Câte cereri fără termen au activitățile selectate („și cererilor fără termen”). */
  childRequestsWithoutDeadline: number
  onSetDeadline: (day: string, fillChildren: boolean) => Promise<boolean>
  onShiftDeadline: (days: number, weekend: 'friday' | 'keep') => Promise<boolean>
  onAssign: (assignee: string | null) => Promise<boolean>
  /** Faza 2: previzualizarea publicării. */
  onPublish?: () => void
  onClear: () => void
}

const COARSE = '(pointer: coarse)'
function subscribeCoarse(callback: () => void) {
  const query = window.matchMedia(COARSE)
  query.addEventListener('change', callback)
  return () => query.removeEventListener('change', callback)
}
function useCoarsePointer() {
  return useSyncExternalStore(subscribeCoarse, () => window.matchMedia(COARSE).matches, () => false)
}

const BAR_BUTTON =
  'inline-flex min-h-11 items-center justify-center gap-1.5 rounded-[var(--radius-plate)] px-3 text-[13px] font-semibold text-ink transition-colors duration-[120ms] hover:bg-paper-sunk data-[open=true]:bg-paper-sunk disabled:cursor-not-allowed disabled:opacity-55 pointer-fine:min-h-9 max-[480px]:flex-col max-[480px]:gap-0.5 max-[480px]:px-2 max-[480px]:text-[11px]'

const FIELD_CHECKBOX = 'h-6 w-6 shrink-0 rounded-[1px] border-rule-strong text-[var(--sg-accent)]'

export default function BulkBar({
  count,
  busy,
  members,
  childRequestsWithoutDeadline,
  onSetDeadline,
  onShiftDeadline,
  onAssign,
  onPublish,
  onClear,
}: BulkBarProps) {
  const coarse = useCoarsePointer()
  const [panel, setPanel] = useState<Panel>(null)
  const deadlineRef = useRef<HTMLButtonElement>(null)
  const assignRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)

  const close = useCallback((refocus = true) => {
    const trigger = panel === 'deadline' ? deadlineRef.current : panel === 'assign' ? assignRef.current : null
    setPanel(null)
    if (refocus) trigger?.focus()
  }, [panel])

  // Panoul de pe desktop: Escape și clicul în afară îl închid. Escape se prinde
  // în captură și nu mai ajunge la golirea selecției.
  useEffect(() => {
    if (!panel || coarse) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node
      if (panelRef.current?.contains(target) || barRef.current?.contains(target)) return
      close(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [panel, coarse, close])

  const run = async (action: () => Promise<boolean>) => {
    if (await action()) close()
  }

  const what = countLabel(count, 'element selectat', 'elemente selectate')
  const content = panel === 'deadline' ? (
    <DeadlinePanel
      busy={busy}
      childCount={childRequestsWithoutDeadline}
      onSetDeadline={(day, fill) => run(() => onSetDeadline(day, fill))}
      onShiftDeadline={(days, weekend) => run(() => onShiftDeadline(days, weekend))}
    />
  ) : panel === 'assign' ? (
    <AssigneePanel busy={busy} members={members} onPick={id => run(() => onAssign(id))} />
  ) : null
  const title = panel === 'deadline' ? `Termen pentru ${what}` : `Responsabil pentru ${what}`

  return (
    <div className="pointer-events-none sticky bottom-3 z-30 mt-4 flex justify-center pb-[env(safe-area-inset-bottom)]" data-testid="bara-selectie">
      <div className="pointer-events-auto relative max-w-full" ref={barRef}>
        {content && !coarse && (
          <div
            ref={panelRef}
            role="dialog"
            aria-label={title}
            className="absolute bottom-full left-1/2 mb-2 w-[min(22rem,calc(100vw-1rem))] -translate-x-1/2 rounded-[var(--radius-plate-lg)] border border-rule bg-plate p-3 shadow-[var(--sg-lift)]"
          >
            <p className="mb-2 text-[11px] font-medium text-ink-faint">{title}</p>
            {content}
          </div>
        )}

        <Toolbar.Root
          aria-label="Acțiuni pentru elementele selectate"
          className="flex items-center gap-1 rounded-[var(--radius-plate-lg)] border border-rule bg-plate p-1.5 shadow-[var(--sg-lift)]"
        >
          <span className="whitespace-nowrap px-2 text-[13px] font-semibold tabular-nums text-ink max-[480px]:px-1 max-[480px]:text-xs">
            Selectate: {count}
          </span>
          <Toolbar.Separator className="mx-1 h-6 w-px bg-rule" />
          <Toolbar.Button
            ref={deadlineRef}
            className={BAR_BUTTON}
            disabled={busy}
            aria-haspopup="dialog"
            aria-expanded={panel === 'deadline'}
            data-open={panel === 'deadline'}
            onClick={() => setPanel(open => (open === 'deadline' ? null : 'deadline'))}
          >
            <CalendarDays className="h-4 w-4" aria-hidden="true" />
            Termen
          </Toolbar.Button>
          <Toolbar.Button
            ref={assignRef}
            className={BAR_BUTTON}
            disabled={busy}
            aria-haspopup="dialog"
            aria-expanded={panel === 'assign'}
            data-open={panel === 'assign'}
            onClick={() => setPanel(open => (open === 'assign' ? null : 'assign'))}
          >
            <UserRound className="h-4 w-4" aria-hidden="true" />
            Responsabil
          </Toolbar.Button>
          {onPublish && (
            <Toolbar.Button className={BAR_BUTTON} disabled={busy} aria-haspopup="dialog" onClick={onPublish}>
              <Eye className="h-4 w-4" aria-hidden="true" />
              Publică…
            </Toolbar.Button>
          )}
          <Toolbar.Separator className="mx-1 h-6 w-px bg-rule" />
          {busy && (
            <span role="status" className="inline-flex items-center px-1 text-ink-faint">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              <span className="sr-only">Se aplică…</span>
            </span>
          )}
          <Toolbar.Button
            className={`${BAR_BUTTON} w-11 px-0 pointer-fine:w-9`}
            aria-label="Golește selecția"
            data-tooltip="Golește selecția (Esc)"
            onClick={() => { setPanel(null); onClear() }}
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </Toolbar.Button>
        </Toolbar.Root>
      </div>

      {/* Pe touch, aceeași acțiune într-o foaie: se închide cu X, cu fundalul,
          cu Esc sau trăgând-o în jos. */}
      {coarse && (
        <Sheet open={!!content} onOpenChange={open => { if (!open) close() }}>
          <SheetContent onCloseAutoFocus={event => event.preventDefault()}>
            <SheetHeader title={title} />
            <SheetBody>{content}</SheetBody>
          </SheetContent>
        </Sheet>
      )}
    </div>
  )
}

/**
 * „Selectate: 3” anunțat o dată la schimbare, nu la fiecare randare: regiunea
 * stă mereu în pagină (o regiune nou montată nu se anunță), iar textul se
 * schimbă doar după ce selecția s-a așezat (un interval bifează mai multe
 * deodată).
 */
export function SelectionAnnouncer({ count }: { count: number }) {
  const [text, setText] = useState('')
  const previous = useRef(count)
  useEffect(() => {
    if (previous.current === count) return
    previous.current = count
    const timer = window.setTimeout(() => setText(count > 0 ? `Selectate: ${count}` : 'Selecția a fost golită.'), 250)
    return () => window.clearTimeout(timer)
  }, [count])
  return <div aria-live="polite" role="status" className="sr-only" data-testid="anunt-selectie">{text}</div>
}

function DeadlinePanel({
  busy,
  childCount,
  onSetDeadline,
  onShiftDeadline,
}: {
  busy: boolean
  childCount: number
  onSetDeadline: (day: string, fillChildren: boolean) => void
  onShiftDeadline: (days: number, weekend: 'friday' | 'keep') => void
}) {
  const id = useId()
  const [tab, setTab] = useState<'date' | 'shift'>('date')
  const [fill, setFill] = useState(childCount > 0)
  const [daysText, setDaysText] = useState('7')
  const [weekend, setWeekend] = useState(true)
  const days = Number(daysText)
  const daysValid = Number.isInteger(days) && days !== 0 && Math.abs(days) <= 365

  const tabButton = (value: 'date' | 'shift', label: string) => (
    <button
      type="button"
      role="tab"
      id={`${id}-${value}`}
      aria-selected={tab === value}
      aria-controls={`${id}-${value}-panel`}
      tabIndex={tab === value ? 0 : -1}
      onClick={() => setTab(value)}
      onKeyDown={event => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
        event.preventDefault()
        const next = tab === 'date' ? 'shift' : 'date'
        setTab(next)
        document.getElementById(`${id}-${next}`)?.focus()
      }}
      className="min-h-11 flex-1 rounded-[var(--radius-plate)] px-3 text-xs font-semibold text-ink-soft transition-colors duration-[120ms] aria-selected:bg-plate aria-selected:text-ink aria-selected:shadow-[inset_0_0_0_1px_var(--sg-rule-strong)] pointer-fine:min-h-8"
    >
      {label}
    </button>
  )

  return (
    <div className={busy ? 'pointer-events-none opacity-60' : ''}>
      <div role="tablist" aria-label="Cum schimbi termenul" className="mb-3 flex gap-1 rounded-[var(--radius-plate)] bg-paper-sunk p-1">
        {tabButton('date', 'Dată')}
        {tabButton('shift', 'Mută cu zile')}
      </div>

      {tab === 'date' ? (
        <div role="tabpanel" id={`${id}-date-panel`} aria-labelledby={`${id}-date`}>
          {childCount > 0 && (
            <label className="mb-3 flex min-h-11 cursor-pointer items-start gap-2 text-xs leading-5 text-ink-soft pointer-fine:min-h-8">
              <input type="checkbox" checked={fill} onChange={event => setFill(event.target.checked)} className={FIELD_CHECKBOX} />
              <span>
                și cererilor fără termen din activitățile selectate ({childCount})
                <span className="block text-ink-faint">Doar completează; nu schimbă termenele puse.</span>
              </span>
            </label>
          )}
          <Calendar selected={undefined} minToday presets={deadlinePresets()} onSelect={date => onSetDeadline(toDayString(date), fill && childCount > 0)} />
        </div>
      ) : (
        <form
          role="tabpanel"
          id={`${id}-shift-panel`}
          aria-labelledby={`${id}-shift`}
          onSubmit={event => { event.preventDefault(); if (daysValid) onShiftDeadline(days, weekend ? 'friday' : 'keep') }}
          className="space-y-3"
        >
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-xs font-medium text-ink-soft">
              Zile (minus = mai devreme)
              <input
                type="number"
                inputMode="numeric"
                min={-365}
                max={365}
                step={1}
                value={daysText}
                onChange={event => setDaysText(event.target.value)}
                className="h-11 w-24 rounded-[var(--radius-plate)] border border-rule bg-plate px-2 text-sm tabular-nums text-ink focus:border-[var(--sg-accent)] pointer-fine:h-9"
              />
            </label>
            <div role="group" aria-label="Alegeri rapide" className="flex flex-wrap gap-1">
              {[-7, -1, 1, 7].map(step => (
                <button
                  key={step}
                  type="button"
                  onClick={() => setDaysText(String(step))}
                  className="inline-flex min-h-11 min-w-11 items-center justify-center rounded-[var(--radius-plate)] border border-rule px-2 text-xs font-medium tabular-nums text-ink-soft hover:bg-paper-sunk pointer-fine:min-h-9 pointer-fine:min-w-9"
                >
                  {step > 0 ? `+${step}` : step}
                </button>
              ))}
            </div>
          </div>
          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-ink-soft pointer-fine:min-h-8">
            <input type="checkbox" checked={weekend} onChange={event => setWeekend(event.target.checked)} className={FIELD_CHECKBOX} />
            Dacă pică în weekend, trece pe vinerea dinainte
          </label>
          <p className="text-xs leading-5 text-ink-faint">Se mută doar elementele cu termen. Cele fără termen și cele care ar ajunge în trecut rămân cum sunt; îți spun câte.</p>
          <Button type="submit" variant="primary" size="sm" disabled={!daysValid || busy} className="w-full">
            {daysValid ? `Mută cu ${days > 0 ? '+' : ''}${countLabel(days, 'zi', 'zile')}` : 'Alege câte zile'}
          </Button>
        </form>
      )}
    </div>
  )
}

export function AssigneePanel({
  busy,
  members,
  onPick,
  allowEmpty = true,
}: {
  busy: boolean
  members: Member[]
  onPick: (id: string | null) => void
  /** În repararea publicării, „Fără responsabil” n-ar repara nimic. */
  allowEmpty?: boolean
}) {
  const [query, setQuery] = useState('')
  const listRef = useRef<HTMLDivElement>(null)
  // Aceeași listă ca la un singur element: consultanți activi, membri ai proiectului.
  const active = members.filter(m => m.is_active !== false && (!m.role || m.role === 'consultant') && !m.creation_pending)
  const shown = filterItems(active, query, m => [
    { key: 'name', label: 'Nume', value: profileDisplayName(m) },
    { key: 'email', label: 'Email', value: m.email },
  ])

  const move = (event: React.KeyboardEvent) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (at + 1) % items.length
      : at <= 0 ? items.length - 1 : at - 1
    items[next].focus()
  }

  const option = (id: string | null, person: Member | null, text: ReactNode) => (
    <button
      key={id ?? '__none__'}
      type="button"
      role="option"
      aria-selected={false}
      disabled={busy}
      onClick={() => onPick(id)}
      className="flex min-h-11 w-full items-center gap-2.5 rounded-[var(--radius-plate)] px-2 text-left text-[13px] text-ink transition-colors duration-[120ms] hover:bg-paper focus-visible:bg-paper focus-visible:outline-offset-[-2px] disabled:opacity-55 pointer-fine:min-h-9"
    >
      <Initials name={person?.full_name} email={person?.email} muted={!id} />
      <span className={`min-w-0 flex-1 truncate ${id ? '' : 'text-ink-soft'}`}>{text}</span>
    </button>
  )

  return (
    <div onKeyDown={move}>
      <div className="relative mb-2">
        <Search className="pointer-events-none absolute left-2 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-ink-faint" aria-hidden="true" />
        <input
          autoFocus
          value={query}
          onChange={event => setQuery(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && shown[0]) { event.preventDefault(); onPick(shown[0].id) }
          }}
          placeholder="Caută după nume sau email"
          aria-label="Caută un consultant din echipa proiectului"
          className="h-11 w-full rounded-[var(--radius-plate)] border border-rule bg-plate pl-7 pr-2 text-xs text-ink placeholder:text-ink-faint focus:border-[var(--sg-accent)] pointer-fine:h-8"
        />
      </div>
      <div ref={listRef} role="listbox" aria-label="Consultanții proiectului" className="max-h-64 overflow-y-auto">
        {shown.length === 0 && (
          <p className="px-2 py-2 text-xs leading-5 text-ink-faint">
            {query ? 'Nimeni din echipa proiectului nu se potrivește.' : 'Echipa proiectului n-are consultanți activi.'}
          </p>
        )}
        {shown.map(m => option(m.id, m, profileDisplayName(m)))}
        {allowEmpty && (
          <div className="mt-1 border-t border-rule pt-1">
            {option(null, null, 'Fără responsabil')}
            <p className="px-2 pb-1 text-[11px] leading-4 text-ink-faint">Ce e vizibil clientului rămâne cu responsabilul lui; îți spun câte.</p>
          </div>
        )}
      </div>
    </div>
  )
}
