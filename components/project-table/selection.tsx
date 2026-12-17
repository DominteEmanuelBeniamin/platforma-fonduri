'use client'

import { createContext, useContext } from 'react'
import { Checkbox } from '@/components/ui/Checkbox'
import type { TableSelection } from '@/hooks/useTableSelection'

/**
 * Selecția tabelului (#152), dată rândurilor prin context: cererile stau adânc,
 * în `DocumentRequests`, iar fiecare listă (activitățile unei faze, cererile
 * unei activități, cererile generale, documentele trimise) are căsuțele ei.
 * Fără provider — client, proiect încheiat — nu apare nicio căsuță.
 */
const SelectionContext = createContext<TableSelection | null>(null)

export const SelectionProvider = SelectionContext.Provider

export function useSelection(): TableSelection | null {
  return useContext(SelectionContext)
}

/**
 * Căsuța apare la trecerea mausului și la focus; cât există o selecție, toate
 * rămân la vedere. Pe touch sunt mereu la vedere. Grupul de hover diferă:
 * rândul de activitate e `group/row`, cererile sunt `group`.
 */
const REVEAL = {
  row: 'pointer-fine:opacity-0 pointer-fine:group-hover/row:opacity-100 has-[:focus-visible]:opacity-100',
  plain: 'pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 has-[:focus-visible]:opacity-100',
} as const

/**
 * Căsuța unui rând. Clicul nu ajunge la rând (rândul se deschide la clic);
 * Shift+clic leagă intervalul din aceeași listă (`list`).
 */
export function RowCheckbox({
  selectKey,
  list,
  label,
  hover,
  className = '',
}: {
  selectKey: string
  list: string
  label: string
  hover: keyof typeof REVEAL
  className?: string
}) {
  const selection = useSelection()
  if (!selection) return null
  const checked = selection.isSelected(selectKey)
  return (
    <span
      className={`flex items-center justify-center transition-opacity duration-[120ms] ${selection.count > 0 ? '' : REVEAL[hover]} ${className}`}
      onClick={event => event.stopPropagation()}
    >
      <Checkbox
        label={label}
        checked={checked}
        data-select-key={selectKey}
        data-select-list={list}
        onChange={() => { /* comutarea e în onClick, unde se vede Shift */ }}
        onClick={event => {
          event.stopPropagation()
          selection.toggle(selectKey, { shiftKey: event.shiftKey, list })
        }}
      />
    </span>
  )
}

/**
 * Căsuța din antetul unui grup, în trei stări: niciuna, unele, toate. Bifează
 * cheile date — rândurile care trec de filtre, chiar dacă grupul e strâns.
 */
export function GroupCheckbox({
  keys,
  label,
  className = '',
}: {
  keys: readonly string[]
  label: string
  className?: string
}) {
  const selection = useSelection()
  if (!selection) return null
  const state = selection.groupState(keys)
  return (
    <span className={`flex items-center justify-center ${className}`} onClick={event => event.stopPropagation()}>
      <Checkbox
        label={label}
        checked={state === 'all'}
        indeterminate={state === 'some'}
        disabled={keys.length === 0}
        data-group-state={state}
        onChange={() => selection.toggleGroup(keys)}
      />
    </span>
  )
}
