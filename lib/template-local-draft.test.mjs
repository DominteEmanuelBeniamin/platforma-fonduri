import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildLocalDraft,
  clearUserLocalDrafts,
  findNewLocalDraft,
  localDraftDiffers,
  localDraftIsStale,
  localDraftKey,
  parseLocalDraft,
  readLocalDraft,
  removeLocalDraft,
  writeLocalDraft,
} from './template-local-draft.ts'

class MemoryStorage {
  constructor() { this.map = new Map() }
  get length() { return this.map.size }
  key(index) { return [...this.map.keys()][index] ?? null }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null }
  setItem(key, value) { this.map.set(key, String(value)) }
  removeItem(key) { this.map.delete(key) }
}

const file = { name: 'model.pdf', size: 1200 }
const attachment = { id: 'att-1', storage_path: 'templates/attachments/x_model.pdf', original_name: 'model.pdf' }

const editorPhases = [{
  id: 'f1',
  name: 'Pregătire',
  project_status_id: 's1',
  expanded: true,
  activities: [{
    id: 'a1',
    name: 'Colectare',
    expanded: false,
    default_consultant_id: 'c1',
    document_requirements: [
      { id: 'd1', name: 'CI', description: '', is_outgoing: false, requirement_type: 'obligatoriu', templateFiles: [file], templateAttachments: [], templateFileName: 'model.pdf' },
      { id: 'd2', name: 'Bilanț', description: 'pe 2025', is_outgoing: true, requirement_type: 'optional', templateFiles: [], templateAttachments: [attachment], templateFileName: 'model.pdf' },
    ],
  }],
}, {
  id: 'f2', name: 'Depunere', project_status_id: null, expanded: false, activities: [],
}]

const draft = (overrides = {}) => buildLocalDraft({
  templateId: 't1',
  isNew: false,
  name: 'Șablon',
  description: 'Descriere',
  deadline_anchor: 'start',
  phases: editorPhases,
  baseVersion: 3,
  now: new Date('2026-12-03T10:00:00.000Z'),
  ...overrides,
})

test('copia nu păstrează fișierele neurcate și nici starea de afișare', () => {
  const value = draft()
  const json = JSON.stringify(value)
  assert.equal(json.includes('templateFiles'), false)
  assert.equal(json.includes('expanded'), false)
  const [doc1, doc2] = value.phases[0].activities[0].document_requirements
  // Fișierul neurcat se pierde: numele nu mai trimite la el.
  assert.equal(doc1.templateFileName, null)
  assert.deepEqual(doc2.templateAttachments, [attachment])
  assert.equal(doc2.templateFileName, 'model.pdf')
  assert.equal(value.phases[0].activities[0].default_consultant_id, 'c1')
  assert.equal(value.savedAt, '2026-12-03T10:00:00.000Z')
})

test('copia scrisă se citește înapoi identic', () => {
  const value = draft()
  const parsed = parseLocalDraft(JSON.stringify(value), 't1')
  assert.deepEqual(parsed, value)
})

test('copia stricată, din altă versiune sau a altui șablon se ignoră', () => {
  assert.equal(parseLocalDraft(null), null)
  assert.equal(parseLocalDraft('{nu e json'), null)
  assert.equal(parseLocalDraft(JSON.stringify({ ...draft(), v: 2 })), null)
  assert.equal(parseLocalDraft(JSON.stringify(draft()), 'alt-sablon'), null)
  const broken = draft()
  broken.phases[0].activities[0].document_requirements[0].templateAttachments = [{ id: 1 }]
  assert.equal(parseLocalDraft(JSON.stringify(broken)), null)
  assert.equal(parseLocalDraft(JSON.stringify({ ...draft(), phases: 'nu' })), null)
})

test('compararea cu serverul folosește aceeași amprentă ca „modificări nesalvate”', () => {
  const value = draft()
  const same = { name: 'Șablon', description: 'Descriere', phases: value.phases }
  assert.equal(localDraftDiffers(value, same), false)
  assert.equal(localDraftDiffers(value, { ...same, name: 'Alt nume' }), true)
  const reordered = { ...same, phases: [value.phases[1], value.phases[0]] }
  assert.equal(localDraftDiffers(value, reordered), true)
})

