'use client'

import { DEADLINE_OFFSET_MAX, inputFromOffset, offsetFromInput, type DeadlineAnchor } from '@/lib/template-deadlines'

/**
 * Termenul relativ al unui element din șablon (#152): „la [N] zile după
 * început” sau „cu [N] zile înainte de data-limită”, după ancora șablonului.
 * Câmpul ține numărul fără semn; semnul vine din ancoră. Gol = fără termen.
 */
export function RelativeDeadlineInput({
  id,
  offset,
  anchor,
  onChange,
  subject,
  size = 'sm',
}: {
  id?: string
  offset: number | null | undefined
  anchor: DeadlineAnchor
  onChange: (offset: number | null) => void
  /** Pentru cititorul de ecran: „activitatea Colectare”, „această cerere”. */
  subject: string
  size?: 'sm' | 'md'
}) {
  const value = inputFromOffset(offset)
  const before = anchor === 'start' ? 'la' : 'cu'
  const after = anchor === 'start' ? 'după început' : 'înainte de data-limită'
  const unit = value === 1 ? 'zi' : 'zile'
  return (
    <span className={`inline-flex flex-wrap items-center gap-x-1.5 gap-y-1 ${size === 'sm' ? 'text-xs' : 'text-sm'} text-ink-soft`}>
      <span aria-hidden="true">{before}</span>
      <input
        id={id}
        type="number"
        inputMode="numeric"
        min={0}
        max={DEADLINE_OFFSET_MAX}
        step={1}
        value={value ?? ''}
        placeholder="—"
        onChange={event => {
          const raw = event.target.value.trim()
          if (raw === '') { onChange(null); return }
          const n = Math.trunc(Number(raw))
          if (!Number.isFinite(n)) return
          onChange(offsetFromInput(Math.min(Math.max(n, 0), DEADLINE_OFFSET_MAX), anchor))
        }}
        aria-label={`Termenul pentru ${subject}: zile ${anchor === 'start' ? 'după începutul proiectului' : 'înainte de data-limită'}; gol înseamnă fără termen`}
        className={`w-16 rounded-[var(--radius-plate)] border border-rule bg-plate px-2 text-right tabular-nums text-ink transition-colors duration-[120ms] placeholder:text-ink-faint hover:border-rule-strong focus:border-[var(--sg-accent)] ${
          size === 'sm' ? 'h-11 pointer-fine:h-8 text-xs' : 'h-11 sm:h-10 text-sm'
        }`}
      />
      <span aria-hidden="true">{unit} {after}</span>
    </span>
  )
}
