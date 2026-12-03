'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'

/**
 * Garda la plecarea dintr-o pagină cu lucru nesalvat (#150, D13).
 *
 * App Router nu are o blocare globală a navigării, doar `onNavigate` pe
 * fiecare `<Link>`. De aceea, cât o pagină declară o gardă, un ascultător de
 * `click` în faza de capture pe `document` prinde linkurile interne înainte să
 * ajungă la React (rădăcina lui ascultă mai jos în arbore), deci `next/link`
 * nu mai navighează. Garda decide, apoi navigarea se reia cu `router.push`.
 *
 * Butonul Înapoi al browserului nu se poate opri așa; acolo protejează copia
 * locală a paginii (vezi lib/template-local-draft.ts).
 */
export type LeaveGuard = {
  /** Chemată la fiecare clic pe un link intern: trebuie să fie ieftină. */
  shouldGuard: () => boolean
  /** `true` dacă se poate pleca (s-a salvat sau omul a confirmat). */
  beforeLeave: () => Promise<boolean>
}

type LeaveGuardContext = {
  setGuard: (guard: LeaveGuard | null) => void
  /** Pentru plecările care nu sunt linkuri (de exemplu „Ieși din cont”). */
  confirmLeave: () => Promise<boolean>
}

const Ctx = createContext<LeaveGuardContext | null>(null)

export function LeaveGuardProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const guardRef = useRef<LeaveGuard | null>(null)
  const [armed, setArmed] = useState(false)
  // Un dublu clic pe același link nu deschide două confirmări.
  const busyRef = useRef(false)

  const setGuard = useCallback((guard: LeaveGuard | null) => {
    guardRef.current = guard
    setArmed(guard !== null)
  }, [])

  const confirmLeave = useCallback(async () => {
    const guard = guardRef.current
    if (!guard || !guard.shouldGuard()) return true
    if (busyRef.current) return false
    busyRef.current = true
    try {
      return await guard.beforeLeave()
    } finally {
      busyRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!armed) return
    const onClick = (event: MouseEvent) => {
      // Tab nou, fereastră nouă, descărcare: pagina rămâne deschisă.
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
      const target = event.target
      const anchor = target instanceof Element ? target.closest('a[href]') : null
      if (!(anchor instanceof HTMLAnchorElement)) return
      if ((anchor.target && anchor.target !== '_self') || anchor.hasAttribute('download')) return
      const url = new URL(anchor.href, window.location.href)
      if (url.origin !== window.location.origin) return
      // O ancoră în aceeași pagină („Sari la conținut”) nu pleacă nicăieri.
      if (url.pathname === window.location.pathname && url.search === window.location.search && url.hash) return
      const guard = guardRef.current
      if (!guard || !guard.shouldGuard()) return

      event.preventDefault()
      event.stopPropagation()
      void confirmLeave().then(ok => {
        if (ok) router.push(`${url.pathname}${url.search}${url.hash}`)
      })
    }
    document.addEventListener('click', onClick, true)
    return () => document.removeEventListener('click', onClick, true)
  }, [armed, confirmLeave, router])

  const value = useMemo(() => ({ setGuard, confirmLeave }), [setGuard, confirmLeave])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useLeaveGuard() {
  const value = useContext(Ctx)
  if (!value) throw new Error('useLeaveGuard must be used within LeaveGuardProvider')
  return value
}
