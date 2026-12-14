import { bucharestDay } from './project-bulk-plan.ts'

/**
 * Termenele relative din șabloane (#152, faza 3), calculate fără bază și fără
 * ceas: formularul de creare le folosește pentru previzualizare, iar
 * importul pentru rândurile scrise.
 *
 * Șablonul are o ancoră (`start` = începutul proiectului, `end` = data-limită,
 * de exemplu depunerea). Fiecare activitate sau cerere are, opțional, un număr
 * de zile cu semn față de ancoră: pozitiv după început, negativ înainte de
 * data-limită. Termenul = data de referință + zilele. Un termen căzut în
 * weekend trece, implicit, pe vinerea dinainte; unul care ar ieși în trecut
 * rămâne gol și se raportează, ca să nu apară proiecte noi cu termene depășite.
 */

export type DeadlineAnchor = 'start' | 'end'
export type WeekendRule = 'friday' | 'keep'

/** Limita din baza de date: zece ani, în ambele direcții. */
export const DEADLINE_OFFSET_MAX = 3650

export const DEADLINE_ANCHORS: readonly DeadlineAnchor[] = ['start', 'end']

export function isDeadlineAnchor(value: unknown): value is DeadlineAnchor {
  return value === 'start' || value === 'end'
}

/** Null sau un întreg în limitele bazei; orice altceva e greșit. */
export function isDeadlineOffset(value: unknown): value is number | null {
  return value === null
    || (typeof value === 'number' && Number.isInteger(value) && Math.abs(value) <= DEADLINE_OFFSET_MAX)
}

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/

/** O zi reală, scrisă `YYYY-MM-DD` (nu 2027-02-30). */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = DAY_PATTERN.exec(value)
  if (!match) return false
  const [, y, m, d] = match.map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d
}

function toUtc(day: string) {
  const [y, m, d] = day.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d))
}

function fromUtc(date: Date) {
  return date.toISOString().slice(0, 10)
}

/** Zile calendaristice, fără ore și fără fus: 31 mar. + 1 = 1 apr. */
export function addDays(day: string, days: number): string {
  const date = toUtc(day)
  date.setUTCDate(date.getUTCDate() + days)
  return fromUtc(date)
}

/** Sâmbăta și duminica trec pe vinerea dinainte. */
export function fridayIfWeekend(day: string): string {
  const dow = toUtc(day).getUTCDay()
  if (dow === 6) return addDays(day, -1)
  if (dow === 0) return addDays(day, -2)
  return day
}

export type TemplateDeadline =
  | { day: string; skipped: false }
  | { day: null; skipped: false }
  | { day: null; skipped: true; wouldBe: string }

/**
 * Termenul unui element din șablon. Fără dată de referință sau fără zile,
 * elementul rămâne fără termen, ca azi. `today` e ziua de azi în România.
 */
export function templateDeadline({
  reference,
  offset,
  today,
  weekend = 'friday',
}: {
  reference: string | null | undefined
  offset: number | null | undefined
  today: string
  weekend?: WeekendRule
}): TemplateDeadline {
  if (!reference || !isDay(reference)) return { day: null, skipped: false }
  if (typeof offset !== 'number' || !Number.isInteger(offset)) return { day: null, skipped: false }
  const raw = addDays(reference, offset)
  const day = weekend === 'friday' ? fridayIfWeekend(raw) : raw
  if (day < today) return { day: null, skipped: true, wouldBe: day }
  return { day, skipped: false }
}

/** Ziua de azi în România, pentru `today`. */
export function todayInRomania(now: Date = new Date()): string {
  return bucharestDay(now)
}

/** Ce scrie editorul: numărul fără semn; semnul vine din ancoră. */
export function offsetFromInput(days: number | null, anchor: DeadlineAnchor): number | null {
  if (days === null) return null
  const abs = Math.abs(days)
  return anchor === 'end' ? -abs : abs
}

/** Numărul afișat în editor pentru un offset salvat. */
export function inputFromOffset(offset: number | null | undefined): number | null {
  return typeof offset === 'number' ? Math.abs(offset) : null
}

/** La schimbarea ancorei, numărul din câmp rămâne același; se schimbă semnul. */
export function offsetForAnchor(offset: number | null | undefined, anchor: DeadlineAnchor): number | null {
  return offsetFromInput(inputFromOffset(offset), anchor)
}

function days(n: number) {
  return n === 1 ? '1 zi' : n < 20 ? `${n} zile` : `${n} de zile`
}

/** „la 10 zile după început”, „cu 5 zile înainte de data-limită”. */
export function offsetLabel(offset: number | null | undefined, anchor: DeadlineAnchor): string | null {
  if (typeof offset !== 'number') return null
  const n = Math.abs(offset)
  if (anchor === 'start') {
    if (n === 0) return 'chiar la început'
    return offset > 0 ? `la ${days(n)} după început` : `cu ${days(n)} înainte de început`
  }
  if (n === 0) return 'chiar la data-limită'
  return offset < 0 ? `cu ${days(n)} înainte de data-limită` : `la ${days(n)} după data-limită`
}

export const ANCHOR_LABEL: Record<DeadlineAnchor, string> = {
  start: 'Data de început',
  end: 'Data-limită',
}
