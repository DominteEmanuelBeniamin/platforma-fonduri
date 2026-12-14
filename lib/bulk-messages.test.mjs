import test from 'node:test'
import assert from 'node:assert/strict'
import { bulkResultMessage, restoreValues, skippedBreakdown } from './bulk-messages.ts'
import { deadlinePresets } from './deadline-presets.ts'

const changed = (id, before, after) => ({ kind: 'activity', id, name: id, outcome: 'changed', before, after })

test('lotul aplicat în întregime: verde, cu numărul', () => {
  const message = bulkResultMessage('shift_deadline', [
    changed('a', { deadline_at: '2027-01-10' }, { deadline_at: '2027-01-17' }),
    changed('b', { deadline_at: '2027-01-11' }, { deadline_at: '2027-01-18' }),
  ], { days: 7 })
  assert.equal(message.variant, 'success')
  assert.equal(message.text, 'Am mutat termenul cu 7 zile mai târziu pentru 2 elemente.')
})

test('ce s-a sărit apare pe motive, iar toastul devine avertisment', () => {
  const results = [
    changed('a', { deadline_at: null }, { deadline_at: '2027-01-15' }),
    { kind: 'activity', id: 'b', name: 'b', outcome: 'skipped', reason: 'completed' },
    { kind: 'request', id: 'c', name: 'c', outcome: 'skipped', reason: 'closed' },
    { kind: 'request', id: 'd', name: 'd', outcome: 'skipped', reason: 'closed' },
  ]
  assert.equal(skippedBreakdown(results), 'activitate finalizată: 1; cerere închisă: 2')
  const message = bulkResultMessage('assign', results, { assigneeName: 'Ana Pop' })
  assert.equal(message.variant, 'warning')
  assert.equal(message.text, 'Am atribuit 1 element lui Ana Pop. Am sărit 3 — activitate finalizată: 1; cerere închisă: 2.')
})

test('nimic schimbat: informație; „Anulează” spune ce a rămas cum l-a lăsat altcineva', () => {
  assert.equal(bulkResultMessage('assign', [{ kind: 'activity', id: 'a', name: 'a', outcome: 'unchanged' }], { assigneeName: 'X' }).variant, 'info')
  const restore = bulkResultMessage('restore', [
    changed('a', { deadline_at: '2027-01-15' }, { deadline_at: null }),
    { kind: 'activity', id: 'b', name: 'b', outcome: 'skipped', reason: 'changed_since' },
  ])
  assert.equal(restore.text, 'Am readus 1 element la cum erau. 1 element a rămas cum l-a schimbat altcineva între timp.')
})

test('valorile pentru „Anulează”: înainte și garda pe ce a pus lotul, inclusiv golurile', () => {
  const values = restoreValues([
    changed('a', { deadline_at: null }, { deadline_at: '2027-01-15' }),
    { kind: 'request', id: 'r', name: 'r', outcome: 'changed', before: { assigned_to: 'u1' }, after: { assigned_to: 'u2' } },
    { kind: 'activity', id: 'x', name: 'x', outcome: 'skipped', reason: 'completed' },
  ])
  assert.deepEqual(values, [
    { kind: 'activity', id: 'a', deadline_at: null, expected: '2027-01-15' },
    { kind: 'request', id: 'r', assigned_to: 'u1', expected: 'u2' },
  ])
})

test('presetările calendarului: mâine, +7, +14 și o lună, cu ziua tăiată la capăt de lună', () => {
  assert.deepEqual(deadlinePresets(new Date(2027, 0, 31)).map(p => p.date), ['2027-02-01', '2027-02-07', '2027-02-14', '2027-02-28'])
  assert.deepEqual(deadlinePresets(new Date(2026, 11, 14)).map(p => p.label), ['Mâine', 'Peste o săptămână', 'Peste 2 săptămâni', 'Peste o lună'])
  assert.equal(deadlinePresets(new Date(2026, 11, 14))[3].date, '2027-01-14')
})
