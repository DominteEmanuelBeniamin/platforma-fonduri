import assert from 'node:assert/strict'
import test from 'node:test'
import { bucharestDay, planProjectBulk, publishSet, shiftDeadline } from './project-bulk-plan.ts'

const TODAY = '2027-01-11' // luni

const ana = { id: 'u-ana', role: 'consultant', is_active: true, creation_pending: false }
const mihai = { id: 'u-mihai', role: 'consultant', is_active: true, creation_pending: false }
const plecat = { id: 'u-plecat', role: 'consultant', is_active: false, creation_pending: false }

function project(overrides = {}) {
  const phases = [
    { id: 'p1', name: 'Pregătire', visibility: 'draft' },
    { id: 'p2', name: 'Depunere', visibility: 'published' },
  ]
  const activities = [
    { id: 'a1', phase_id: 'p1', name: 'Acte', status: 'in_progress', deadline_at: null, assigned_to: 'u-ana', visibility: 'draft' },
    { id: 'a2', phase_id: 'p1', name: 'Buget', status: 'in_progress', deadline_at: '2027-01-20T08:01:00+00:00', assigned_to: null, visibility: 'draft' },
    { id: 'a3', phase_id: 'p2', name: 'Cerere', status: 'completed', deadline_at: '2027-01-15T00:00:00+00:00', assigned_to: 'u-ana', visibility: 'published' },
    { id: 'a4', phase_id: 'p2', name: 'Anexe', status: 'in_progress', deadline_at: '2027-01-18T00:00:00+00:00', assigned_to: 'u-ana', visibility: 'published' },
  ]
  const requests = [
    { id: 'r1', activity_id: 'a1', name: 'CI', status: 'pending', deadline_at: null, assigned_to: null, visibility: 'draft', is_outgoing: false },
    { id: 'r2', activity_id: 'a1', name: 'CUI', status: 'pending', deadline_at: '2027-01-25T00:00:00+00:00', assigned_to: null, visibility: 'draft', is_outgoing: false },
    { id: 'r3', activity_id: 'a1', name: 'Bilanț', status: 'closed', deadline_at: null, assigned_to: null, visibility: 'draft', is_outgoing: false },
    { id: 'r4', activity_id: 'a2', name: 'Oferte', status: 'pending', deadline_at: '2027-01-22T00:00:00+00:00', assigned_to: null, visibility: 'draft', is_outgoing: false },
    { id: 'g1', activity_id: null, name: 'Împuternicire', status: 'pending', deadline_at: null, assigned_to: null, visibility: 'draft', is_outgoing: false },
    { id: 's1', activity_id: null, name: 'Ghid', status: 'pending', deadline_at: null, assigned_to: null, visibility: 'draft', is_outgoing: true },
    { id: 'r5', activity_id: 'a4', name: 'Plan', status: 'pending', deadline_at: '2027-01-30T00:00:00+00:00', assigned_to: null, visibility: 'published', is_outgoing: false },
  ]
  return {
    today: TODAY,
    phases,
    activities,
    requests,
    members: [ana, mihai, plecat],
    generalConsultantId: null,
    ...overrides,
  }
}

const byId = plan => Object.fromEntries(plan.results.map(result => [result.id, result]))
const A = id => ({ kind: 'activity', id })
const R = id => ({ kind: 'request', id })
const P = id => ({ kind: 'phase', id })

test('zilele se citesc la București, iar mutarea sare peste weekend pe vineri', () => {
  assert.equal(bucharestDay('2027-01-15T22:30:00Z'), '2027-01-16')
  assert.equal(bucharestDay('2027-01-15'), '2027-01-15')
  // 15 ian. 2027 e vineri; +1 = sâmbătă → vineri; +2 = duminică → vineri.
  assert.equal(shiftDeadline('2027-01-15T08:01:00.000Z', 1), '2027-01-15T08:01:00.000Z')
  assert.equal(shiftDeadline('2027-01-15T08:01:00.000Z', 2), '2027-01-15T08:01:00.000Z')
  assert.equal(shiftDeadline('2027-01-15T08:01:00.000Z', 3), '2027-01-18T08:01:00.000Z')
  assert.equal(shiftDeadline('2027-01-15T08:01:00.000Z', 1, 'keep'), '2027-01-16T08:01:00.000Z')
})

