'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  groupState,
  pruneSelection,
  selectionRefs,
  setKeys,
  toggleGroup,
  toggleKey,
  toggleRange,
  type GroupState,
  type SelectionRef,
} from '@/lib/table-selection'

export type TableSelection = {
  selected: ReadonlySet<string>
  refs: SelectionRef[]
  count: number
  isSelected: (key: string) => boolean
  /** Clic pe căsuța unui rând; cu Shift, intervalul din aceeași listă. */
  toggle: (key: string, options?: { shiftKey?: boolean; list?: string }) => void
  setMany: (keys: readonly string[], on: boolean) => void
  toggleGroup: (keys: readonly string[]) => void
  groupState: (keys: readonly string[]) => GroupState
  clear: () => void
}

const EMPTY: ReadonlySet<string> = new Set()

/** Ordinea căsuțelor unei liste, cum stau pe ecran: intervalul se ia de aici. */
function listOrder(list: string): string[] {
  return [...document.querySelectorAll<HTMLElement>('[data-select-list][data-select-key]')]
    .filter(el => el.dataset.selectList === list)
    .map(el => el.dataset.selectKey!)
}

/** Focusul e într-un câmp, într-un popover sau într-un dialog: Esc e al lor. */
function escapeBelongsElsewhere(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('input:not([type="checkbox"]), textarea, select, [contenteditable="true"]')) return true
  return !!target.closest('[role="dialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')
}

/**
 * Selecția din tabelul proiectului (#152). Ține cheile `kind:id`, ancora
 * pentru Shift+clic și golirea cu Esc.
 *
 * Selecția aparține unui „domeniu” (proiectul și vederea, `scope`): la alt
 * domeniu pornește goală, fără efect care s-o golească. Rândurile șterse la o
 * reîncărcare ies din ea; restul rămân, pe id.
 */
export function useTableSelection({
  enabled,
  scope,
  existing,
}: {
  /** Fără drept de modificare (client, proiect încheiat): nicio selecție. */
  enabled: boolean
  scope: string
  /** Cheile tuturor rândurilor încă existente, inclusiv cele ascunse de filtre. */
  existing: ReadonlySet<string> | null
}): TableSelection {
  const domain = enabled ? scope : ''
  const [state, setState] = useState<{ domain: string; keys: ReadonlySet<string> }>({ domain, keys: EMPTY })
  const anchor = useRef<{ domain: string; key: string; list?: string } | null>(null)

  const stored = state.domain === domain && enabled ? state.keys : EMPTY
  const selected = useMemo(() => (existing ? pruneSelection(stored, existing) : stored), [stored, existing])

  const update = useCallback((change: (keys: ReadonlySet<string>) => ReadonlySet<string>) => {
    setState(current => {
      const base = current.domain === domain ? current.keys : EMPTY
      const keys = existing ? pruneSelection(base, existing) : base
      const next = change(keys)
      return next === current.keys && current.domain === domain ? current : { domain, keys: next }
    })
  }, [domain, existing])

  const clear = useCallback(() => {
    anchor.current = null
    update(keys => (keys.size === 0 ? keys : EMPTY))
  }, [update])

  // Esc golește selecția, dacă focusul nu e într-un câmp sau într-un popover.
  const hasSelection = selected.size > 0
  useEffect(() => {
    if (!hasSelection) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (escapeBelongsElsewhere(event.target) || escapeBelongsElsewhere(document.activeElement)) return
      clear()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [hasSelection, clear])

  const toggle = useCallback((key: string, options: { shiftKey?: boolean; list?: string } = {}) => {
    const from = anchor.current?.domain === domain ? anchor.current : null
    update(keys => {
      if (options.shiftKey && from && options.list && from.list === options.list) {
        return toggleRange(keys, listOrder(options.list), from.key, key)
      }
      return toggleKey(keys, key)
    })
    anchor.current = { domain, key, list: options.list }
  }, [domain, update])

  const setMany = useCallback((keys: readonly string[], on: boolean) => {
    update(current => setKeys(current, keys, on))
  }, [update])

  const toggleGroupKeys = useCallback((keys: readonly string[]) => {
    update(current => toggleGroup(current, keys))
  }, [update])

  return useMemo(() => ({
    selected,
    refs: selectionRefs(selected),
    count: selected.size,
    isSelected: (key: string) => selected.has(key),
    toggle,
    setMany,
    toggleGroup: toggleGroupKeys,
    groupState: (keys: readonly string[]) => groupState(selected, keys),
    clear,
  }), [selected, toggle, setMany, toggleGroupKeys, clear])
}
