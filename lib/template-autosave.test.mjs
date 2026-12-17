import assert from 'node:assert/strict'
import test from 'node:test'

import { RETRY_DELAYS, STRUCTURE_DELAY, TEXT_DELAY, TemplateAutosave } from './template-autosave.ts'

/** Ceas fals: temporizatoarele rulează doar la `advance`. */
function harness({ online = true, version = 1, savedBody = 'b0', savedStructure = 's0' } = {}) {
  let now = 0
  let nextId = 1
  const timers = new Map()
  const sends = []
  const states = []
  const saved = []
  const conflicts = []
  const nameErrors = []
  const net = { online }
  const machine = new TemplateAutosave({
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { fn, at: now + ms }); return id },
    clearTimer: id => timers.delete(id),
    isOnline: () => net.online,
    send: (body, options) => new Promise(resolve => sends.push({ body, options, resolve })),
    onState: state => states.push(state.status),
    onSaved: (payload, v) => saved.push([payload, v]),
    onConflict: result => conflicts.push(result),
    onNameTaken: message => nameErrors.push(message),
  }, { body: savedBody, structureKey: savedStructure, version })

  const flushMicrotasks = () => new Promise(resolve => setImmediate(resolve))
  const advance = async ms => {
    const target = now + ms
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      timers.delete(due[0])
      now = due[1].at
      due[1].fn()
      await flushMicrotasks()
    }
    now = target
    await flushMicrotasks()
  }
  const input = (body, extra = {}) => ({
    body, structureKey: extra.structureKey ?? `s-${body}`, nameKey: extra.nameKey ?? 'nume',
    invalidReason: null, waiting: false, payload: body, ...extra,
  })
  const reply = async (result, index = sends.length - 1) => {
    sends[index].resolve(result)
    await flushMicrotasks()
    await flushMicrotasks()
  }
  return { machine, sends, states, saved, conflicts, nameErrors, net, advance, input, reply, flushMicrotasks, timers }
}

test('o schimbare de structură pleacă la ~300 ms, cu versiunea de bază', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  assert.equal(h.machine.getState().status, 'pending')
  await h.advance(STRUCTURE_DELAY - 1)
  assert.equal(h.sends.length, 0)
  await h.advance(1)
  assert.equal(h.sends.length, 1)
  assert.equal(h.sends[0].body, 'b1')
  assert.equal(h.sends[0].options.baseVersion, 1)
  await h.reply({ kind: 'ok', version: 2 })
  assert.equal(h.machine.getState().status, 'saved')
  assert.deepEqual(h.saved, [['b1', 2]])
  assert.equal(h.machine.isSettled(), true)
})

test('doar numele: 2 s după ultima schimbare, sau imediat la ieșirea din câmp', async () => {
  const h = harness()
  h.machine.update(h.input('n1', { structureKey: 's0' }))
  await h.advance(1500)
  h.machine.update(h.input('n2', { structureKey: 's0' }))
  await h.advance(TEXT_DELAY - 1)
  assert.equal(h.sends.length, 0)
  await h.advance(1)
  assert.deepEqual(h.sends.map(s => s.body), ['n2'])
  await h.reply({ kind: 'ok', version: 2 })

  h.machine.update(h.input('n3', { structureKey: 's-n2' === 's0' ? 'x' : 's0' }))
  h.machine.blur()
  await h.flushMicrotasks()
  assert.deepEqual(h.sends.map(s => s.body), ['n2', 'n3'])
})

test('corp neschimbat: nicio cerere', async () => {
  const h = harness()
  h.machine.update(h.input('b0', { structureKey: 's0' }))
  await h.advance(10_000)
  assert.equal(h.sends.length, 0)
  assert.equal(h.machine.isSettled(), true)
})

test('cinci schimbări cât o cerere e pe drum: o singură cerere după, cu ultimul corp', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends.length, 1)
  for (let i = 2; i <= 6; i++) {
    h.machine.update(h.input(`b${i}`))
    await h.advance(STRUCTURE_DELAY)
  }
  assert.equal(h.sends.length, 1, 'cât prima e pe drum, nu pleacă alta')
  await h.reply({ kind: 'ok', version: 2 })
  await h.advance(0)
  assert.equal(h.sends.length, 2)
  assert.equal(h.sends[1].body, 'b6')
  assert.equal(h.sends[1].options.baseVersion, 2)
  await h.reply({ kind: 'ok', version: 3 })
  assert.equal(h.machine.isSettled(), true)
})

test('tragere în curs sau fișier care se urcă: nicio cerere până se termină', async () => {
  const h = harness()
  h.machine.update(h.input('b1', { waiting: true }))
  await h.advance(10_000)
  assert.equal(h.sends.length, 0)
  assert.equal(h.machine.getState().status, 'pending')
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends.length, 1)
})

test('invalid: nicio cerere, cu motivul la vedere', async () => {
  const h = harness()
  h.machine.update(h.input('b1', { invalidReason: 'Numele template-ului este obligatoriu.' }))
  await h.advance(10_000)
  assert.equal(h.sends.length, 0)
  assert.deepEqual(h.machine.getState(), { status: 'invalid', reason: 'Numele template-ului este obligatoriu.', lastSavedAt: null, retryAt: null })
  assert.equal(await h.machine.flush(), false)
})

