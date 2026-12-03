'use client'

import { useEffect, useState } from 'react'
import type { AutosaveState } from '@/lib/template-autosave'

const timeFormat = new Intl.DateTimeFormat('ro-RO', { hour: '2-digit', minute: '2-digit' })

/** Textul stării, exact cum îl cere issue-ul #150 (D10). */
export function autosaveStatusText(state: AutosaveState, now: number): string {
  switch (state.status) {
    case 'pending': return 'Modificări nesalvate…'
    case 'saving': return 'Se salvează…'
    case 'saved': return state.lastSavedAt ? `Salvat la ${timeFormat.format(new Date(state.lastSavedAt))}` : ''
    case 'offline': return 'Fără conexiune. Salvez când revine conexiunea.'
    case 'error': {
      const seconds = state.retryAt ? Math.max(0, Math.ceil((state.retryAt - now) / 1000)) : 0
      return `Nu s-a putut salva. Reîncerc în ${seconds} s.`
    }
    case 'invalid': return state.reason?.startsWith('Ciorna se salvează') ? state.reason : `Nesalvat: ${state.reason ?? ''}`
    case 'conflict': return 'Șablonul a fost modificat de altcineva.'
    case 'blocked': return `Nu mai poți salva acest șablon: ${state.reason ?? ''}.`
    default: return ''
  }
}

/**
 * Starea salvării automate, ca text în bara de jos, fără toast la succes.
 * Regiunea e `aria-live="polite"`, iar textul se schimbă doar la tranziții
 * (tastarea ține „Modificări nesalvate…” neschimbat), deci un cititor de ecran
 * nu anunță fiecare literă. Numărătoarea inversă stă în afara regiunii.
 */
export function AutosaveStatus({ state, onRetry }: { state: AutosaveState; onRetry: () => void }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (state.status !== 'error') return
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [state.status])

  const tone = state.status === 'error' || state.status === 'blocked' || state.status === 'conflict'
    ? 'text-[var(--sg-danger)]'
    : state.status === 'invalid' || state.status === 'offline'
      ? 'text-[var(--sg-warn)]'
      : 'text-ink-soft'
  const announced = state.status === 'error' ? 'Nu s-a putut salva.' : autosaveStatusText(state, now)

  return (
    <span className={`flex min-h-5 flex-wrap items-center gap-x-2 text-xs ${tone}`}>
      <span className="sr-only" aria-live="polite" role="status">{announced}</span>
      <span aria-hidden="true">{autosaveStatusText(state, now)}</span>
      {state.status === 'error' && (
        <button
          type="button"
          onClick={onRetry}
          data-tooltip="Încearcă din nou salvarea, fără să mai aștepți"
          className="inline-flex min-h-11 items-center font-semibold underline underline-offset-2 hover:no-underline pointer-fine:min-h-0"
        >
          Reîncearcă acum
        </button>
      )}
    </span>
  )
}
