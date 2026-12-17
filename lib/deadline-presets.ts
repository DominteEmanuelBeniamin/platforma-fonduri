/**
 * Presetările calendarului de termen (#152): „Mâine”, „Peste o săptămână”,
 * „Peste 2 săptămâni”, „Peste o lună”. Zile calendaristice, în fusul
 * utilizatorului, ca restul calendarului; `YYYY-MM-DD`, ce trimite și celula.
 */

export type DatePreset = { label: string; date: string }

function dayString(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function addDays(from: Date, days: number) {
  return new Date(from.getFullYear(), from.getMonth(), from.getDate() + days)
}

/** O lună mai târziu, aceeași zi; 31 ian. → 28/29 feb., nu 3 martie. */
function addMonth(from: Date) {
  const lastDay = new Date(from.getFullYear(), from.getMonth() + 2, 0).getDate()
  return new Date(from.getFullYear(), from.getMonth() + 1, Math.min(from.getDate(), lastDay))
}

export function deadlinePresets(today: Date = new Date()): DatePreset[] {
  return [
    { label: 'Mâine', date: dayString(addDays(today, 1)) },
    { label: 'Peste o săptămână', date: dayString(addDays(today, 7)) },
    { label: 'Peste 2 săptămâni', date: dayString(addDays(today, 14)) },
    { label: 'Peste o lună', date: dayString(addMonth(today)) },
  ]
}
