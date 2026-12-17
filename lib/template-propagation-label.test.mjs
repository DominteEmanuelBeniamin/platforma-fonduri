import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import test from 'node:test'

import * as lifecycle from './project-lifecycle.ts'
import * as templateDeadlines from './template-deadlines.ts'
import * as templateTree from './template-tree.ts'

// Eticheta „Modificări neaplicate în proiecte”: o aprinde doar o schimbare a
// șablonului și o țin aprinsă doar proiectele în lucru (PR #151).
const typescript = createRequire(import.meta.url)('typescript')

function loadTsModule(file, stubs = {}) {
  const { outputText } = typescript.transpileModule(readFileSync(resolve(file), 'utf8'), {
    compilerOptions: { module: typescript.ModuleKind.CommonJS, target: typescript.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  })
  const loaded = { exports: {} }
  const strictRequire = (request) => {
    if (Object.hasOwn(stubs, request)) return stubs[request]
    throw new Error(`unexpected module in route test: ${request}`)
  }
  new Function('require', 'module', 'exports', outputText)(strictRequire, loaded, loaded.exports)
  return loaded.exports
}

const MARKED = '2026-12-15T08:00:00.000Z'
const ACTIVE = { lifecycle_status: 'active' }
const CLOSED = { lifecycle_status: 'completed' }
const NextResponse = { json: (body, init) => Response.json(body, init) }

async function listTemplates(templates, role = 'admin') {
  const selects = []
  const route = loadTsModule('app/api/admin/templates/route.ts', {
    'next/server': { NextResponse },
    // Lista nu are voie să mai facă nicio cerere în plus față de arbore,
    // oricâte proiecte ar avea șabloanele.
    '@supabase/supabase-js': { createClient: () => ({ from(table) { throw new Error(`cerere în plus: ${table}`) } }) },
    '@/app/api/_utils/auth': { canReadTemplate: () => true, requireProfile: async () => ({ ok: true, profile: { id: 'u', role } }) },
    '@/app/api/_utils/audit': { logAction: async () => {} },
    '@/app/api/_utils/template-tree': {
      loadTemplateTree: async () => null,
      loadTemplateTrees: async (_db, _id, select) => { selects.push(select); return structuredClone(templates) },
    },
    '@/app/api/_utils/template-duplication': { isUuid: () => true },
    '@/app/api/_utils/template-save': {},
    '@/app/api/_utils/template-name': {},
    '@/app/api/_utils/user-lifecycle': {},
    '@/lib/project-lifecycle': lifecycle,
    '@/lib/template-deadlines': templateDeadlines,
  })
  const response = await route.GET({})
  const body = await response.json()
  assert.equal(response.status, 200, JSON.stringify(body))
  assert.equal(selects.length, 1)
  return body.templates
}

const listed = (over) => ({ id: 't', status: 'published', unpropagated_changes_at: null, linked_projects: [ACTIVE], ...over })

test('lista arată eticheta doar când s-a schimbat șablonul, nu și când proiectele diferă', async () => {
  const many = Array.from({ length: 200 }, () => ACTIVE)
  const [unchanged, changed] = await listTemplates([
    listed({ id: 'neschimbat', linked_projects: many }),
    listed({ id: 'schimbat', linked_projects: many, unpropagated_changes_at: MARKED }),
  ])
  assert.equal(unchanged.unpropagated_changes_at, null)
  assert.equal(changed.unpropagated_changes_at, MARKED)
})

test('lista ascunde eticheta fără proiecte în lucru și nu trimite proiectele mai departe', async () => {
  const [unused, onlyClosed, mixed] = await listTemplates([
    listed({ linked_projects: [], unpropagated_changes_at: MARKED }),
    listed({ linked_projects: [CLOSED], unpropagated_changes_at: MARKED }),
    listed({ linked_projects: [CLOSED, ACTIVE], unpropagated_changes_at: MARKED }),
  ])
  assert.equal(unused.unpropagated_changes_at, null)
  assert.equal(onlyClosed.unpropagated_changes_at, null)
  assert.equal(mixed.unpropagated_changes_at, MARKED)
  for (const template of [unused, onlyClosed, mixed]) assert.equal('linked_projects' in template, false)
})

const { needsPropagation } = loadTsModule('app/api/_utils/propagation-preview.ts', { '@/lib/project-lifecycle': lifecycle })
const IN_SYNC = { eligible: true, totals: { phases: 0, activities: 0, document_requests: 0 } }
const WITH_CHANGES = { eligible: true, totals: { phases: 0, activities: 1, document_requests: 0 } }
const BLOCKED = { eligible: false, totals: { phases: 0, activities: 0, document_requests: 0 } }

test('un proiect mai are de primit când are diferențe sau e blocat', () => {
  assert.equal(needsPropagation(IN_SYNC), false)
  assert.equal(needsPropagation(WITH_CHANGES), true)
  assert.equal(needsPropagation(BLOCKED), true)
})

/** `rows`: perechi [proiect, previzualizarea lui]. Întoarce și ce s-a scris. */
async function previewTemplate(rows) {
  const projects = rows.map(([project], index) => ({ id: `p${index}`, title: `P${index}`, ...project }))
  const writes = []
  const admin = {
    from(table) {
      const state = { table, filters: {} }
      const builder = {
        select: () => builder,
        order: () => builder,
        eq(column, value) { state.filters[column] = value; return builder },
        update(payload) { state.payload = payload; writes.push(state); return builder },
        then: (done, fail) => Promise.resolve({ data: state.payload ? [{ id: 't' }] : projects, error: null }).then(done, fail),
      }
      return builder
    },
  }
  const route = loadTsModule('app/api/admin/templates/[templateId]/propagation/preview/route.ts', {
    'next/server': { NextResponse },
    '@supabase/supabase-js': { createClient: () => admin },
    '@/app/api/_utils/auth': { requireAdmin: async () => ({ ok: true, profile: { id: 'u', role: 'admin' } }) },
    '@/app/api/_utils/template-tree': {
      loadTemplateTree: async () => ({ id: 't', name: 'T', status: 'published', unpropagated_changes_at: MARKED, phases: [] }),
    },
    '@/lib/template-tree': templateTree,
    '@/lib/project-lifecycle': lifecycle,
    '@/app/api/_utils/propagation-preview': {
      needsPropagation,
      buildProjectPreview: async (_db, project) => ({ project_id: project.id, ...rows[Number(project.id.slice(1))][1] }),
    },
  })
  const response = await route.POST({}, { params: Promise.resolve({ templateId: 't' }) })
  assert.equal(response.status, 200)
  return { body: await response.json(), writes }
}

test('un proiect încheiat care diferă nu ține eticheta aprinsă, dar rămâne în previzualizare', async () => {
  const { body, writes } = await previewTemplate([[ACTIVE, IN_SYNC], [CLOSED, BLOCKED]])
  assert.equal(body.cleared, true)
  assert.deepEqual(body.ineligible.map(project => project.project_id), ['p1'])
  assert.deepEqual(writes.map(write => write.payload), [{ unpropagated_changes_at: null }])
  // Doar marcajul citit la început: o schimbare făcută între timp rămâne semnalată.
  assert.equal(writes[0].filters.unpropagated_changes_at, MARKED)
})

test('un proiect în lucru cu diferențe sau blocat ține eticheta aprinsă', async () => {
  for (const preview of [WITH_CHANGES, BLOCKED]) {
    const { body, writes } = await previewTemplate([[ACTIVE, IN_SYNC], [ACTIVE, preview]])
    assert.equal(body.cleared, false)
    assert.deepEqual(writes, [])
  }
})
