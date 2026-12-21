import assert from 'node:assert/strict'
import test from 'node:test'
import { activitySentDocuments, sentDocumentsLabel, sentDocumentState } from './sent-document.ts'

const phase = (visibility, name = 'Depunere') => ({ id: 'f1', name, visibility })
const activity = (visibility, phaseVisibility = 'published') => ({ id: 'a1', name: 'Acte', visibility, phase: phase(phaseVisibility) })
const doc = (visibility, parent = activity('published')) => ({ id: 'd1', is_outgoing: true, visibility, activity_id: parent?.id ?? null, activity: parent })

test('în pregătire: „De trimis”, cu motivul, indiferent de părinți', () => {
  for (const parent of [activity('published'), activity('draft'), activity('published', 'draft'), null]) {
    const state = sentDocumentState(doc('draft', parent), 'team')
    assert.equal(state.label, 'De trimis')
    assert.equal(state.hint, 'Documentul e în pregătire: clientul nu-l vede încă.')
  }
  // Fără vizibilitate în date, se presupune că nu e publicat.
  assert.equal(sentDocumentState(doc(undefined), 'team').label, 'De trimis')
})

test('publicat sub un părinte în pregătire: tot „De trimis”, cu părintele numit', () => {
  assert.deepEqual(sentDocumentState(doc('published', activity('draft')), 'team'), {
    label: 'De trimis', hint: 'Publicat, dar clientul nu-l vede: activitatea „Acte” e în pregătire.',
  })
  assert.deepEqual(sentDocumentState(doc('published', activity('published', 'draft')), 'team'), {
    label: 'De trimis', hint: 'Publicat, dar clientul nu-l vede: faza „Depunere” e în pregătire.',
  })
  assert.deepEqual(sentDocumentState(doc('published', activity('draft', 'draft')), 'team'), {
    label: 'De trimis', hint: 'Publicat, dar clientul nu-l vede: faza „Depunere” și activitatea „Acte” sunt în pregătire.',
  })
})

test('văzut de client: „Trimis clientului”, în activitate sau direct în proiect', () => {
  assert.equal(sentDocumentState(doc('published'), 'team').label, 'Trimis clientului')
  assert.equal(sentDocumentState(doc('published', null), 'team').label, 'Trimis clientului')
})

test('clientul citește „De la consultant”, orice ar fi', () => {
  for (const d of [doc('published'), doc('published', null), doc('draft'), doc('published', activity('draft'))]) {
    assert.equal(sentDocumentState(d, 'client').label, 'De la consultant')
  }
})

test('numără documentele activității: fără cereri, șterse sau din altă activitate', () => {
  const other = { ...activity('published'), id: 'a2' }
  const requests = [
    doc('published'),
    { ...doc('draft'), id: 'd2' },
    { ...doc('published'), id: 'd3', deleted_at: '2026-12-01' },
    { ...doc('published', other), id: 'd4' },
    { ...doc('published', null), id: 'd5' },
    { ...doc('published'), id: 'r1', is_outgoing: false },
  ]
  assert.deepEqual(activitySentDocuments('a1', requests), { total: 2, visible: 1 })
  assert.deepEqual(activitySentDocuments('a2', requests), { total: 1, visible: 1 })
  assert.deepEqual(activitySentDocuments('a3', requests), { total: 0, visible: 0 })
  assert.deepEqual(activitySentDocuments('a1', []), { total: 0, visible: 0 })
})

test('textul coloanei: trimise doar când clientul le vede pe toate', () => {
  const team = (total, visible) => sentDocumentsLabel({ total, visible }, 'team')
  assert.equal(team(0, 0), '0 documente trimise clientului')
  assert.equal(team(1, 1), '1 document trimis clientului')
  assert.equal(team(1, 0), '1 document de trimis clientului')
  assert.equal(team(2, 2), '2 documente trimise clientului')
  assert.equal(team(2, 1), '2 documente de trimis clientului')
  assert.equal(team(20, 20), '20 de documente trimise clientului')
  assert.equal(team(20, 3), '20 de documente de trimis clientului')
  const client = total => sentDocumentsLabel({ total, visible: total }, 'client')
  assert.equal(client(1), '1 document de la consultant')
  assert.equal(client(2), '2 documente de la consultant')
  assert.equal(client(20), '20 de documente de la consultant')
})