test('termen în bloc: selectatele primesc data; finalizatele, închisele și documentele trimise se sar', () => {
  const plan = planProjectBulk({ ...project(), action: 'set_deadline', deadline_at: '2027-01-15', items: [A('a1'), A('a2'), A('a3'), R('r3'), R('s1'), P('p1')] })
  const r = byId(plan)
  assert.equal(r.a1.outcome, 'changed')
  assert.deepEqual(r.a1.before, { deadline_at: null })
  assert.deepEqual(r.a1.after, { deadline_at: '2027-01-15' })
  // Avea alt termen: îl primește pe cel nou (decizia 4).
  assert.equal(r.a2.outcome, 'changed')
  assert.equal(r.a3.reason, 'completed')
  assert.equal(r.r3.reason, 'closed')
  assert.equal(r.s1.reason, 'not_applicable')
  assert.equal(r.p1.reason, 'not_applicable')
  assert.equal(plan.updates.length, 2)
  assert.deepEqual(plan.updates[0], {
    kind: 'activity', id: 'a1', set: { deadline_at: '2027-01-15' }, guard: { deadline_at: null, status_not: 'completed' },
  })
  assert.equal(r.a1.phase_name, 'Pregătire')
})

test('aceeași zi deja pusă nu se rescrie', () => {
  const plan = planProjectBulk({ ...project(), action: 'set_deadline', deadline_at: '2027-01-20', items: [A('a2')] })
  assert.equal(plan.results[0].outcome, 'unchanged')
  assert.equal(plan.updates.length, 0)
})

test('„și cererilor fără termen” doar completează golurile din activitățile selectate', () => {
  const plan = planProjectBulk({ ...project(), action: 'set_deadline', deadline_at: '2027-01-15', fill_child_requests: true, items: [A('a1')] })
  const r = byId(plan)
  assert.equal(r.r1.outcome, 'changed')
  assert.equal(r.r1.added_as_child, true)
  assert.equal(r.r2, undefined, 'cererea cu termen rămâne cum era')
  assert.equal(r.r3, undefined, 'cererea închisă nu se atinge')
  assert.equal(r.r4, undefined, 'cererile altei activități nu se ating')
  assert.deepEqual(plan.updates.map(u => u.id), ['a1', 'r1'])
})

test('nicio dată în trecut prin lot', () => {
  const plan = planProjectBulk({ ...project(), action: 'set_deadline', deadline_at: '2027-01-10', items: [A('a1')] })
  assert.equal(plan.error?.status, 400)
  assert.equal(plan.error?.code, 'past_date')
  assert.equal(plan.updates.length, 0)
})

test('mutarea cu zile: fără termen și în trecut se sar și se raportează', () => {
  const plus = planProjectBulk({ ...project(), action: 'shift_deadline', days: 7, weekend: 'friday', items: [A('a1'), A('a2'), A('a4')] })
  const r = byId(plus)
  assert.equal(r.a1.reason, 'no_deadline')
  assert.equal(r.a2.outcome, 'changed')
  // 20 ian. (miercuri) + 7 = 27 ian. (miercuri), ora păstrată.
  assert.equal(r.a2.after.deadline_at, '2027-01-27T08:01:00.000Z')
  // 18 ian. (luni) + 7 = 25 ian.
  assert.equal(r.a4.after.deadline_at, '2027-01-25T00:00:00.000Z')

  const minus = planProjectBulk({ ...project(), action: 'shift_deadline', days: -10, items: [A('a2'), A('a4')] })
  const m = byId(minus)
  // 18 ian. − 10 = 8 ian., înainte de azi (11): sărit.
  assert.equal(m.a4.reason, 'past_date')
  // 20 ian. − 10 = 10 ian.: tot în trecut.
  assert.equal(m.a2.reason, 'past_date')
  assert.equal(minus.updates.length, 0)
})

test('responsabil în bloc: un om nepotrivit oprește tot lotul, cu mesajul rutei', () => {
  const inactive = planProjectBulk({ ...project(), action: 'assign', assigned_to: 'u-plecat', items: [A('a1')] })
  assert.equal(inactive.error?.status, 409)
  assert.equal(inactive.error?.message, 'Alege un consultant activ pentru o atribuire nouă.')
  const stranger = planProjectBulk({ ...project(), action: 'assign', assigned_to: 'u-strain', items: [A('a1')] })
  assert.equal(stranger.error?.status, 400)
  assert.equal(stranger.error?.code, 'not_member')
})

