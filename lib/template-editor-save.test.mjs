import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

import { normalizeRequirementType } from './requirement-type.ts'
import { buildTemplateSaveBody } from './template-save-body.ts'
import { pendingUploadMessage } from './template-validation.ts'

const require = createRequire(import.meta.url)
const typescript = require('typescript')

// Scoate handleSave din editor, ca testul să ruleze codul real al paginii.
function extractHandleSave() {
  const pagePath = fileURLToPath(new URL('../app/admin/templates/page.tsx', import.meta.url))
  const sourceFile = typescript.createSourceFile(
    pagePath,
    readFileSync(pagePath, 'utf8'),
    typescript.ScriptTarget.Latest,
    true,
    typescript.ScriptKind.TSX,
  )
  let initializer = null
  const find = (node) => {
    if (typescript.isVariableDeclaration(node) && node.name.getText(sourceFile) === 'handleSave') {
      initializer = node.initializer
      return
    }
    typescript.forEachChild(node, find)
  }
  find(sourceFile)
  assert.ok(initializer, 'handleSave trebuie să existe în editor')
  const { outputText } = typescript.transpileModule(
    `const extractedHandleSave = ${initializer.getText(sourceFile)}`,
    { compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2020 } },
  )
  // Legăturile se dau pe nume: un identificator nou din pagină, nedat aici,
  // pică testul cu numele lui, nu mută în tăcere celelalte argumente.
  return bindings => {
    const names = Object.keys(bindings)
    return new Function(...names, `${outputText}\nreturn extractedHandleSave`)(...names.map(name => bindings[name]))
  }
}

const ids = {
  template: '10000000-0000-4000-8000-000000000001',
  phase: '10000000-0000-4000-8000-000000000002',
  activity: '10000000-0000-4000-8000-000000000003',
  docSame: '10000000-0000-4000-8000-000000000004',
  docRenamed: '10000000-0000-4000-8000-000000000005',
  docWithFile: '10000000-0000-4000-8000-000000000006',
}

const attachment = { id: 'att-1', storage_path: 'templates/attachments/model.pdf', original_name: 'model.pdf' }

const editingTemplate = {
  id: ids.template,
  name: 'Șablon',
  status: 'draft',
  tree_version: 7,
  phases: [{
    id: ids.phase,
    name: 'Pregătire',
    project_status_id: 'status-1',
    order_index: 1,
    activities: [{
      id: ids.activity,
      name: 'Colectare',
      order_index: 1,
      default_consultant_id: null,
      document_requirements: [
        { id: ids.docSame, name: 'CI', description: null, is_mandatory: true, requirement_type: 'obligatoriu', is_outgoing: false, order_index: 1, attachment_path: null, attachments: [] },
        { id: ids.docRenamed, name: 'Bilanț', description: null, is_mandatory: false, requirement_type: 'optional', is_outgoing: false, order_index: 2, attachment_path: null, attachments: [] },
        { id: ids.docWithFile, name: 'Cerere', description: 'model', is_mandatory: false, requirement_type: 'optional', is_outgoing: false, order_index: 3, attachment_path: attachment.storage_path, attachment_original_name: 'model.pdf', attachments: [attachment] },
      ],
    }],
  }],
}

function editorDoc(doc, overrides = {}) {
  return {
    id: doc.id,
    name: doc.name,
    description: doc.description || '',
    is_outgoing: doc.is_outgoing === true,
    requirement_type: normalizeRequirementType(doc.requirement_type, doc.is_mandatory),
    templateFiles: [],
    templateAttachments: doc.attachments,
    templateFileName: doc.attachment_original_name || null,
    templateFileRemoved: false,
    ...overrides,
  }
}

