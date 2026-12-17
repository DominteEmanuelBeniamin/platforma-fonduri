import test from 'node:test'
import assert from 'node:assert/strict'
import {
  addDays,
  fridayIfWeekend,
  isDay,
  isDeadlineOffset,
  offsetForAnchor,
  offsetFromInput,
  offsetLabel,
  templateDeadline,
} from './template-deadlines.ts'

// 2027-01-04 e luni; 2027-01-09 sâmbătă; 2027-01-10 duminică.
const TODAY = '2027-01-04'

test('ancora start: data de început plus zilele', () => {
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-04', offset: 10, today: TODAY }),
    { day: '2027-01-14', skipped: false },
  )
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-04', offset: 0, today: TODAY }),
    { day: '2027-01-04', skipped: false },
  )
})

test('ancora end: data-limită minus zilele, peste lună și an', () => {
  assert.deepEqual(
    templateDeadline({ reference: '2027-03-01', offset: -1, today: TODAY }),
    { day: '2027-02-26', skipped: false }, // 28 feb. e duminică → vineri 26
  )
  assert.deepEqual(
    templateDeadline({ reference: '2028-03-01', offset: -1, today: TODAY }),
    { day: '2028-02-29', skipped: false }, // an bisect, marți
  )
})

test('weekendul trece pe vinerea dinainte, doar dacă opțiunea e pusă', () => {
  assert.equal(fridayIfWeekend('2027-01-09'), '2027-01-08')
  assert.equal(fridayIfWeekend('2027-01-10'), '2027-01-08')
  assert.equal(fridayIfWeekend('2027-01-11'), '2027-01-11')
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-04', offset: 6, today: TODAY }),
    { day: '2027-01-08', skipped: false },
  )
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-04', offset: 6, today: TODAY, weekend: 'keep' }),
    { day: '2027-01-10', skipped: false },
  )
})

test('un termen în trecut rămâne gol și e raportat', () => {
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-10', offset: -7, today: TODAY }),
    { day: null, skipped: true, wouldBe: '2027-01-01' },
  )
  // Vinerea dinainte poate ieși în trecut chiar dacă duminica nu era.
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-03', offset: 0, today: '2027-01-03' }),
    { day: null, skipped: true, wouldBe: '2027-01-01' },
  )
  // Azi nu e trecut.
  assert.deepEqual(
    templateDeadline({ reference: '2027-01-14', offset: -10, today: TODAY }),
    { day: '2027-01-04', skipped: false },
  )
})

test('fără dată sau fără zile, elementul rămâne fără termen, ca azi', () => {
  for (const reference of [null, undefined, '', '2027-02-30', '15.01.2027']) {
    assert.deepEqual(templateDeadline({ reference, offset: 5, today: TODAY }), { day: null, skipped: false })
  }
  assert.deepEqual(templateDeadline({ reference: '2027-01-04', offset: null, today: TODAY }), { day: null, skipped: false })
  assert.deepEqual(templateDeadline({ reference: '2027-01-04', offset: undefined, today: TODAY }), { day: null, skipped: false })
})

test('validarea zilelor și a datei', () => {
  assert.equal(isDay('2027-02-28'), true)
  assert.equal(isDay('2027-02-29'), false)
  assert.equal(isDay('2027-1-5'), false)
  assert.equal(addDays('2027-12-31', 1), '2028-01-01')
  assert.equal(isDeadlineOffset(null), true)
  assert.equal(isDeadlineOffset(-3650), true)
  assert.equal(isDeadlineOffset(3651), false)
  assert.equal(isDeadlineOffset(1.5), false)
  assert.equal(isDeadlineOffset('5'), false)
})

test('semnul vine din ancoră; schimbarea ancorei păstrează numărul', () => {
  assert.equal(offsetFromInput(10, 'start'), 10)
  assert.equal(offsetFromInput(10, 'end'), -10)
  assert.equal(offsetFromInput(null, 'end'), null)
  assert.equal(offsetForAnchor(10, 'end'), -10)
  assert.equal(offsetForAnchor(-10, 'start'), 10)
  assert.equal(offsetForAnchor(null, 'start'), null)
  assert.equal(offsetLabel(10, 'start'), 'la 10 zile după început')
  assert.equal(offsetLabel(-1, 'end'), 'cu 1 zi înainte de data-limită')
  assert.equal(offsetLabel(-30, 'end'), 'cu 30 de zile înainte de data-limită')
  assert.equal(offsetLabel(0, 'end'), 'chiar la data-limită')
  assert.equal(offsetLabel(null, 'start'), null)
})
