import assert from 'node:assert/strict'
import test from 'node:test'

import { autosaveBlocker, hasPendingUploads, NEW_DRAFT_REASON, validateTemplate } from './template-validation.ts'

const doc = (id, extra = {}) => ({ id, name: `Cerere ${id}`, is_outgoing: false, templateAttachments: [], ...extra })
const form = (docs = [doc('d1')], extra = {}) => ({
  name: 'Șablon',
  phases: [{ id: 'p1', name: 'Faza', activities: [{ id: 'a1', name: 'Act', document_requirements: docs }] }],
  ...extra,
})

test('un formular complet e valid', () => {
  assert.deepEqual(validateTemplate(form()), { ok: true, errors: new Set(), firstMessage: null })
})

test('erorile au chei pe câmp și primul mesaj e cel afișat', () => {
  const result = validateTemplate(form([doc('d1', { name: ' ' }), doc('d2', { is_outgoing: true })], { name: '' }))
  assert.equal(result.ok, false)
  assert.deepEqual([...result.errors], ['template:name', 'doc:p1:a1:d1:name', 'doc:p1:a1:d2:templateFile'])
  assert.equal(result.firstMessage, 'Numele template-ului este obligatoriu.')
})

test('validarea nu schimbă nimic în formular', () => {
  const value = form([doc('d1', { name: '' })])
  const before = structuredClone(value)
  validateTemplate(value)
  assert.deepEqual(value, before)
})

test('fișierele: cât se urcă nu e eroare; eșuat, da', () => {
  const uploading = form([doc('d1', { is_outgoing: true, uploadState: 'uploading' })])
  assert.equal(validateTemplate(uploading).ok, true)
  assert.equal(hasPendingUploads(uploading.phases), true)
  const failed = validateTemplate(form([doc('d1', { uploadState: 'failed' })]))
  assert.equal(failed.ok, false)
  assert.match(failed.firstMessage, /nu s-a încărcat/)
})

test('ciorna nouă se salvează abia cu nume și o fază', () => {
  assert.equal(autosaveBlocker({ name: '', phases: [] }, true), NEW_DRAFT_REASON)
  assert.equal(autosaveBlocker({ name: 'X', phases: [] }, true), NEW_DRAFT_REASON)
  assert.equal(autosaveBlocker(form(), true), null)
  // O ciornă existentă fără faze se poate salva (le-a șters pe toate).
  assert.equal(autosaveBlocker({ name: 'X', phases: [] }, false), null)
  assert.equal(autosaveBlocker({ name: ' ', phases: [] }, false), 'Numele template-ului este obligatoriu.')
})
