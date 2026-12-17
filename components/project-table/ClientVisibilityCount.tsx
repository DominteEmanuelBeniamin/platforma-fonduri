import { CircleDashed } from 'lucide-react'
import { visibilityCountLabel, type VisibilityCount } from '@/lib/client-visibility-summary'

/**
 * „Vizibil clientului: 7 din 12” în antetul unui grup (#152). Spus în cuvinte,
 * nu doar prin culoare (DESIGN.md). Cât mai e ceva ascuns, „7 din 12” poartă
 * semnalul `draft`, cu cerculețul întrerupt; când clientul vede tot, rămâne
 * text mic, liniștit, fără verde: verdele înseamnă „finalizat”.
 */
export function ClientVisibilityCount({ count, className = '' }: { count: VisibilityCount; className?: string }) {
  if (count.total === 0) return null
  const complete = count.visible === count.total
  const label = visibilityCountLabel(count)
  return (
    <span
      data-visibility-count={label}
      data-tooltip={complete
        ? 'Clientul vede toate elementele de aici'
        : `Clientul vede ${label}. Restul e în pregătire sau stă sub ceva în pregătire.`}
      className={`inline-flex items-center gap-1 whitespace-nowrap text-xs text-ink-faint ${className}`}
    >
      Vizibil clientului:
      {complete ? (
        <span className="tabular-nums">{label}</span>
      ) : (
        <span
          className="inline-flex h-5 items-center gap-1 rounded-[var(--radius-plate)] px-1.5 font-semibold tabular-nums"
          style={{ background: 'var(--sg-draft-soft)', color: 'var(--sg-draft)' }}
        >
          <CircleDashed className="h-3 w-3 shrink-0" strokeWidth={2.25} aria-hidden="true" />
          {label}
        </span>
      )}
    </span>
  )
}