test('copia e depășită când versiunea de pe server s-a schimbat', () => {
  assert.equal(localDraftIsStale(draft(), { tree_version: 3 }), false)
  assert.equal(localDraftIsStale(draft(), { tree_version: 4 }), true)
  const old = draft({ baseVersion: null, baseUpdatedAt: '2026-12-01T00:00:00Z' })
  assert.equal(localDraftIsStale(old, { updated_at: '2026-12-01T00:00:00Z' }), false)
  assert.equal(localDraftIsStale(old, { updated_at: '2026-12-02T00:00:00Z' }), true)
})

test('scrierea, citirea și ștergerea folosesc cheia pe utilizator și șablon', () => {
  const storage = new MemoryStorage()
  assert.equal(writeLocalDraft(storage, 'u1', draft()), true)
  assert.ok(storage.getItem(localDraftKey('u1', 't1')))
  assert.deepEqual(readLocalDraft(storage, 'u1', 't1'), draft())
  assert.equal(readLocalDraft(storage, 'u2', 't1'), null)
  removeLocalDraft(storage, 'u1', 't1')
  assert.equal(readLocalDraft(storage, 'u1', 't1'), null)
})

test('spațiul plin nu strică editorul', () => {
  const storage = new MemoryStorage()
  storage.setItem = () => { throw new DOMException('plin', 'QuotaExceededError') }
  const warn = console.warn
  console.warn = () => {}
  try {
    assert.equal(writeLocalDraft(storage, 'u1', draft()), false)
  } finally {
    console.warn = warn
  }
})

test('ieșirea din cont șterge doar copiile utilizatorului', () => {
  const storage = new MemoryStorage()
  writeLocalDraft(storage, 'u1', draft())
  writeLocalDraft(storage, 'u1', draft({ templateId: 't2' }))
  writeLocalDraft(storage, 'u2', draft())
  storage.setItem('alt-cheie', 'x')
  clearUserLocalDrafts(storage, 'u1')
  assert.equal(readLocalDraft(storage, 'u1', 't1'), null)
  assert.equal(readLocalDraft(storage, 'u1', 't2'), null)
  assert.ok(readLocalDraft(storage, 'u2', 't1'))
  assert.equal(storage.getItem('alt-cheie'), 'x')
})

test('copia unui șablon nou se găsește după formă, cea mai nouă câștigă', () => {
  const storage = new MemoryStorage()
  writeLocalDraft(storage, 'u1', draft())
  writeLocalDraft(storage, 'u1', draft({ templateId: 'n1', isNew: true, now: new Date('2026-12-03T09:00:00Z') }))
  writeLocalDraft(storage, 'u1', draft({ templateId: 'n2', isNew: true, now: new Date('2026-12-03T11:00:00Z') }))
  assert.equal(findNewLocalDraft(storage, 'u1', new Set())?.templateId, 'n2')
  // Creat între timp: nu mai e „nou”.
  assert.equal(findNewLocalDraft(storage, 'u1', new Set(['n2']))?.templateId, 'n1')
  assert.equal(findNewLocalDraft(storage, 'u2', new Set()), null)
})

test('termenele relative (#152) rămân în copie și contează la comparație', () => {
  const phases = structuredClone(editorPhases)
  phases[0].activities[0].deadline_offset_days = -30
  phases[0].activities[0].document_requirements[0].deadline_offset_days = -45
  const value = draft({ deadline_anchor: 'end', phases })
  const parsed = parseLocalDraft(JSON.stringify(value), 't1')
  assert.deepEqual(parsed, value)
  assert.equal(parsed.deadline_anchor, 'end')
  assert.equal(parsed.phases[0].activities[0].deadline_offset_days, -30)
  assert.equal(parsed.phases[0].activities[0].document_requirements[0].deadline_offset_days, -45)
  const server = { name: 'Șablon', description: 'Descriere', deadline_anchor: 'end', phases: value.phases }
  assert.equal(localDraftDiffers(parsed, server), false)
  assert.equal(localDraftDiffers(parsed, { ...server, deadline_anchor: 'start' }), true)
})

test('o copie de dinaintea termenelor relative se citește cu ancora implicită; una greșită se ignoră', () => {
  const old = JSON.parse(JSON.stringify(draft()))
  delete old.deadline_anchor
  delete old.phases[0].activities[0].deadline_offset_days
  assert.equal(parseLocalDraft(JSON.stringify(old)).deadline_anchor, 'start')
  assert.equal(parseLocalDraft(JSON.stringify({ ...draft(), deadline_anchor: 'mijloc' })), null)
  const broken = JSON.parse(JSON.stringify(draft()))
  broken.phases[0].activities[0].deadline_offset_days = 'zece'
  assert.equal(parseLocalDraft(JSON.stringify(broken)), null)
})