async function runSave(phases, { template = editingTemplate, admin = false, propagationOpens = false, newTemplateId = '', anchor = 'start' } = {}) {
  const calls = []
  const errors = []
  const formErrors = []
  const propagations = []
  let closed = 0
  const savingRef = { current: false }
  const exitAfterPropagationRef = { current: false }
  const formSnapshotRef = { current: null }
  let templatesState = [{ id: ids.template, name: 'vechi' }, { id: 'altul', name: 'Altul' }]
  const apiFetch = async (url, options) => {
    calls.push({ url, method: options?.method ?? 'GET', body: options?.body ? JSON.parse(options.body) : null })
    return new Response(JSON.stringify({ template: { id: ids.template, name: 'salvat' } }), { status: 200 })
  }
  const noOp = () => {}
  const handleSave = extractHandleSave()({
    apiFetch,
    validateTemplateForm: () => ({ ok: true }),
    setValidationErrors: noOp,
    setFormError: message => { if (message) formErrors.push(message) },
    setSaving: noOp,
    setNameError: noOp,
    editingTemplate: template,
    phases,
    templateName: ' Șablon ',
    templateDescription: '',
    deadlineAnchor: anchor,
    isAdmin: admin,
    generateSlug: value => value.toLowerCase().replace(/\s+/g, '-'),
    closeEditor: () => { closed++ },
    showToast: message => errors.push(message),
    openTemplatePropagation: async id => { propagations.push(id); return propagationOpens },
    setTemplates: update => { templatesState = typeof update === 'function' ? update(templatesState) : update },
    savingRef,
    exitAfterPropagationRef,
    formSnapshotRef,
    newTemplateIdRef: { current: newTemplateId },
    buildTemplateSaveBody,
    pendingUploadMessage,
    onVersionConflict: async () => {},
  })
  await handleSave()
  return { calls, errors, formErrors, propagations, templatesState, closed, savingRef, exitAfterPropagationRef }
}

function editorPhases(docOverrides = {}) {
  const [phase] = editingTemplate.phases
  const [activity] = phase.activities
  return [{
    id: phase.id,
    name: phase.name,
    project_status_id: phase.project_status_id,
    expanded: true,
    activities: [{
      id: activity.id,
      name: activity.name,
      expanded: true,
      default_consultant_id: '',
      document_requirements: activity.document_requirements.map(doc => editorDoc(doc, docOverrides[doc.id])),
    }],
  }]
}

test('salvarea unui șablon existent e o singură cerere PUT cu tot arborele', async () => {
  const { calls, errors, templatesState } = await runSave(editorPhases())
  assert.deepEqual(errors, [])
  assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), [`PUT /api/admin/templates/${ids.template}/tree`])
  const body = calls[0].body
  assert.equal(body.name, 'Șablon')
  assert.equal('slug' in body, false, 'editarea nu rescrie slug-ul șablonului')
  assert.equal(body.base_version, 7, 'editarea trimite versiunea de la care a pornit (#150)')
  const docs = body.phases[0].activities[0].document_requirements
  assert.deepEqual(docs.map(doc => doc.id), [ids.docSame, ids.docRenamed, ids.docWithFile])
  assert.deepEqual(docs[2].attachments, [attachment])
  assert.deepEqual(templatesState.map(t => t.name), ['salvat', 'Altul'], 'lista se actualizează din răspuns')
})

test('atașamentul scos nu mai pleacă; un fișier urcat la atașare pleacă ca atașament', async () => {
  const uploaded = { id: 'nou-1', storage_path: 'templates/attachments/nou.pdf', original_name: 'nou.pdf', mime_type: 'application/pdf', file_size: 1 }
  const { calls } = await runSave(editorPhases({
    [ids.docWithFile]: { templateFileRemoved: true },
    [ids.docSame]: { templateAttachments: [uploaded] },
  }))
  const docs = calls[0].body.phases[0].activities[0].document_requirements
  assert.deepEqual(docs[2].attachments, [])
  assert.deepEqual(docs[0].attachments, [uploaded])
})

test('un fișier încă pe drum sau eșuat oprește salvarea înainte de orice scriere (#150, D9)', async () => {
  const file = new File(['x'], 'rupt.pdf')
  const uploading = await runSave(editorPhases({ [ids.docSame]: { templateFiles: [file], uploadState: 'uploading' } }))
  assert.deepEqual(uploading.calls, [])
  assert.match(uploading.formErrors[0], /Așteaptă să se termine încărcarea/)
  const failed = await runSave(editorPhases({ [ids.docSame]: { templateFiles: [file], uploadState: 'failed' } }))
  assert.deepEqual(failed.calls, [])
  assert.match(failed.formErrors[0], /nu s-a încărcat/)
})

