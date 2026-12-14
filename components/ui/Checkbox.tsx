'use client'

import { useEffect, useRef, type InputHTMLAttributes } from 'react'

/**
 * Căsuța aplicației: un `<input type="checkbox">` nativ, deci Space, Tab și
 * cititoarele de ecran merg fără nimic în plus. A treia stare („unele”) se pune
 * prin `indeterminate`, care nu există ca atribut HTML, doar ca proprietate.
 *
 * Ținta are 44 px pe touch și 24 px cu mausul (WCAG 2.5.8); pătratul desenat
 * rămâne 16 px, centrat în ea. Inputul e ținta însăși, fără aspect propriu
 * (`appearance-none`), nu un strat la opacitate 0: așa nu seamănă cu un
 * control ascuns până la hover, iar inelul de focus se desenează pe pătrat.
 * Numele accesibil e obligatoriu: într-un tabel, căsuța n-are text lângă ea.
 */
export function Checkbox({
  label,
  indeterminate = false,
  className = '',
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'aria-label'> & {
  label: string
  indeterminate?: boolean
}) {
  const ref = useRef<HTMLInputElement>(null)
  // Căsuța e mereu controlată (`checked`): desenul urmează props-urile.
  const marked = indeterminate || !!rest.checked
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate
  }, [indeterminate])

  return (
    <span className={`relative inline-flex h-11 w-11 shrink-0 items-center justify-center pointer-fine:h-6 pointer-fine:w-6 ${className}`}>
      <input
        {...rest}
        ref={ref}
        type="checkbox"
        aria-label={label}
        className="peer absolute inset-0 m-0 h-full w-full cursor-pointer appearance-none border-0 bg-transparent focus-visible:outline-none disabled:cursor-not-allowed"
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none flex h-4 w-4 items-center justify-center rounded-[2px] border-[1.5px] text-white transition-colors duration-[120ms] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-[var(--sg-accent)] peer-disabled:opacity-50 ${
          marked ? 'border-[var(--sg-accent)] bg-[var(--sg-accent)]' : 'border-rule-strong bg-plate'
        }`}
      >
        {indeterminate ? (
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <path d="M3 6h6" />
          </svg>
        ) : rest.checked ? (
          <svg className="h-3 w-3" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M2.5 6.2 5 8.6l4.5-5" />
          </svg>
        ) : null}
      </span>
    </span>
  )
}
