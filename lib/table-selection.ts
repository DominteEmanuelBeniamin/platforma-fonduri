/**
 * Selecția din tabelul proiectului (#152), fără React: chei `kind:id`, ca
 * selecția să supraviețuiască reîncărcării (rândurile se refac, id-urile
 * rămân) și să poată cuprinde faze, activități și cereri deodată.
 *
 * Funcțiile întorc un `Set` nou doar când se schimbă ceva; altfel îl întorc
 * pe cel primit, ca React să nu redeseneze degeaba.
 */

export type SelectionKind = 'phase' | 'activity' | 'request'
export type SelectionRef = { kind: SelectionKind; id: string }
export type GroupState = 'none' | 'some' | 'all'

export function selectionKey(kind: SelectionKind, id: string): string {
  return `${kind}:${id}`
}

export function parseSelectionKey(key: string): SelectionRef | null {
  const at = key.indexOf(':')
  if (at <= 0) return null
  const kind = key.slice(0, at)
  const id = key.slice(at + 1)
  if ((kind !== 'phase' && kind !== 'activity' && kind !== 'request') || !id) return null
  return { kind, id }
}

/** Cheile selectate, ca referințe pentru server, în ordinea selecției. */
export function selectionRefs(selected: ReadonlySet<string>): SelectionRef[] {
  return [...selected].map(parseSelectionKey).filter((ref): ref is SelectionRef => ref !== null)
}

export function toggleKey(selected: ReadonlySet<string>, key: string): Set<string> {
  const next = new Set(selected)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  return next
}

/** Pune sau scoate mai multe chei deodată: căsuța din antet, intervalul. */
export function setKeys(selected: ReadonlySet<string>, keys: readonly string[], on: boolean): Set<string> {
  const changes = keys.some(key => selected.has(key) !== on)
  if (!changes) return selected as Set<string>
  const next = new Set(selected)
  for (const key of keys) {
    if (on) next.add(key)
    else next.delete(key)
  }
  return next
}

/**
 * Cheile dintre ancoră și țintă, capetele incluse, în ordinea listei. `null`
 * dacă una lipsește din listă: Shift+clic leagă doar rânduri din aceeași
 * listă, altfel e un clic simplu.
 */
export function rangeBetween(order: readonly string[], anchor: string, target: string): string[] | null {
  const from = order.indexOf(anchor)
  const to = order.indexOf(target)
  if (from < 0 || to < 0) return null
  return from <= to ? order.slice(from, to + 1) : order.slice(to, from + 1)
}

/**
 * Shift+clic: intervalul ia starea nouă a țintei (bifată dacă nu era), ca în
 * clienții de email. Fără ancoră în aceeași listă, comută doar ținta.
 */
export function toggleRange(
  selected: ReadonlySet<string>,
  order: readonly string[],
  anchor: string | null,
  target: string,
): Set<string> {
  const range = anchor ? rangeBetween(order, anchor, target) : null
  if (!range) return toggleKey(selected, target)
  return setKeys(selected, range, !selected.has(target))
}

/** Starea căsuței din antet: niciuna, unele, toate (dintre cheile grupului). */
export function groupState(selected: ReadonlySet<string>, keys: readonly string[]): GroupState {
  if (keys.length === 0) return 'none'
  let count = 0
  for (const key of keys) if (selected.has(key)) count++
  return count === 0 ? 'none' : count === keys.length ? 'all' : 'some'
}

/**
 * Clic pe căsuța din antet: dacă toate sunt bifate, le scoate; altfel le pune
 * pe toate (din „unele” se trece la „toate”, ca în Gmail și monday).
 */
export function toggleGroup(selected: ReadonlySet<string>, keys: readonly string[]): Set<string> {
  return setKeys(selected, keys, groupState(selected, keys) !== 'all')
}

/** După reîncărcare: rămân doar cheile care încă există. */
export function pruneSelection(selected: ReadonlySet<string>, existing: ReadonlySet<string>): Set<string> {
  for (const key of selected) {
    if (!existing.has(key)) return new Set([...selected].filter(k => existing.has(k)))
  }
  return selected as Set<string>
}
