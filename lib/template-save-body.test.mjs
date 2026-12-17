import assert from 'node:assert/strict'
import test from 'node:test'

import { buildTemplateSaveBody, saveBodyKey, saveBodyStructureKey } from './template-save-body.ts'

const attachment = { id: 'att-1', storage_path: 'templates/attachments/x_model.pdf', original_name: 'model.pdf' }
const form = (overrides = {}) => ({
  name: ' Șablon ',
  description: '  ',
  deadline_anchor: 'start',
  phases: [{
    id: 'p1', name: 'Faza 1', project_status_id: '', expanded: true,
    activities: [{
      id: 'a1', name: 'Act', expanded: false, default_consultant_id: '',
      document_requirements: [
        { id: 'd1', name: 'CI', description: '', is_outgoing: false, requirement_type: 'obligatoriu', templateFiles: [], templateAttachments: [attachment] },
        { id: 'd2', name: 'Contract', description: 'de semnat', is_outgoing: true, requirement_type: 'obligatoriu', templateAttachments: [attachment], templateFileRemoved: false },
        { id: 'd3', name: 'Scos', description: '', is_outgoing: false, requirement_type: 'optional', templateAttachments: [attachment], templateFileRemoved: true },
      ],
    }],
  }],
  ...overrides,
})

test('corpul: nume și descriere curățate, valori goale ca null, documentul de trimis e opțional', () => {
  const body = buildTemplateSaveBody(form())
  assert.equal(body.name, 'Șablon')
  assert.equal(body.description, null)
  assert.equal(body.phases[0].project_status_id, null)
  assert.equal(body.phases[0].activities[0].default_consultant_id, null)
  const [d1, d2, d3] = body.phases[0].activities[0].document_requirements
  assert.deepEqual(d1.attachments, [attachment])
  assert.equal(d1.description, null)
  assert.equal(d2.requirement_type, 'optional')
  assert.deepEqual(d3.attachments, [])
})

test('deschiderea unei faze nu schimbă corpul; o redenumire, da', () => {
  const base = saveBodyKey(buildTemplateSaveBody(form()))
  const collapsed = form()
  collapsed.phases[0].expanded = false
  collapsed.phases[0].activities[0].expanded = true
  assert.equal(saveBodyKey(buildTemplateSaveBody(collapsed)), base)
  const renamed = form()
  renamed.phases[0].name = 'Faza 1 bis'
  assert.notEqual(saveBodyKey(buildTemplateSaveBody(renamed)), base)
})

test('structura nu se schimbă când se schimbă doar numele sau descrierea', () => {
  const a = buildTemplateSaveBody(form())
  const b = buildTemplateSaveBody(form({ name: 'Alt nume', description: 'Altă descriere' }))
  assert.notEqual(saveBodyKey(a), saveBodyKey(b))
  assert.equal(saveBodyStructureKey(a), saveBodyStructureKey(b))
})

test('termenele relative (#152) intră în corp; documentul de trimis rămâne fără termen', () => {
  const value = form({ deadline_anchor: 'end' })
  const [activity] = value.phases[0].activities
  activity.deadline_offset_days = -20
  activity.document_requirements[0].deadline_offset_days = -10
  activity.document_requirements[1].deadline_offset_days = -3
  const body = buildTemplateSaveBody(value)
  assert.equal(body.deadline_anchor, 'end')
  assert.equal(body.phases[0].activities[0].deadline_offset_days, -20)
  assert.deepEqual(body.phases[0].activities[0].document_requirements.map(doc => doc.deadline_offset_days), [-10, null, null])
})

test('schimbarea ancorei e o schimbare de structură: pleacă repede, nu după pauza de text', () => {
  const start = buildTemplateSaveBody(form())
  const end = buildTemplateSaveBody(form({ deadline_anchor: 'end' }))
  assert.notEqual(saveBodyKey(start), saveBodyKey(end))
  assert.notEqual(saveBodyStructureKey(start), saveBodyStructureKey(end))
})
