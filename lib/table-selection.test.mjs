import test from 'node:test'
import assert from 'node:assert/strict'
import {
  groupState,
  parseSelectionKey,
  pruneSelection,
  rangeBetween,
  selectionKey,
  selectionRefs,
  setKeys,
  toggleGroup,
  toggleKey,
  toggleRange,
} from './table-selection.ts'

const order = ['activity:a', 'activity:b', 'activity:c', 'activity:d', 'activity:e']

test('cheia kind:id merge dus-întors; cheile greșite ies null', () => {
  assert.equal(selectionKey('request', 'r1'), 'request:r1')
  assert.deepEqual(parseSelectionKey('request:r1'), { kind: 'request', id: 'r1' })
  assert.equal(parseSelectionKey('document:r1'), null)
  assert.equal(parseSelectionKey('activity:'), null)
  assert.equal(parseSelectionKey('fara-doua-puncte'), null)
  assert.deepEqual(selectionRefs(new Set(['phase:p', 'gunoi', 'activity:a'])), [
    { kind: 'phase', id: 'p' },
    { kind: 'activity', id: 'a' },
  ])
})

test('comutarea unei chei pune și scoate', () => {
  const one = toggleKey(new Set(), 'activity:a')
  assert.deepEqual([...one], ['activity:a'])
  assert.deepEqual([...toggleKey(one, 'activity:a')], [])
})

test('intervalul: capetele incluse, în ambele sensuri; din altă listă → null', () => {
  assert.deepEqual(rangeBetween(order, 'activity:b', 'activity:d'), ['activity:b', 'activity:c', 'activity:d'])
  assert.deepEqual(rangeBetween(order, 'activity:d', 'activity:b'), ['activity:b', 'activity:c', 'activity:d'])
  assert.equal(rangeBetween(order, 'request:x', 'activity:b'), null)
})

test('Shift+clic: intervalul ia starea nouă a țintei; fără ancoră, doar ținta', () => {
  const anchored = toggleRange(new Set(['activity:b']), order, 'activity:b', 'activity:d')
  assert.deepEqual([...anchored].sort(), ['activity:b', 'activity:c', 'activity:d'])

  // Ținta era bifată: intervalul se debifează.
  const off = toggleRange(new Set(order), order, 'activity:a', 'activity:c')
  assert.deepEqual([...off].sort(), ['activity:d', 'activity:e'])

  const noAnchor = toggleRange(new Set(), order, null, 'activity:c')
  assert.deepEqual([...noAnchor], ['activity:c'])

  const otherList = toggleRange(new Set(['request:x']), order, 'request:x', 'activity:c')
  assert.deepEqual([...otherList].sort(), ['activity:c', 'request:x'])
})

test('căsuța din antet are trei stări și trece din „unele” în „toate”', () => {
  const keys = ['activity:a', 'activity:b', 'activity:c']
  assert.equal(groupState(new Set(), keys), 'none')
  assert.equal(groupState(new Set(['activity:b']), keys), 'some')
  assert.equal(groupState(new Set(keys), keys), 'all')
  assert.equal(groupState(new Set(['activity:a']), []), 'none')

  const fromSome = toggleGroup(new Set(['activity:b', 'request:r']), keys)
  assert.deepEqual([...fromSome].sort(), ['activity:a', 'activity:b', 'activity:c', 'request:r'])
  // Din „toate” se golește doar grupul; restul selecției rămâne.
  assert.deepEqual([...toggleGroup(fromSome, keys)], ['request:r'])
})

test('fără schimbare se întoarce același Set (fără redesenare)', () => {
  const selected = new Set(['activity:a'])
  assert.equal(setKeys(selected, ['activity:a'], true), selected)
  assert.equal(setKeys(selected, ['activity:b'], false), selected)
  assert.equal(pruneSelection(selected, new Set(['activity:a', 'activity:b'])), selected)
})

test('golirea după reîncărcare păstrează doar ce mai există', () => {
  const pruned = pruneSelection(new Set(['activity:a', 'activity:sters', 'request:r']), new Set(['activity:a', 'request:r']))
  assert.deepEqual([...pruned].sort(), ['activity:a', 'request:r'])
})