test('responsabil în bloc: schimbă, sare ce e la fel și păzește valoarea de dinainte', () => {
  const plan = planProjectBulk({ ...project(), action: 'assign', assigned_to: 'u-mihai', items: [A('a1'), A('a2'), R('r1'), R('r3'), R('s1')] })
  const r = byId(plan)
  assert.equal(r.a1.outcome, 'changed')
  assert.deepEqual(r.a1.before, { assigned_to: 'u-ana' })
  assert.equal(r.r3.reason, 'closed')
  assert.equal(r.s1.reason, 'not_applicable')
  assert.deepEqual(plan.updates.find(u => u.id === 'a1').guard, { assigned_to: 'u-ana' })
  assert.deepEqual(plan.updates.find(u => u.id === 'r1').guard, { assigned_to: null, status_not: 'closed' })
})

test('„Fără responsabil” nu golește ce e publicat; restul se golește', () => {
  const plan = planProjectBulk({ ...project(), action: 'assign', assigned_to: null, items: [A('a1'), A('a4'), R('r5')] })
  const r = byId(plan)
  assert.equal(r.a4.outcome, 'blocked')
  assert.equal(r.a4.reason, 'would_clear_published')
  assert.equal(r.a1.outcome, 'changed')
  // Cererea publicată n-are responsabil propriu: o acoperă activitatea, deci rămâne neschimbată.
  assert.equal(r.r5.outcome, 'unchanged')
  // Golirea păzește și starea: dacă între timp e publicată, lotul se oprește.
  assert.deepEqual(plan.updates.find(u => u.id === 'a1').guard, { assigned_to: 'u-ana', visibility: 'draft' })
})

test('id-urile necunoscute ies not_found', () => {
  const plan = planProjectBulk({ ...project(), action: 'set_deadline', deadline_at: '2027-01-15', items: [A('nu-exista'), A('a1')] })
  assert.equal(byId(plan)['nu-exista'].outcome, 'not_found')
  assert.equal(plan.summary.not_found, 1)
})

test('publicare: părinții în pregătire intră automat, iar ce lipsește se spune pe motive', () => {
  const plan = planProjectBulk({ ...project(), action: 'publish', items: [R('r2'), R('r4'), R('g1'), R('s1')] })
  const r = byId(plan)
  // r2: are termen, responsabilul vine din activitate (ana). Activitatea a1 n-are termen → blocată.
  assert.equal(r.r2.outcome, 'blocked')
  assert.equal(r.r2.reason, 'parent_blocked')
  assert.equal(r.a1.outcome, 'blocked')
  assert.deepEqual(r.a1.blockers, ['deadline'])
  // r4: activitatea a2 n-are responsabil → cererea n-are nici ea (moștenit) → blocată pe motivul ei.
  assert.deepEqual(r.r4.blockers, ['assignee'])
  // g1: cerere generală fără termen, consultantul general lipsește.
  assert.deepEqual(r.g1.blockers, ['deadline', 'assignee'])
  // Documentul trimis clientului e scutit de termen și responsabil.
  assert.equal(r.s1.outcome, 'changed')
  assert.deepEqual(publishSet(plan), ['request:s1'])
})

test('publicare: activitatea și faza părinte se publică odată cu cererea gata', () => {
  const base = project()
  base.activities[0].deadline_at = '2027-01-20T00:00:00+00:00'
  const plan = planProjectBulk({ ...base, action: 'publish', items: [R('r2')] })
  const r = byId(plan)
  assert.equal(r.r2.outcome, 'changed')
  assert.equal(r.a1.added_as_parent, true)
  assert.equal(r.p1.added_as_parent, true)
  assert.deepEqual(publishSet(plan), ['activity:a1', 'phase:p1', 'request:r2'])
  // Gărzile: draft la publicare, cererea nu trebuie să se fi închis.
  assert.deepEqual(plan.updates.find(u => u.id === 'r2').guard, { visibility: 'draft', status_not: 'closed' })
})