test('rețea căzută: reîncercare după 2, 5, 15, apoi la 30 s; schimbările pleacă odată cu ea', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = h.sends.length
    await h.reply({ kind: 'network' })
    assert.equal(h.machine.getState().status, 'error')
    // Schimbări cât așteaptă: nu pleacă separat.
    h.machine.update(h.input(`b1-${attempt}`))
    await h.advance(RETRY_DELAYS[Math.min(attempt, RETRY_DELAYS.length - 1)] - 1)
    assert.equal(h.sends.length, before, 'nu pleacă înainte de termen')
    await h.advance(1)
    assert.equal(h.sends.length, before + 1)
    assert.equal(h.sends.at(-1).body, `b1-${attempt}`)
  }
})

test('offline → online: statusul spune asta, iar revenirea trimite imediat totul într-o cerere', async () => {
  const h = harness({ online: false })
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'network' })
  assert.equal(h.machine.getState().status, 'offline')
  for (let i = 2; i <= 5; i++) h.machine.update(h.input(`b${i}`))
  h.net.online = true
  h.machine.retryNow()
  await h.flushMicrotasks()
  assert.equal(h.sends.length, 2)
  assert.equal(h.sends[1].body, 'b5')
  await h.reply({ kind: 'ok', version: 2 })
  assert.equal(h.machine.getState().status, 'saved')
})

test('5xx se reîncearcă; „Reîncearcă acum” nu așteaptă termenul', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'http', status: 503 })
  assert.equal(h.machine.getState().status, 'error')
  h.machine.retryNow()
  await h.flushMicrotasks()
  assert.equal(h.sends.length, 2)
})

test('nume ocupat: pauză până se schimbă numele', async () => {
  const h = harness()
  h.machine.update(h.input('b1', { nameKey: 'ocupat' }))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'http', status: 409, code: 'template_name_taken', message: 'Există deja un șablon numit «X».' })
  assert.equal(h.machine.getState().status, 'invalid')
  assert.deepEqual(h.nameErrors, ['Există deja un șablon numit «X».'])
  h.machine.update(h.input('b2', { nameKey: 'ocupat' }))
  await h.advance(10_000)
  assert.equal(h.sends.length, 1, 'alt corp, dar același nume: tot pauză')
  h.machine.update(h.input('b3', { nameKey: 'liber' }))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends.length, 2)
})

test('conflict: totul se oprește până la `resume`', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'http', status: 409, code: 'template_version_conflict', data: { tree_version: 5 } })
  assert.equal(h.machine.getState().status, 'conflict')
  assert.equal(h.conflicts.length, 1)
  h.machine.update(h.input('b2'))
  await h.advance(60_000)
  assert.equal(h.sends.length, 1)
  assert.equal(await h.machine.flush(), false)
  h.machine.resume({ body: 'server', structureKey: 's-server', version: 5 })
  h.machine.update(h.input('b2'))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends.length, 2)
  assert.equal(h.sends[1].options.baseVersion, 5)
})

test('un element șters între timp e tot un conflict', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'http', status: 409, code: 'template_item_gone' })
  assert.equal(h.machine.getState().status, 'conflict')
})

test('403 și 404 opresc salvarea definitiv, cu motivul', async () => {
  for (const [status, reason] of [[403, 'Forbidden: template edit denied'], [404, 'șablonul a fost șters']]) {
    const h = harness()
    h.machine.update(h.input('b1'))
    await h.advance(STRUCTURE_DELAY)
    await h.reply({ kind: 'http', status, message: status === 403 ? reason : undefined })
    assert.equal(h.machine.getState().status, 'blocked')
    assert.equal(h.machine.getState().reason, reason)
    h.machine.update(h.input('b2'))
    h.machine.retryNow()
    await h.advance(60_000)
    assert.equal(h.sends.length, 1)
  }
})

test('alt 4xx (consultant inactiv): pauză până la următoarea schimbare', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  await h.reply({ kind: 'http', status: 409, message: 'Implicitele de atribuire trebuie să fie consultanți activi.' })
  assert.equal(h.machine.getState().status, 'invalid')
  h.machine.retryNow()
  await h.advance(60_000)
  assert.equal(h.sends.length, 1, 'nu se reîncearcă singur')
  h.machine.update(h.input('b2'))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends.length, 2)
})

test('flush trimite imediat ce e programat și spune dacă s-a salvat', async () => {
  const h = harness()
  h.machine.update(h.input('b1'))
  const done = h.machine.flush()
  await h.flushMicrotasks()
  assert.equal(h.sends.length, 1)
  await h.reply({ kind: 'ok', version: 2 })
  assert.equal(await done, true)

  h.machine.update(h.input('b2'))
  const failed = h.machine.flush()
  await h.flushMicrotasks()
  await h.reply({ kind: 'network' })
  assert.equal(await failed, false)
})

test('flush cu keepalive: doar sub 60 000 de octeți', async () => {
  const h = harness()
  h.machine.update(h.input('mic'))
  void h.machine.flush({ keepalive: true })
  await h.flushMicrotasks()
  assert.equal(h.sends[0].options.keepalive, true)
  await h.reply({ kind: 'ok', version: 2 })
  h.machine.update(h.input('x'.repeat(60_001)))
  void h.machine.flush({ keepalive: true })
  await h.flushMicrotasks()
  assert.equal(h.sends[1].options.keepalive, false)
})

test('POST repetat care găsește ciorna deja creată: se mai salvează o dată, cu versiunea primită', async () => {
  const h = harness({ version: null, savedBody: null, savedStructure: null })
  h.machine.update(h.input('b1'))
  await h.advance(STRUCTURE_DELAY)
  assert.equal(h.sends[0].options.baseVersion, null)
  await h.reply({ kind: 'ok', version: 4, matchesBody: false })
  await h.advance(0)
  assert.equal(h.sends.length, 2)
  assert.equal(h.sends[1].options.baseVersion, 4)
})
