'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  TemplateAutosave,
  type AutosaveInput,
  type AutosaveState,
  type SendResult,
} from '@/lib/template-autosave'

const IDLE: AutosaveState = { status: 'idle', lastSavedAt: null, retryAt: null, reason: null }

type Callbacks<P> = {
  send: (body: string, options: { baseVersion: number | null; keepalive: boolean }) => Promise<SendResult>
  onSaved: (payload: P, version: number) => void
  onNameTaken: (message: string) => void
  onConflict: (result: Extract<SendResult, { kind: 'http' }>) => void
  /** Starea editorului de acum, pentru salvările care nu așteaptă debounce-ul (plecare, „Gata”). */
  currentInput: () => AutosaveInput<P> | null
}

export type TemplateAutosaveControls<P> = {
  state: AutosaveState
  /** Pornește salvarea automată pe o ciornă (sau o oprește, cu `null`). */
  start: (initial: { body: string | null; structureKey: string | null; version: number | null } | null) => void
  active: () => boolean
  update: (input: AutosaveInput<P>) => void
  blur: () => void
  /** Trimite acum starea curentă și spune dacă totul e salvat. */
  flush: (options?: { keepalive?: boolean }) => Promise<boolean>
  retryNow: () => void
  resume: (saved: { body: string | null; structureKey: string | null; version: number | null }) => void
  isSettled: () => boolean
}

/**
 * Leagă mașina de stări (lib/template-autosave.ts) de pagină: temporizatoare,
 * revenirea rețelei, ascunderea și închiderea paginii. Funcțiile întoarse sunt
 * stabile, ca `editorActions` și rândurile `memo` să rămână neatinse (S-26).
 */
export function useTemplateAutosave<P>(callbacks: Callbacks<P>): TemplateAutosaveControls<P> {
  const callbacksRef = useRef(callbacks)
  useEffect(() => { callbacksRef.current = callbacks })
  const machineRef = useRef<TemplateAutosave<P> | null>(null)
  const [state, setState] = useState<AutosaveState>(IDLE)

  const start = useCallback<TemplateAutosaveControls<P>['start']>(initial => {
    machineRef.current?.stop()
    machineRef.current = null
    setState(IDLE)
    if (!initial) return
    machineRef.current = new TemplateAutosave<P>({
      now: () => Date.now(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: handle => window.clearTimeout(handle as number),
      isOnline: () => typeof navigator === 'undefined' || navigator.onLine !== false,
      send: (body, options) => callbacksRef.current.send(body, options),
      onState: next => setState(next),
      onSaved: (payload, version) => callbacksRef.current.onSaved(payload, version),
      onNameTaken: message => callbacksRef.current.onNameTaken(message),
      onConflict: result => callbacksRef.current.onConflict(result),
    }, initial)
  }, [])

  const flush = useCallback(async ({ keepalive = false } = {}) => {
    const machine = machineRef.current
    if (!machine) return true
    const input = callbacksRef.current.currentInput()
    if (input) machine.update(input)
    return machine.flush({ keepalive })
  }, [])

  // Rețeaua revine: tot ce s-a adunat pleacă imediat, într-o cerere.
  // Pagina ascunsă sau închisă: o ultimă încercare, cu `keepalive` dacă încape.
  useEffect(() => {
    const onOnline = () => machineRef.current?.retryNow()
    const onHide = () => { if (machineRef.current) void flush({ keepalive: true }) }
    const onVisibility = () => { if (document.visibilityState === 'hidden') onHide() }
    window.addEventListener('online', onOnline)
    window.addEventListener('pagehide', onHide)
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      window.removeEventListener('online', onOnline)
      window.removeEventListener('pagehide', onHide)
      document.removeEventListener('visibilitychange', onVisibility)
    }
  }, [flush])

  useEffect(() => () => machineRef.current?.stop(), [])

  const controls = useMemo(() => ({
    start,
    flush,
    active: () => machineRef.current !== null,
    update: (input: AutosaveInput<P>) => machineRef.current?.update(input),
    blur: () => machineRef.current?.blur(),
    retryNow: () => machineRef.current?.retryNow(),
    resume: (saved: { body: string | null; structureKey: string | null; version: number | null }) => machineRef.current?.resume(saved),
    isSettled: () => machineRef.current?.isSettled() ?? true,
  }), [start, flush])

  return useMemo(() => ({ ...controls, state }), [controls, state])
}