test('publicare: cererea generală e acoperită de consultantul general doar dacă e membru', () => {
  const base = project({ generalConsultantId: 'u-ana' })
  base.requests[4].deadline_at = '2027-02-01T00:00:00+00:00'
  assert.equal(byId(planProjectBulk({ ...base, action: 'publish', items: [R('g1')] })).g1.outcome, 'changed')
  const nonMember = project({ generalConsultantId: 'u-strain' })
  nonMember.requests[4].deadline_at = '2027-02-01T00:00:00+00:00'
  assert.deepEqual(byId(planProjectBulk({ ...nonMember, action: 'publish', items: [R('g1')] })).g1.blockers, ['assignee'])
})

test('publicare: un responsabil dezactivat blochează, cu motivul lui', () => {
  const base = project()
  base.activities[1].assigned_to = 'u-plecat'
  const plan = planProjectBulk({ ...base, action: 'publish', items: [A('a2')] })
  assert.equal(byId(plan).a2.reason, 'inactive_assignee')
  assert.equal(plan.updates.length, 0)
})

test('publicare: „și cererile gata” adaugă doar cererile gata; restul apar blocate, fără să oprească lotul', () => {
  const base = project()
  base.activities[0].deadline_at = '2027-01-20T00:00:00+00:00'
  const plan = planProjectBulk({ ...base, action: 'publish', include_child_requests: true, items: [A('a1')] })
  const r = byId(plan)
  assert.equal(r.a1.outcome, 'changed')
  assert.equal(r.r2.outcome, 'changed')
  assert.equal(r.r2.added_as_child, true)
  assert.deepEqual(r.r1.blockers, ['deadline'])
  assert.equal(r.r1.added_as_child, true)
  assert.equal(r.r3, undefined, 'cererea închisă nu intră')
  assert.deepEqual(publishSet(plan), ['activity:a1', 'phase:p1', 'request:r2'])
})

test('publicare: ce e deja publicat iese neschimbat; o activitate publicată sub o fază în pregătire își aduce faza', () => {
  const base = project()
  base.activities[0].visibility = 'published'
  const plan = planProjectBulk({ ...base, action: 'publish', items: [A('a1'), P('p2')] })
  const r = byId(plan)
  assert.equal(r.a1.reason, 'already_published')
  assert.equal(r.p1.added_as_parent, true)
  assert.equal(r.p2.reason, 'already_published')
})

test('„Anulează”: restaurează doar ce n-a schimbat altcineva și nu golește ce e publicat', () => {
  const base = project()
  base.activities[0].deadline_at = '2027-01-15T00:00:00+00:00'
  base.activities[1].deadline_at = '2027-02-01T00:00:00+00:00' // schimbat de altcineva
  base.activities[3].deadline_at = '2027-01-15T00:00:00+00:00'
  const plan = planProjectBulk({
    ...base,
    action: 'restore',
    items: [A('a1'), A('a2'), A('a4')],
    values: [
      { kind: 'activity', id: 'a1', deadline_at: null, expected: '2027-01-15' },
      { kind: 'activity', id: 'a2', deadline_at: '2027-01-20T08:01:00+00:00', expected: '2027-01-15' },
      { kind: 'activity', id: 'a4', deadline_at: null, expected: '2027-01-15' },
    ],
  })
  const r = byId(plan)
  assert.equal(r.a1.outcome, 'changed')
  assert.deepEqual(r.a1.after, { deadline_at: null })
  assert.equal(r.a2.reason, 'changed_since')
  assert.equal(r.a4.reason, 'would_clear_published')
  assert.deepEqual(plan.updates, [{
    kind: 'activity', id: 'a1', set: { deadline_at: null }, guard: { deadline_at: '2027-01-15T00:00:00+00:00', visibility: 'draft' }, soft: true,
  }])
})

test('„Anulează” la responsabil nu atribuie din nou un om dezactivat între timp', () => {
  const base = project()
  base.activities[0].assigned_to = 'u-mihai'
  const plan = planProjectBulk({
    ...base,
    action: 'restore',
    items: [A('a1')],
    values: [{ kind: 'activity', id: 'a1', assigned_to: 'u-plecat', expected: 'u-mihai' }],
  })
  assert.equal(plan.results[0].reason, 'inactive_assignee')
})
