import assert from 'node:assert/strict'
import test from 'node:test'

import { reidentifyRemovedItems, treeIds } from './template-conflict.ts'

const doc = (id, extra = {}) => ({ id, name: `Cerere ${id}`, ...extra })
const activity = (id, docs, extra = {}) => ({ id, name: `Activitate ${id}`, document_requirements: docs, ...extra })
const phase = (id, activities, extra = {}) => ({ id, name: `Faza ${id}`, activities, ...extra })

const editor = [
  phase('p1', [activity('a1', [doc('d1'), doc('d2')])]),
  phase('p2', [activity('a2', [doc('d3')])]),
  // Nou în editor, nesalvat încă.
  phase('p3', [activity('a3', [])]),
]
const saved = treeIds(editor.slice(0, 2))

let n = 0
const newId = () => `nou-${++n}`

test('fără elemente scoase între timp, arborele rămâne neatins', () => {
  const result = reidentifyRemovedItems(editor, saved, saved, newId)
  assert.deepEqual(result, editor)
})

test('o fază scoasă de altcineva se recreează, cu copiii ei, sub id-uri noi', () => {
  n = 0
  const server = new Set(['p1', 'a1', 'd1', 'd2'])
  const result = reidentifyRemovedItems(editor, server, saved, newId)
  assert.deepEqual(treeIds(result.slice(0, 1)), new Set(['p1', 'a1', 'd1', 'd2']))
  assert.equal(result[1].id, 'nou-1')
  assert.equal(result[1].activities[0].id, 'nou-2')
  assert.equal(result[1].activities[0].document_requirements[0].id, 'nou-3')
  assert.equal(result[1].name, 'Faza p2')
  // Elementul nou din editor nu fusese salvat: își păstrează id-ul.
  assert.equal(result[2].id, 'p3')
})

test('o copie a unui element recreat trimite spre sursa nouă', () => {
  n = 0
  const withCopy = [
    ...editor.slice(0, 2),
    phase('p4', [], { duplication: { source_kind: 'persistent', source_id: 'p2', source_name: 'Faza p2' } }),
  ]
  const result = reidentifyRemovedItems(withCopy, new Set(['p1', 'a1', 'd1', 'd2']), saved, newId)
  assert.equal(result[2].duplication.source_id, result[1].id)
  assert.equal(result[2].duplication.source_name, 'Faza p2')
})

test('o cerere scoasă dintr-o activitate rămasă primește doar ea id nou', () => {
  n = 0
  const server = new Set(['p1', 'a1', 'd1', 'p2', 'a2', 'd3'])
  const result = reidentifyRemovedItems(editor, server, saved, newId)
  assert.deepEqual(result[0].activities[0].document_requirements.map(d => d.id), ['d1', 'nou-1'])
  assert.equal(result[0].activities[0].id, 'a1')
})
