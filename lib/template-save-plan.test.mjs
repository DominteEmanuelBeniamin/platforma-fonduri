import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'

import { idsOutsideTree, planTemplateSave, TEMPLATE_ITEM_GONE } from './template-save-plan.ts'

const id = n => `20000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const ids = {
  template: id(1),
  phaseA: id(2),
  phaseB: id(3),
  activityA: id(4),
  activityB: id(5),
  docCi: id(6),
  docFile: id(7),
  consultant: id(8),
  foreign: id(99),
}
const attachment = { id: id(50), storage_path: 'templates/attachments/model.pdf', original_name: 'model.pdf', order_index: 0 }

const current = {
  id: ids.template,
  name: 'Șablon',
  description: null,
  phases: [
    {
      id: ids.phaseA, name: 'Pregătire', slug: 'pregatire', project_status_id: 's1', order_index: 1,
      activities: [{
        id: ids.activityA, name: 'Colectare', order_index: 1, default_consultant_id: null,
        document_requirements: [
          { id: ids.docCi, name: 'CI', description: null, is_mandatory: true, requirement_type: 'obligatoriu', is_outgoing: false, order_index: 1, attachment_path: null, attachments: [] },
          { id: ids.docFile, name: 'Cerere', description: 'model', is_mandatory: false, requirement_type: 'optional', is_outgoing: false, order_index: 2, attachment_path: attachment.storage_path, attachment_original_name: 'model.pdf', attachments: [attachment] },
        ],
      }],
    },
    {
      id: ids.phaseB, name: 'Depunere', slug: 'depunere', project_status_id: 's2', order_index: 2,
      activities: [{ id: ids.activityB, name: 'Trimitere', order_index: 1, default_consultant_id: null, document_requirements: [] }],
    },
  ],
}

// Ce trimite editorul pentru șablonul nemodificat.
function input() {
  return {
    name: current.name,
    description: '',
    phases: current.phases.map(phase => ({
      id: phase.id,
      name: phase.name,
      project_status_id: phase.project_status_id,
      activities: phase.activities.map(activity => ({
        id: activity.id,
        name: activity.name,
        default_consultant_id: null,
        document_requirements: activity.document_requirements.map(doc => ({
          id: doc.id,
          name: doc.name,
          description: doc.description,
          is_outgoing: doc.is_outgoing,
          requirement_type: doc.requirement_type,
          attachments: doc.attachments,
        })),
      })),
    })),
  }
}

function plan(body, taken = ['pregatire', 'depunere'], takenIds = new Set(), tree = current) {
  let n = 100
  const result = planTemplateSave(tree, body, taken, () => id(n++), takenIds)
  assert.ok(result.ok, result.error)
  return result.plan
}

// Elementele altui șablon (sau scoase) există în baza de date: serverul le
// găsește și le trimite ca `takenIds`.
function planError(body, takenIds = new Set([ids.foreign])) {
  const result = planTemplateSave(current, body, [], () => id(200), takenIds)
  assert.equal(result.ok, false)
  return result.error
}

const docsOf = body => body.phases[0].activities[0].document_requirements

test('fără modificări, planul e gol', () => {
  const result = plan(input())
  for (const [key, value] of Object.entries(result)) {
    assert.ok(value === null || value.length === 0, `${key} ar trebui să fie gol`)
  }
})

test('redenumirea unui document modifică doar numele lui', () => {
  const body = input()
  docsOf(body)[0].name = 'Carte de identitate'
  const result = plan(body)
  assert.deepEqual(result.docUpdates.map(u => [u.id, u.update, u.attachments]), [[ids.docCi, { name: 'Carte de identitate' }, undefined]])
})

test('scoaterea atașamentului și schimbarea tipului sunt modificări', () => {
  const body = input()
  docsOf(body)[1].attachments = []
  docsOf(body)[0].requirement_type = 'daca_e_cazul'
  const result = plan(body)
  assert.deepEqual(result.docUpdates.map(u => u.id), [ids.docCi, ids.docFile])
  assert.deepEqual(result.docUpdates[0].update, { requirement_type: 'daca_e_cazul', is_mandatory: false })
  assert.deepEqual(result.docUpdates[1].attachments, [])
  assert.equal(result.docUpdates[1].update.attachment_path, null)
})

test('reordonarea schimbă doar order_index-ul elementelor mutate', () => {
  const body = input()
  body.phases.reverse()
  const result = plan(body)
  assert.deepEqual(result.phaseUpdates.map(u => [u.id, u.update]), [
    [ids.phaseB, { order_index: 1 }],
    [ids.phaseA, { order_index: 2 }],
  ])
  assert.equal(result.docUpdates.length, 0)
})

test('consultantul implicit și redenumirea fazei (cu slug nou și unic)', () => {
  const body = input()
  body.phases[0].activities[0].default_consultant_id = ids.consultant
  body.phases[0].name = 'Depunere'
  const result = plan(body)
  assert.deepEqual(result.activityUpdates[0].update, { default_consultant_id: ids.consultant })
  assert.deepEqual(result.phaseUpdates[0].update, { name: 'Depunere', slug: 'depunere-2' })
})

test('elementele noi primesc id-uri dinainte și părinții corecți; slug-ul ocolește fazele scoase', () => {
  const body = input()
  body.phases.push({
    id: 'loc-p', name: 'Arhivă', project_status_id: 's3',
    activities: [{
      id: 'loc-a', name: 'Arhivare',
      document_requirements: [{ id: 'loc-d', name: 'Proces-verbal', requirement_type: 'obligatoriu', attachments: [] }],
    }],
  })
  const result = plan(body, ['pregatire', 'depunere', 'arhiva'])
  const [phase] = result.phaseInserts
  const [activity] = result.activityInserts
  const [doc] = result.docInserts
  assert.equal(phase.row.slug, 'arhiva-2')
  assert.equal(phase.row.order_index, 3)
  assert.equal(activity.row.template_phase_id, phase.row.id)
  assert.equal(doc.row.template_activity_id, activity.row.id)
  assert.equal(doc.row.is_mandatory, true)
  assert.equal(doc.phaseName, 'Arhivă')
})

test('o duplicare dintr-un element nou din aceeași salvare devine persistentă', () => {
  const body = input()
  const dup = { source_kind: 'local', source_entity_type: 'template_activity', source_id: null, source_name: 'Nouă' }
  body.phases[1].activities.push(
    { id: 'loc-1', name: 'Nouă', document_requirements: [] },
    { id: 'loc-2', name: 'Nouă (copie)', duplication: dup, source_local_id: 'loc-1', document_requirements: [] },
  )
  const result = plan(body)
  const [original, copy] = result.activityInserts
  assert.deepEqual(copy.duplication, { ...dup, source_kind: 'persistent', source_id: original.row.id })
})

test('duplicarea persistentă primește numele sursei; sursa din alt șablon e refuzată', () => {
  const body = input()
  body.phases[1].activities.push({
    id: 'loc-1', name: 'Copie',
    duplication: { source_kind: 'persistent', source_entity_type: 'template_activity', source_id: ids.activityA },
    document_requirements: [],
  })
  assert.equal(plan(body).activityInserts[0].duplication.source_name, 'Colectare')

  body.phases[1].activities[1].duplication.source_id = ids.foreign
  assert.match(planError(body), /nu aparține acestui template/)
})

test('id-urile generate în browser: un UUID nou se inserează cu același id', () => {
  const body = input()
  const phaseId = id(300), activityId = id(301), docId = id(302)
  body.phases.push({
    id: phaseId, name: 'Arhivă', project_status_id: 's3',
    activities: [{ id: activityId, name: 'Arhivare', document_requirements: [
      { id: docId, name: 'Proces-verbal', requirement_type: 'obligatoriu', attachments: [] },
    ] }],
  })
  const result = plan(body)
  assert.equal(result.phaseInserts[0].row.id, phaseId)
  assert.equal(result.activityInserts[0].row.id, activityId)
  assert.equal(result.activityInserts[0].row.template_phase_id, phaseId)
  assert.equal(result.docInserts[0].row.id, docId)
  assert.equal(result.docInserts[0].row.template_activity_id, activityId)
})

test('un UUID care există deja în afara arborelui (scos sau străin) e refuzat cu cod', () => {
  const body = input()
  body.phases.push({ id: ids.foreign, name: 'Fază ștearsă între timp', project_status_id: 's1', activities: [] })
  const result = planTemplateSave(current, body, [], () => id(200), new Set([ids.foreign]))
  assert.equal(result.ok, false)
  assert.equal(result.code, TEMPLATE_ITEM_GONE)
  assert.equal(result.error, 'Un element a fost șters între timp. Reîncarcă șablonul.')
})

test('duplicarea dintr-un element inserat în aceeași cerere: sursa e cea nouă, cu numele din cerere', () => {
  const body = input()
  const original = id(310), copy = id(311)
  body.phases[1].activities.push(
    { id: original, name: 'Nouă', document_requirements: [] },
    {
      id: copy, name: 'Nouă (copie)', document_requirements: [],
      duplication: { source_kind: 'persistent', source_entity_type: 'template_activity', source_id: original, source_name: 'Nouă' },
    },
  )
  const result = plan(body)
  assert.deepEqual(result.activityInserts[1].duplication, {
    source_kind: 'persistent', source_entity_type: 'template_activity', source_id: original, source_name: 'Nouă',
  })
})

test('sursa unei duplicări care n-a ajuns niciodată pe server rămâne locală', () => {
  const body = input()
  body.phases[1].activities.push({
    id: id(320), name: 'Copie', document_requirements: [],
    duplication: { source_kind: 'persistent', source_entity_type: 'template_activity', source_id: id(321), source_name: 'Ștearsă' },
  })
  assert.deepEqual(plan(body).activityInserts[0].duplication, {
    source_kind: 'local', source_entity_type: 'template_activity', source_id: null, source_name: 'Ștearsă',
  })
})

test('id-urile non-UUID merg ca înainte: primesc un UUID nou pe server', () => {
  const body = input()
  body.phases.push({ id: 'p-vechi', name: 'Fază veche', project_status_id: 's1', activities: [] })
  assert.equal(plan(body).phaseInserts[0].row.id, id(100))
})

test('aceeași cerere, repetată pe arborele rezultat, dă un plan gol', () => {
  const body = input()
  const phaseId = id(330), activityId = id(331), docId = id(332)
  body.phases.push({
    id: phaseId, name: 'Arhivă', project_status_id: 's3',
    activities: [{ id: activityId, name: 'Arhivare', document_requirements: [
      { id: docId, name: 'Proces-verbal', description: null, is_outgoing: false, requirement_type: 'obligatoriu', attachments: [] },
    ] }],
  })
  docsOf(body)[0].name = 'Carte de identitate'
  const first = plan(body)
  // Arborele după aplicarea planului, în forma din `loadTemplateTree`.
  const after = structuredClone(current)
  after.phases[0].activities[0].document_requirements[0].name = 'Carte de identitate'
  after.phases.push({
    ...first.phaseInserts[0].row,
    activities: [{ ...first.activityInserts[0].row, document_requirements: [{ ...first.docInserts[0].row, attachments: [] }] }],
  })
  const again = plan(body, ['pregatire', 'depunere', 'arhiva'], new Set(), after)
  for (const [key, value] of Object.entries(again)) {
    assert.ok(value === null || value.length === 0, `${key} ar trebui să fie gol`)
  }
})

test('idsOutsideTree: doar UUID-urile noi și sursele duplicărilor din afara arborelui', () => {
  const body = input()
  body.phases.push({
    id: id(340), name: 'Nouă', project_status_id: 's1', activities: [{
      id: 'local-vechi', name: 'Veche', document_requirements: [],
      duplication: { source_kind: 'persistent', source_entity_type: 'template_activity', source_id: ids.foreign },
    }],
  })
  body.phases[0].activities[0].document_requirements.push({
    id: id(341), name: 'X', duplication: { source_kind: 'persistent', source_entity_type: 'template_document', source_id: ids.docCi },
  })
  assert.deepEqual(idsOutsideTree(current, body).sort(), [id(340), id(341), ids.foreign].sort())
})

test('scoaterea unei faze scoate doar faza, nu și copiii ei', () => {
  const body = input()
  body.phases.shift()
  const result = plan(body)
  assert.deepEqual(result.phaseRemovals.map(r => r.before.id), [ids.phaseA])
  assert.equal(result.activityRemovals.length, 0)
  assert.equal(result.docRemovals.length, 0)
  assert.deepEqual(result.phaseUpdates.map(u => [u.id, u.update]), [[ids.phaseB, { order_index: 1 }]])
})

test('scoaterea unui document din activitate', () => {
  const body = input()
  docsOf(body).pop()
  assert.deepEqual(plan(body).docRemovals.map(r => [r.before.id, r.parentName, r.grandparentName]), [[ids.docFile, 'Colectare', 'Pregătire']])
})

test('refuză elemente mutate sub alt părinte, id-uri străine sau dublate', () => {
  const moved = input()
  moved.phases[1].activities.push(moved.phases[0].activities.pop())
  assert.match(planError(moved), /nu aparține fazei/)

  // Un element al altui șablon e refuzat: serverul îl găsește în baza de date.
  const foreign = input()
  foreign.phases[0].id = ids.foreign
  assert.match(planError(foreign), /șters între timp/)

  // Un id din arbore, dar pe alt nivel (o activitate trimisă ca fază).
  const wrongLevel = input()
  wrongLevel.phases[1].id = ids.activityA
  wrongLevel.phases[0].activities = []
  assert.match(planError(wrongLevel), /nu aparține acestui șablon/)

  const twice = input()
  twice.phases[1].activities.push({ ...twice.phases[0].activities[0] })
  assert.match(planError(twice), /de două ori/)
})

test('documentul trimis clientului cere fișier și e mereu opțional', () => {
  const body = input()
  docsOf(body)[0].is_outgoing = true
  assert.match(planError(body), /trebuie să aibă un fișier/)

  docsOf(body)[1].is_outgoing = true
  docsOf(body)[0].is_outgoing = false
  const update = plan(body).docUpdates[0].update
  assert.deepEqual(update, { is_outgoing: true })
})

test('faza fără status se salvează, iar statusul existent nu se atinge', () => {
  const unchanged = plan(input())
  assert.deepEqual(unchanged.phaseUpdates, [])

  const added = input()
  added.phases.push({ id: 'loc-p', name: 'Fără status', project_status_id: '', activities: [] })
  const insert = plan(added).phaseInserts.find(item => item.row.name === 'Fără status')
  assert.equal(insert.row.project_status_id, null)
})

test('termenele relative (#152): ancora și zilele se salvează doar când editorul le trimite', () => {
  // Un editor vechi nu trimite cheile: nimic nu se schimbă (testul „fără modificări”).
  const body = input()
  body.deadline_anchor = 'end'
  body.phases[0].activities[0].deadline_offset_days = -30
  docsOf(body)[0].deadline_offset_days = -45
  body.phases[1].activities[0].deadline_offset_days = null
  const result = plan(body)
  assert.deepEqual(result.templateUpdate, { deadline_anchor: 'end' })
  assert.deepEqual(result.activityUpdates.map(u => [u.id, u.update]), [[ids.activityA, { deadline_offset_days: -30 }]])
  assert.deepEqual(result.docUpdates.map(u => [u.id, u.update]), [[ids.docCi, { deadline_offset_days: -45 }]])

  const added = input()
  added.phases[1].activities.push({ id: 'loc-a', name: 'Nouă', deadline_offset_days: 5, document_requirements: [
    { id: 'loc-d', name: 'Act', requirement_type: 'obligatoriu', attachments: [], deadline_offset_days: 7 },
    { id: 'loc-o', name: 'Model', is_outgoing: true, attachments: [attachment], deadline_offset_days: 7 },
  ] })
  const inserted = plan(added)
  assert.equal(inserted.activityInserts[0].row.deadline_offset_days, 5)
  assert.deepEqual(inserted.docInserts.map(d => d.row.deadline_offset_days), [7, null])
})

test('termenele relative greșite sunt refuzate', () => {
  const anchor = input()
  anchor.deadline_anchor = 'mijloc'
  assert.match(planError(anchor), /începutul proiectului sau la data-limită/)
  const offset = input()
  offset.phases[0].activities[0].deadline_offset_days = 2.5
  assert.match(planError(offset), /zile întregi/)
  const big = input()
  docsOf(big)[0].deadline_offset_days = 4000
  assert.match(planError(big), /cel mult 3650/)
})

// `apply_template_save` scrie o listă fixă de coloane și ignoră restul fără
// eroare: o coloană nouă în plan, uitată în SQL, s-ar pierde la salvare.
test('funcția SQL scrie toate coloanele pe care le produce planul', () => {
  const dir = new URL('../supabase/migrations/', import.meta.url)
  const definition = readdirSync(dir).sort()
    .map(file => readFileSync(new URL(file, dir), 'utf8'))
    .filter(sql => /function public\.apply_template_save\(/.test(sql))
    .at(-1)
    .replace(/--.*$/gm, '')
  const section = (from, to) => {
    const start = definition.indexOf(from)
    assert.notEqual(start, -1, from)
    return definition.slice(start, definition.indexOf(to, start))
  }

  const changed = input()
  Object.assign(changed, { name: 'Alt nume', description: 'Altă descriere', deadline_anchor: 'end' })
  Object.assign(changed.phases[0], { name: 'Altă fază', project_status_id: 's9' })
  Object.assign(changed.phases[0].activities[0], { name: 'Altă activitate', default_consultant_id: ids.consultant, deadline_offset_days: -30 })
  Object.assign(docsOf(changed)[0], { name: 'Alt act', description: 'x', is_outgoing: true, attachments: [attachment] })
  Object.assign(docsOf(changed)[1], { name: 'Alt formular', requirement_type: 'obligatoriu', deadline_offset_days: -45, attachments: [] })
  changed.phases.reverse()
  docsOf({ phases: [changed.phases[1]] }).reverse()
  changed.phases[0].activities.unshift({ id: 'loc-a', name: 'Nouă', deadline_offset_days: 5, document_requirements: [
    { id: 'loc-d', name: 'Act nou', requirement_type: 'obligatoriu', attachments: [], deadline_offset_days: 7 },
  ] })
  changed.phases.push({ id: 'loc-p', name: 'Fază nouă', activities: [] })
  const result = plan(changed)

  const updates = [
    ['project_templates', [result.templateUpdate], section("'template_update') = 'object'", 'end if;')],
    ['template_phases', result.phaseUpdates.map(u => u.update), section('update public.template_phases t\n     set name', 'from (select')],
    ['template_activities', result.activityUpdates.map(u => u.update), section('update public.template_activities t\n     set name', 'from (select')],
    ['template_document_requirements', result.docUpdates.map(u => u.update), section('update public.template_document_requirements t\n     set name', 'from (select')],
  ]
  for (const [table, rows, sql] of updates) {
    const columns = new Set(rows.flatMap(row => Object.keys(row)))
    assert.ok(columns.size > 1, `${table}: planul de test nu schimbă nimic`)
    for (const column of columns) assert.match(sql, new RegExp(`\\b${column} = case when`), `${table}.${column} nu e scris la actualizare`)
  }

  const inserts = [
    ['template_phases', result.phaseInserts], ['template_activities', result.activityInserts],
    ['template_document_requirements', result.docInserts],
  ]
  for (const [table, rows] of inserts) {
    assert.ok(rows.length > 0, table)
    const list = section(`insert into public.${table} (`, ')')
    for (const column of Object.keys(rows[0].row)) assert.match(list, new RegExp(`\\b${column}\\b`), `${table}.${column} nu e scris la inserare`)
  }
})