test('un șablon nou se creează cu tot arborele într-un singur POST', async () => {
  const phases = [{
    id: 'local1',
    name: 'Faza nouă',
    project_status_id: 'status-1',
    expanded: true,
    activities: [{
      id: 'local2',
      name: 'Act',
      expanded: true,
      document_requirements: [],
      duplication: { source_kind: 'local', source_entity_type: 'template_activity', source_id: null, source_name: 'X' },
      sourceLocalId: 'local9',
    }],
  }]
  const draftId = '10000000-0000-4000-8000-0000000000aa'
  const { calls, templatesState } = await runSave(phases, { template: null, newTemplateId: draftId })
  assert.deepEqual(calls.map(call => `${call.method} ${call.url}`), ['POST /api/admin/templates'])
  assert.equal(calls[0].body.id, draftId, 'crearea trimite id-ul ciornei, ca o repetare să nu dubleze șablonul (#150)')
  assert.equal(calls[0].body.slug, 'șablon')
  assert.equal(calls[0].body.phases[0].activities[0].source_local_id, 'local9')
  assert.equal(templatesState[0].name, 'salvat')
})

test('după salvarea unui șablon publicat, adminul primește propagarea', async () => {
  const { propagations } = await runSave(editorPhases(), { template: { ...editingTemplate, status: 'published' }, admin: true })
  assert.deepEqual(propagations, [ids.template])
})

test('cu propagarea deschisă, editorul rămâne până se închide dialogul (S-29)', async () => {
  const shown = await runSave(editorPhases(), { template: { ...editingTemplate, status: 'published' }, admin: true, propagationOpens: true })
  assert.equal(shown.closed, 0, 'editorul nu se închide cât e deschis dialogul de propagare')
  assert.equal(shown.exitAfterPropagationRef.current, true)
  assert.equal(shown.savingRef.current, false, 'garda se eliberează după salvare')
  const nothing = await runSave(editorPhases(), { template: { ...editingTemplate, status: 'published' }, admin: true, propagationOpens: false })
  assert.equal(nothing.closed, 1, 'fără proiecte de propagat, se iese direct în listă')
})

test('un al doilea clic cât salvarea e pe drum nu mai trimite nimic (S-29)', async () => {
  const calls = []
  const savingRef = { current: false }
  let release
  const pending = new Promise(resolve => { release = resolve })
  const apiFetch = async (url, options) => {
    calls.push(options?.method)
    await pending
    return new Response(JSON.stringify({ template: { id: ids.template } }), { status: 200 })
  }
  const noOp = () => {}
  const handleSave = extractHandleSave()({
    apiFetch, validateTemplateForm: () => ({ ok: true }), setValidationErrors: noOp, setFormError: noOp, setSaving: noOp,
    setNameError: noOp, editingTemplate, phases: editorPhases(), templateName: 'Șablon', templateDescription: '', deadlineAnchor: 'start', isAdmin: false,
    generateSlug: v => v, closeEditor: noOp, showToast: noOp, openTemplatePropagation: async () => false, setTemplates: noOp,
    savingRef, exitAfterPropagationRef: { current: false }, formSnapshotRef: { current: null }, newTemplateIdRef: { current: '' },
    buildTemplateSaveBody, pendingUploadMessage, onVersionConflict: async () => {},
  })
  const first = handleSave()
  await handleSave()
  release()
  await first
  assert.deepEqual(calls, ['PUT'])
})

test('termenele relative (#152) pleacă în arbore: ancora și zilele, fără termen pe documentele trimise', async () => {
  const phases = editorPhases({ [ids.docSame]: { deadline_offset_days: -10 }, [ids.docWithFile]: { is_outgoing: true, deadline_offset_days: -3 } })
  phases[0].activities[0].deadline_offset_days = -20
  const { calls, errors } = await runSave(phases, { anchor: 'end' })
  assert.deepEqual(errors, [])
  const body = calls[0].body
  assert.equal(body.deadline_anchor, 'end')
  const [activity] = body.phases[0].activities
  assert.equal(activity.deadline_offset_days, -20)
  assert.deepEqual(activity.document_requirements.map(doc => doc.deadline_offset_days), [-10, null, null])
})
