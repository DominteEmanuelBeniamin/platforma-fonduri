import assert from 'node:assert/strict'
import test from 'node:test'
import { clientVisibilitySummary, visibilityCountLabel } from './client-visibility-summary.ts'
import visibility from './client-visibility.js'

const { clientHiddenReason, hiddenByParents } = visibility

const published = { visibility: 'published' }
const draft = { visibility: 'draft' }

function fixture() {
  const p1 = { id: 'p1', name: 'Pregătire', ...published, activities: [{ id: 'a1', name: 'Acte', ...published }, { id: 'a2', name: 'Buget', ...draft }] }
  const p2 = { id: 'p2', name: 'Depunere', ...draft, activities: [{ id: 'a3', name: 'Cerere', ...published }] }
  const withParents = (request, activity, phase) => ({ ...request, activity: { ...activity, phase } })
  const requests = [
    withParents({ id: 'r1', activity_id: 'a1', ...published }, p1.activities[0], p1),
    withParents({ id: 'r2', activity_id: 'a2', ...published }, p1.activities[1], p1),
    withParents({ id: 'r3', activity_id: 'a3', ...published }, p2.activities[0], p2),
    withParents({ id: 'r4', activity_id: 'a1', ...draft }, p1.activities[0], p1),
    withParents({ id: 'r5', activity_id: 'a1', ...published, status: 'closed' }, p1.activities[0], p1),
    withParents({ id: 'r6', activity_id: 'a1', ...published, deleted_at: '2026-12-01' }, p1.activities[0], p1),
    { id: 'g1', activity_id: null, ...published },
    { id: 'g2', activity_id: null, ...draft },
    { id: 's1', activity_id: null, is_outgoing: true, ...published },
  ]
  return { phases: [p1, p2], requests }
}

test('numără ce vede clientul cu adevărat, pe fază, pe grupuri și pe proiect', () => {
  const { phases, requests } = fixture()
  const summary = clientVisibilitySummary(phases, requests)
  // p1: faza + a1 vizibile, a2 nu; r1 vizibilă, r2 (activitate în pregătire) și r4 (draft) nu.
  assert.deepEqual(summary.byPhase.get('p1'), { visible: 3, total: 6 })
  // p2: faza în pregătire ascunde tot ce e sub ea, chiar publicat.
  assert.deepEqual(summary.byPhase.get('p2'), { visible: 0, total: 3 })
  assert.deepEqual(summary.general, { visible: 1, total: 2 })
  assert.deepEqual(summary.sent, { visible: 1, total: 1 })
  assert.deepEqual(summary.project, { visible: 5, total: 12 })
  assert.equal(visibilityCountLabel(summary.project), '5 din 12')
})

test('un document trimis dintr-o activitate se numără la faza ei, nu la „trimise” (#148)', async () => {
  const { notVisibleFilter } = await import('./client-visibility-summary.ts')
  const activity = { id: 'a', name: 'Acte', ...published }
  const phase = { id: 'p', name: 'Pregătire', ...published, activities: [activity] }
  const sentIn = (id, visibility) => ({ id, activity_id: 'a', is_outgoing: true, visibility, activity: { ...activity, phase } })
  const requests = [sentIn('d1', 'published'), sentIn('d2', 'draft'), { id: 's1', activity_id: null, is_outgoing: true, ...published }]

  const summary = clientVisibilitySummary([phase], requests)
  assert.deepEqual(summary.byPhase.get('p'), { visible: 3, total: 4 })
  assert.deepEqual(summary.sent, { visible: 1, total: 1 })
  assert.deepEqual(summary.general, { visible: 0, total: 0 })
  assert.deepEqual(summary.project, { visible: 4, total: 5 })

  // Documentul în pregătire ține activitatea și faza la vedere în filtru:
  // altfel n-ar avea unde să apară.
  const filter = notVisibleFilter([phase], requests)
  assert.deepEqual([...filter.requests].sort(), ['d1', 's1'])
  assert.deepEqual([...filter.activities], [])
  assert.deepEqual([...filter.phases], [])
})

test('cererile închise și cele șterse nu intră în numărătoare', () => {
  const { phases, requests } = fixture()
  // Doar cea închisă și cea ștearsă: în fază rămân faza și cele două activități.
  const summary = clientVisibilitySummary(phases, requests.filter(r => r.id === 'r5' || r.id === 'r6'))
  assert.deepEqual(summary.byPhase.get('p1'), { visible: 2, total: 3 })
})

test('un proiect gol are 0 din 0', () => {
  assert.deepEqual(clientVisibilitySummary([], []).project, { visible: 0, total: 0 })
})

test('motivul ascunderii numește părinții în pregătire, întâi faza', () => {
  const phase = { name: 'Depunere', visibility: 'draft' }
  const activity = { name: 'Cerere', visibility: 'draft', phase }
  assert.equal(clientHiddenReason({ ...published, phase }, 'activity'), 'faza „Depunere” e în pregătire')
  assert.equal(
    clientHiddenReason({ ...published, activity_id: 'a', activity }, 'document'),
    'faza „Depunere” și activitatea „Cerere” sunt în pregătire',
  )
  assert.equal(
    clientHiddenReason({ ...published, activity_id: 'a', activity: { ...activity, phase: { ...phase, visibility: 'published' } } }, 'document'),
    'activitatea „Cerere” e în pregătire',
  )
  // Nepublicat: nu e „ascuns”, e doar în pregătire.
  assert.deepEqual(hiddenByParents({ ...draft, phase }, 'activity'), [])
  // Vizibil: niciun motiv.
  assert.equal(clientHiddenReason({ ...published, activity_id: null }, 'document'), null)
})

test('„Doar ce nu vede clientul” lasă ce e ascuns și părinții care au ceva ascuns dedesubt', async () => {
  const { notVisibleFilter } = await import('./client-visibility-summary.ts')
  const { phases, requests } = fixture()
  const filter = notVisibleFilter(phases, requests)
  // Vizibile și fără nimic ascuns dedesubt: ies. Închisa (r5) iese și ea.
  assert.deepEqual([...filter.requests].sort(), ['g1', 'r1', 'r5', 's1'])
  // a1 e vizibilă, dar are r4 în pregătire: rămâne. a2 și a3 nu se văd: rămân.
  assert.deepEqual([...filter.activities], [])
  // p1 are ceva ascuns (a2, r4); p2 e în pregătire: amândouă rămân.
  assert.deepEqual([...filter.phases], [])

  const allVisible = notVisibleFilter(
    [{ id: 'p', visibility: 'published', activities: [{ id: 'a', visibility: 'published' }] }],
    [{ id: 'r', activity_id: 'a', visibility: 'published', activity: { id: 'a', visibility: 'published', phase: { id: 'p', visibility: 'published' } } }],
  )
  assert.deepEqual([...allVisible.phases], ['p'])
  assert.deepEqual([...allVisible.activities], ['a'])
  assert.deepEqual([...allVisible.requests], ['r'])
})
