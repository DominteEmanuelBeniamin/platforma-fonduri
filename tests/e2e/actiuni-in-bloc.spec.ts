import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { finalizeLocalFixture } from '../../scripts/local-account-fixtures.mjs'
import { test, expect, type Browser, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { e2eEnv, requireE2EConfig, serviceClient, setLocalFixturePassword } from './helpers/project-state'

/**
 * Acțiunile în bloc din tabelul proiectului și termenele relative din șabloane
 * (#152), pe serverul real: API-ul `POST /api/projects/[id]/bulk`, baza de date,
 * auditul, emailurile (serverul Resend de test) și câteva fluxuri în interfață.
 * Fiecare test bifează un caz din §11 al issue-ului.
 *
 * Suita își face proiectele și șabloanele, cu un sufix unic, și le șterge la
 * final. Conturile de consultant sunt fixe și se refolosesc: auditul e
 * append-only, deci un cont care a acționat nu se mai poate șterge.
 *
 * Aplicația trebuie pornită cu RESEND_API_KEY fals și RESEND_BASE_URL spre
 * tests/e2e/helpers/resend-mock.mjs; E2E_RESEND_LOG arată spre jurnalul lui.
 */

const ENV = e2eEnv()
const CONFIG = requireE2EConfig(ENV)
const ADMIN_LOGIN = {
  email: ENV.E2E_ADMIN_EMAIL || CONFIG.staffEmail,
  password: ENV.E2E_ADMIN_PASSWORD || CONFIG.staffPassword,
}
const STAMP = Date.now().toString(36)
const PASSWORD = `Bloc-${STAMP}-2026!`
const RESEND_LOG = process.env.E2E_RESEND_LOG

test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Person = { id: string; email: string; token: string; label: string }
type Ref = { kind: 'phase' | 'activity' | 'request'; id: string }

const service = serviceClient() as SupabaseClient
const created = { projects: new Set<string>(), templates: new Set<string>() }
const testAccounts = new Set<string>()
let admin: Person
let senior: Person // senior membru (supervizor)
let junior: Person // junior membru
let second: Person // al doilea senior membru
let leaving: Person // membru dezactivat în timpul unui test
let outsider: Person // senior, dar nu e membru
let client: Person
let clientId = ''
let statusId = ''

// ─── Ajutoare ────────────────────────────────────────────────────────────────

async function call(who: Person | null, method: string, url: string, body?: unknown) {
  const res = await fetch(`${CONFIG.baseUrl}${url}`, {
    method,
    headers: {
      ...(who ? { Authorization: `Bearer ${who.token}` } : {}),
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const json = await res.json().catch(() => null) as Json | null
  return { status: res.status, json: json ?? {} }
}

async function must(who: Person, method: string, url: string, body?: unknown) {
  const res = await call(who, method, url, body)
  expect(res.status, `${method} ${url}: ${JSON.stringify(res.json).slice(0, 300)}`).toBeLessThan(300)
  return res.json
}

function expectStatus(res: { status: number; json: Json }, status: number, what: string) {
  expect.soft(res.status, `${what}: ${JSON.stringify(res.json).slice(0, 400)}`).toBe(status)
}

const bulk = (who: Person, projectId: string, body: Json) => call(who, 'POST', `/api/projects/${projectId}/bulk`, body)

async function signIn(email: string, password: string) {
  const anon = createClient(CONFIG.supabaseUrl, CONFIG.anonKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const { data, error } = await anon.auth.signInWithPassword({ email, password })
  if (error || !data.session) throw new Error(`Autentificare ${email}: ${error?.message}`)
  return data.session.access_token
}

async function makeConsultant(tag: string, level: 'junior' | 'senior'): Promise<Person> {
  const email = `bloc.${tag}@test.local`
  const name = `Test bloc — ${tag}`
  let id: string | undefined
  const { data, error } = await service.auth.admin.createUser({ email, password: PASSWORD, email_confirm: true })
  if (data?.user) {
    id = data.user.id
  } else {
    const { data: existing } = await service.from('profiles').select('id').eq('email', email).maybeSingle()
    if (!existing) throw new Error(`Nu am putut crea ${email}: ${error?.message}`)
    id = existing.id
    setLocalFixturePassword(existing.id, PASSWORD)
  }
  testAccounts.add(id!)
  await finalizeLocalFixture(service, id!, { role: 'consultant', consultant_level: level, full_name: name })
  return { id: id!, email, label: `${level} ${tag}`, token: await signIn(email, PASSWORD) }
}

/** Ziua de azi în România, plus `days`, ca `YYYY-MM-DD`. */
function day(days = 0) {
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Bucharest', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date())
  const [y, m, d] = today.split('-').map(Number)
  const date = new Date(Date.UTC(y, m - 1, d + days))
  return date.toISOString().slice(0, 10)
}

/** Ziua unui `timestamptz` citit din bază (scris ca miezul nopții UTC). */
const dayOf = (value: string | null | undefined) => value ? new Date(value).toISOString().slice(0, 10) : null

/** Proiect nou: seniorul e supervizor; juniorul, al doilea senior și cel care pleacă sunt membri. */
async function createProject(title: string) {
  const json = await must(admin, 'POST', '/api/projects', { title: `Bloc ${STAMP} — ${title}`, client_id: clientId, supervisor_ids: [senior.id] })
  const id = json.project.id as string
  created.projects.add(id)
  for (const person of [junior, second, leaving]) {
    await must(admin, 'POST', `/api/projects/${id}/members`, { consultant_id: person.id })
  }
  return id
}

async function addPhase(projectId: string, name: string) {
  return (await must(admin, 'POST', `/api/projects/${projectId}/phases`, { name })).phase.id as string
}

let order = 0
/** Direct în bază: starea exactă a rândului, fără emailuri de atribuire. */
async function addActivity(phaseId: string, name: string, fields: Json = {}) {
  const id = randomUUID()
  const { error } = await service.from('project_activities').insert({
    id, phase_id: phaseId, name, order_index: ++order, status: 'pending', visibility: 'draft', ...fields,
  })
  if (error) throw new Error(`Activitatea ${name}: ${error.message}`)
  return id
}

async function addRequest(projectId: string, activityId: string | null, name: string, fields: Json = {}) {
  const id = randomUUID()
  const { error } = await service.from('document_requirements').insert({
    id, project_id: projectId, activity_id: activityId, name, order_index: ++order,
    requirement_type: 'obligatoriu', is_mandatory: true, status: 'pending', visibility: 'draft', created_by: admin.id, ...fields,
  })
  if (error) throw new Error(`Cererea ${name}: ${error.message}`)
  return id
}

async function row(table: 'project_activities' | 'document_requirements' | 'project_phases', id: string) {
  const { data, error } = await service.from(table).select('*').eq('id', id).single()
  if (error) throw new Error(`${table} ${id}: ${error.message}`)
  return data as Json
}

async function auditFor(entityIds: string[]) {
  const { data, error } = await service.from('audit_logs')
    .select('entity_id, action_type, new_values, old_values')
    .in('entity_id', entityIds)
  if (error) throw new Error(`Audit: ${error.message}`)
  return (data ?? []) as Json[]
}

const resultOf = (res: { json: Json }, id: string) => (res.json.results as Json[] | undefined)?.find(item => item.id === id)

/** Valorile pentru „Anulează”, ca în interfață (lib/bulk-messages.ts). */
function restoreValues(results: Json[]): Json[] {
  return results.flatMap((item): Json[] => {
    if (item.outcome !== 'changed' || !item.before || !item.after) return []
    if ('deadline_at' in item.after) return [{ kind: item.kind, id: item.id, deadline_at: item.before.deadline_at ?? null, expected: item.after.deadline_at ?? null }]
    if ('assigned_to' in item.after) return [{ kind: item.kind, id: item.id, assigned_to: item.before.assigned_to ?? null, expected: item.after.assigned_to ?? null }]
    return []
  })
}

function emails(): Json[] {
  if (!RESEND_LOG || !fs.existsSync(RESEND_LOG)) return []
  return fs.readFileSync(RESEND_LOG, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line))
}

async function login(browser: Browser, email: string, password: string, options: Parameters<Browser['newContext']>[0] = {}) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, ...options })
  const page = await context.newPage()
  await page.goto('/login')
  await page.fill('input[type=email]', email)
  await page.fill('input[type=password]', password)
  await page.click('button[type=submit]')
  await page.waitForURL(url => !url.pathname.startsWith('/login'), { timeout: 30_000 })
  return { context, page }
}

async function openTable(page: Page, projectId: string) {
  await page.goto(`/projects/${projectId}`)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible({ timeout: 30_000 })
}

// ─── Pregătire și curățenie ──────────────────────────────────────────────────

test.beforeAll(async () => {
  expect(service, 'Clientul service E2E lipsește').toBeTruthy()
  const { data: adminProfile } = await service.from('profiles').select('id, email, role').eq('email', ADMIN_LOGIN.email).single()
  if (adminProfile?.role !== 'admin') throw new Error('E2E_ADMIN_EMAIL trebuie să fie un cont de admin')
  admin = { id: adminProfile.id, email: adminProfile.email, label: 'admin', token: await signIn(ADMIN_LOGIN.email, ADMIN_LOGIN.password) }

  const { data: clientProfile } = await service.from('profiles').select('id, email, role').eq('email', CONFIG.clientEmail).single()
  const { data: status } = await service.from('project_statuses').select('id').order('id').limit(1).single()
  if (clientProfile?.role !== 'client' || !status) throw new Error('Baza E2E nu are clientul sau statusurile așteptate')
  clientId = clientProfile.id
  statusId = status.id
  client = { id: clientId, email: clientProfile.email, label: 'client', token: await signIn(CONFIG.clientEmail, CONFIG.clientPassword) }

  senior = await makeConsultant('senior', 'senior')
  junior = await makeConsultant('junior', 'junior')
  second = await makeConsultant('doi', 'senior')
  leaving = await makeConsultant('pleaca', 'senior')
  outsider = await makeConsultant('nemembru', 'senior')
})

test.afterAll(async () => {
  if (!service) return
  const leftovers: string[] = []
  for (const id of created.projects) {
    const { error } = await service.from('projects').delete().eq('id', id)
    if (error) leftovers.push(`proiect ${id}: ${error.message}`)
  }
  for (const id of created.templates) {
    const { error } = await service.from('project_templates').delete().eq('id', id)
    if (error) leftovers.push(`șablon ${id}: ${error.message}`)
  }
  for (const id of testAccounts) {
    await service.from('profiles').update({ consultant_level: 'junior', is_active: false }).eq('id', id)
  }
  if (leftovers.length) console.log(`Curățenie cu resturi:\n${leftovers.join('\n')}`)
})

// ═══ DREPTURI ════════════════════════════════════════════════════════════════

test('§11.13 și §11.12: juniorul membru poate, clientul și nemembrul nu; proiectul încheiat refuză', async () => {
  const projectId = await createProject('drepturi')
  const phaseId = await addPhase(projectId, 'Faza drepturi')
  const activityId = await addActivity(phaseId, 'Activitate drepturi')
  const items: Ref[] = [{ kind: 'activity', id: activityId }]
  const body = { action: 'set_deadline', items, deadline_at: day(20) }

  expectStatus(await bulk(client, projectId, body), 403, 'clientul')
  expectStatus(await bulk(outsider, projectId, body), 403, 'seniorul nemembru')
  expect.soft(dayOf((await row('project_activities', activityId)).deadline_at)).toBeNull()

  const preview = await bulk(junior, projectId, { ...body, dry_run: true })
  expectStatus(preview, 200, 'juniorul simulează')
  expect.soft(preview.json.batch_id).toBeNull()
  expect.soft(dayOf((await row('project_activities', activityId)).deadline_at), 'simularea nu scrie').toBeNull()

  const applied = await bulk(junior, projectId, body)
  expectStatus(applied, 200, 'juniorul aplică')
  expect.soft(applied.json.batch_id).toBeTruthy()
  expect.soft(dayOf((await row('project_activities', activityId)).deadline_at)).toBe(day(20))

  await must(admin, 'POST', `/api/projects/${projectId}/close`)
  const closed = await bulk(admin, projectId, { ...body, deadline_at: day(25) })
  expectStatus(closed, 409, 'proiectul încheiat')
  expect.soft(dayOf((await row('project_activities', activityId)).deadline_at), 'nimic scris pe proiectul încheiat').toBe(day(20))
})

test('Elemente din alt proiect, 501 elemente, lot de 500 sub 3 s (§11.11)', async () => {
  const projectId = await createProject('limite')
  const otherId = await createProject('alt proiect')
  const phaseId = await addPhase(projectId, 'Faza limite')
  const activityId = await addActivity(phaseId, 'Activitate limite')
  const foreignPhase = await addPhase(otherId, 'Faza străină')
  const foreignActivity = await addActivity(foreignPhase, 'Activitate străină')

  const mixed = await bulk(admin, projectId, {
    action: 'set_deadline', deadline_at: day(15),
    items: [{ kind: 'activity', id: activityId }, { kind: 'activity', id: foreignActivity }],
  })
  expectStatus(mixed, 404, 'un element din alt proiect')
  expect.soft(dayOf((await row('project_activities', activityId)).deadline_at), 'nimic scris când un element lipsește').toBeNull()
  expect.soft(dayOf((await row('project_activities', foreignActivity)).deadline_at)).toBeNull()

  // 500 de cereri, direct în bază.
  const ids = Array.from({ length: 500 }, () => randomUUID())
  const { error } = await service.from('document_requirements').insert(ids.map((id, index) => ({
    id, project_id: projectId, activity_id: activityId, name: `Cerere ${index + 1}`, order_index: index + 1,
    requirement_type: 'obligatoriu', is_mandatory: true, status: 'pending', visibility: 'draft', created_by: admin.id,
  })))
  if (error) throw new Error(`500 de cereri: ${error.message}`)
  const items = ids.map(id => ({ kind: 'request', id }))

  const tooMany = await bulk(admin, projectId, { action: 'set_deadline', deadline_at: day(15), items: [...items, { kind: 'activity', id: activityId }] })
  expectStatus(tooMany, 400, '501 elemente')
  expect.soft(tooMany.json.message).toBe('Cel mult 500 de elemente deodată.')

  const started = Date.now()
  const five = await bulk(admin, projectId, { action: 'set_deadline', deadline_at: day(15), items })
  const elapsed = Date.now() - started
  expectStatus(five, 200, '500 de elemente')
  expect.soft(five.json.summary?.changed).toBe(500)
  test.info().annotations.push({ type: 'durată lot 500', description: `${elapsed} ms` })
  console.log(`Durată lot 500: ${elapsed} ms`)
  expect.soft(elapsed, 'lotul de 500 sub 3 s local').toBeLessThan(3000)
  const { count } = await service.from('document_requirements').select('id', { count: 'exact', head: true })
    .eq('project_id', projectId).eq('deadline_at', `${day(15)}T00:00:00+00:00`)
  expect.soft(count).toBe(500)
})

// ═══ TERMEN ═════════════════════════════════════════════════════════════════

test('§11.3: termen pe 2 activități, una finalizată → una schimbată, una sărită', async () => {
  const projectId = await createProject('termen')
  const phaseId = await addPhase(projectId, 'Faza termen')
  const open = await addActivity(phaseId, 'Deschisă')
  const done = await addActivity(phaseId, 'Finalizată', { status: 'completed', completed_at: new Date().toISOString(), deadline_at: day(3) })
  const res = await bulk(admin, projectId, { action: 'set_deadline', deadline_at: day(12), items: [{ kind: 'activity', id: open }, { kind: 'activity', id: done }] })
  expectStatus(res, 200, 'termen în bloc')
  expect.soft(resultOf(res, open)?.outcome).toBe('changed')
  expect.soft(resultOf(res, done)).toMatchObject({ outcome: 'skipped', reason: 'completed' })
  expect.soft(res.json.summary).toMatchObject({ changed: 1, skipped: 1 })
  expect.soft(dayOf((await row('project_activities', done)).deadline_at)).toBe(day(3))

  // Auditul: o intrare per element schimbat, cu batch_id-ul lotului (D6).
  const audit = await auditFor([open, done])
  expect.soft(audit.filter(entry => entry.new_values?.batch_id === res.json.batch_id).map(entry => entry.entity_id)).toEqual([open])
})

test('§11.4: „Mută cu −10 zile” sare peste ce ar ajunge în trecut', async () => {
  const projectId = await createProject('mutare')
  const phaseId = await addPhase(projectId, 'Faza mutare')
  const near = await addActivity(phaseId, 'Aproape', { deadline_at: day(5) })
  const far = await addActivity(phaseId, 'Departe', { deadline_at: day(30) })
  const none = await addActivity(phaseId, 'Fără termen')
  const res = await bulk(admin, projectId, {
    action: 'shift_deadline', days: -10, weekend: 'keep',
    items: [near, far, none].map(id => ({ kind: 'activity', id })),
  })
  expectStatus(res, 200, 'mutare cu −10')
  expect.soft(resultOf(res, near)).toMatchObject({ outcome: 'skipped', reason: 'past_date' })
  expect.soft(resultOf(res, none)).toMatchObject({ outcome: 'skipped', reason: 'no_deadline' })
  expect.soft(resultOf(res, far)?.outcome).toBe('changed')
  expect.soft(dayOf((await row('project_activities', near)).deadline_at)).toBe(day(5))
  expect.soft(dayOf((await row('project_activities', far)).deadline_at)).toBe(day(20))
})

test('§11.5: „Anulează” lasă neatins ce a schimbat altcineva între timp', async () => {
  const projectId = await createProject('anulare')
  const phaseId = await addPhase(projectId, 'Faza anulare')
  const a = await addActivity(phaseId, 'Prima', { deadline_at: day(8) })
  const b = await addActivity(phaseId, 'A doua')
  const set = await bulk(admin, projectId, { action: 'set_deadline', deadline_at: day(14), items: [a, b].map(id => ({ kind: 'activity', id })) })
  expectStatus(set, 200, 'termen în bloc')

  // Altcineva schimbă termenul primei activități, prin ruta pentru un singur element.
  await must(second, 'PATCH', `/api/projects/${projectId}/phases/${phaseId}/activities/${a}`, { deadline_at: day(21) })

  const undo = await bulk(admin, projectId, { action: 'restore', items: [a, b].map(id => ({ kind: 'activity', id })), values: restoreValues(set.json.results) })
  expectStatus(undo, 200, '„Anulează”')
  expect.soft(resultOf(undo, a)).toMatchObject({ outcome: 'skipped', reason: 'changed_since' })
  expect.soft(resultOf(undo, b)?.outcome).toBe('changed')
  expect.soft(dayOf((await row('project_activities', a)).deadline_at), 'rămâne cum l-a pus celălalt').toBe(day(21))
  expect.soft(dayOf((await row('project_activities', b)).deadline_at), 'revine la gol').toBeNull()
})

// ═══ RESPONSABIL ════════════════════════════════════════════════════════════

test('§11.6: responsabil dezactivat între timp → 409, nimic scris', async () => {
  const projectId = await createProject('dezactivat')
  const phaseId = await addPhase(projectId, 'Faza dezactivat')
  const a = await addActivity(phaseId, 'Prima')
  const b = await addActivity(phaseId, 'A doua')
  const items = [a, b].map(id => ({ kind: 'activity', id }))
  const preview = await bulk(admin, projectId, { action: 'assign', assigned_to: leaving.id, items, dry_run: true })
  expectStatus(preview, 200, 'simularea cu omul încă activ')

  await service.from('profiles').update({ is_active: false }).eq('id', leaving.id)
  try {
    const res = await bulk(admin, projectId, { action: 'assign', assigned_to: leaving.id, items })
    expectStatus(res, 409, 'atribuire către un cont dezactivat')
    expect.soft(res.json.message).toBe('Alege un consultant activ pentru o atribuire nouă.')
    expect.soft((await row('project_activities', a)).assigned_to).toBeNull()
    expect.soft((await row('project_activities', b)).assigned_to).toBeNull()
  } finally {
    await finalizeLocalFixture(service, leaving.id, { role: 'consultant', consultant_level: 'senior', full_name: 'Test bloc — pleaca' })
  }
})

test('§11.7: „Fără responsabil” lasă neatinse elementele publicate', async () => {
  const projectId = await createProject('fara responsabil')
  const phaseId = await addPhase(projectId, 'Faza golire')
  await service.from('project_phases').update({ visibility: 'published' }).eq('id', phaseId)
  const published = await addActivity(phaseId, 'Publicată', { visibility: 'published', assigned_to: second.id, deadline_at: day(9) })
  const draft = await addActivity(phaseId, 'În pregătire', { assigned_to: second.id })
  const res = await bulk(admin, projectId, { action: 'assign', assigned_to: null, items: [published, draft].map(id => ({ kind: 'activity', id })) })
  expectStatus(res, 200, 'golirea responsabilului')
  expect.soft(resultOf(res, published)).toMatchObject({ outcome: 'blocked', reason: 'would_clear_published' })
  expect.soft(resultOf(res, draft)?.outcome).toBe('changed')
  expect.soft((await row('project_activities', published)).assigned_to).toBe(second.id)
  expect.soft((await row('project_activities', draft)).assigned_to).toBeNull()
})

test('§11.15: 8 activități la 2 oameni → exact 2 emailuri, fiecare cu lista lui', async () => {
  test.skip(!RESEND_LOG, 'E2E_RESEND_LOG lipsește: serverul Resend de test nu rulează')
  const projectId = await createProject('emailuri')
  const phaseId = await addPhase(projectId, 'Faza emailuri')
  const first = await Promise.all([1, 2, 3, 4].map(n => addActivity(phaseId, `Lot A ${n}`)))
  const other = await Promise.all([1, 2, 3, 4].map(n => addActivity(phaseId, `Lot B ${n}`)))
  const before = emails().length
  const toSecond = await bulk(admin, projectId, { action: 'assign', assigned_to: second.id, items: first.map(id => ({ kind: 'activity', id })) })
  const toJunior = await bulk(admin, projectId, { action: 'assign', assigned_to: junior.id, items: other.map(id => ({ kind: 'activity', id })) })
  expectStatus(toSecond, 200, 'atribuire A')
  expectStatus(toJunior, 200, 'atribuire B')
  await expect.poll(() => emails().length - before, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
  const sent = emails().slice(before).filter(entry => entry.path?.startsWith('/emails'))
  const bulkSent = sent.filter(entry => String(entry.idempotencyKey ?? '').startsWith('bulk-assign:'))
  expect.soft(sent.length, 'niciun alt email în afară de cele două').toBe(2)
  expect.soft(bulkSent.map(entry => entry.idempotencyKey).sort()).toEqual([
    `bulk-assign:${toJunior.json.batch_id}:${junior.id}`,
    `bulk-assign:${toSecond.json.batch_id}:${second.id}`,
  ].sort())
  const toSecondEmail = bulkSent.find(entry => entry.idempotencyKey.endsWith(second.id))
  const html = JSON.stringify(toSecondEmail?.body ?? {})
  for (const n of [1, 2, 3, 4]) expect.soft(html).toContain(`Lot A ${n}`)
  expect.soft(html).not.toContain('Lot B 1')
})

// ═══ PUBLICARE ══════════════════════════════════════════════════════════════

test('§11.8, §11.9, §11.14: ce nu se poate publica, cu motivul; documentele de trimis trec', async () => {
  const projectId = await createProject('publicare')
  await service.from('projects').update({ general_consultant_id: outsider.id }).eq('id', projectId)
  const phaseId = await addPhase(projectId, 'Faza publicare')
  const general = await addRequest(projectId, null, 'Cerere generală fără termen')
  const orphanActivity = await addActivity(phaseId, 'Activitate fără responsabil', { deadline_at: day(10) })
  const childRequest = await addRequest(projectId, orphanActivity, 'Cerere sub activitate în pregătire', { deadline_at: day(10), assigned_to: second.id })
  const readyActivity = await addActivity(phaseId, 'Activitate gata', { deadline_at: day(10), assigned_to: second.id })
  const outgoing = await addRequest(projectId, readyActivity, 'Document de trimis', { is_outgoing: true, requirement_type: 'optional', is_mandatory: false })

  const items: Ref[] = [
    { kind: 'request', id: general },
    { kind: 'request', id: childRequest },
    { kind: 'activity', id: readyActivity },
    { kind: 'request', id: outgoing },
  ]
  const preview = await bulk(admin, projectId, { action: 'publish', items, dry_run: true })
  expectStatus(preview, 200, 'previzualizarea publicării')
  expect.soft(resultOf(preview, general)?.outcome).toBe('blocked')
  expect.soft(resultOf(preview, general)?.blockers).toContain('deadline')
  expect.soft(resultOf(preview, childRequest)).toMatchObject({ outcome: 'blocked', reason: 'parent_blocked' })
  expect.soft(resultOf(preview, orphanActivity)).toMatchObject({ outcome: 'blocked', blockers: ['assignee'] })
  expect.soft(resultOf(preview, outgoing)?.outcome).toBe('changed')
  expect.soft(resultOf(preview, readyActivity)?.outcome).toBe('changed')
  expect.soft(resultOf(preview, phaseId), 'faza vine ca părinte').toMatchObject({ outcome: 'changed', added_as_parent: true })

  // Fără `expect`, publicarea nu se aplică.
  expectStatus(await bulk(admin, projectId, { action: 'publish', items }), 400, 'publicare fără previzualizare')

  const expected = (preview.json.results as Json[]).filter(item => item.outcome === 'changed').map(item => ({ kind: item.kind, id: item.id }))
  const applied = await bulk(admin, projectId, { action: 'publish', items, expect: expected })
  expectStatus(applied, 200, 'publicarea')
  expect.soft((await row('document_requirements', outgoing)).visibility).toBe('published')
  expect.soft((await row('project_phases', phaseId)).visibility).toBe('published')
  expect.soft((await row('document_requirements', general)).visibility).toBe('draft')
  expect.soft((await row('document_requirements', childRequest)).visibility).toBe('draft')
})

test('§11.10: două taburi publică același lot → al doilea primește 409, un singur audit pe element', async () => {
  const projectId = await createProject('doua taburi')
  const phaseId = await addPhase(projectId, 'Faza taburi')
  const ids = await Promise.all([1, 2, 3].map(n => addActivity(phaseId, `Gata ${n}`, { deadline_at: day(10), assigned_to: second.id })))
  const items = ids.map(id => ({ kind: 'activity', id }))
  const preview = await bulk(admin, projectId, { action: 'publish', items, dry_run: true })
  const expected = (preview.json.results as Json[]).filter(item => item.outcome === 'changed').map(item => ({ kind: item.kind, id: item.id }))
  expect.soft(expected).toHaveLength(4) // 3 activități + faza
  const [one, two] = await Promise.all([
    bulk(admin, projectId, { action: 'publish', items, expect: expected }),
    bulk(senior, projectId, { action: 'publish', items, expect: expected }),
  ])
  const statuses = [one.status, two.status].sort()
  expect.soft(statuses, `${JSON.stringify(one.json).slice(0, 200)} / ${JSON.stringify(two.json).slice(0, 200)}`).toEqual([200, 409])
  const audit = (await auditFor([...ids, phaseId])).filter(entry => entry.action_type === 'publish')
  for (const id of [...ids, phaseId]) {
    expect.soft(audit.filter(entry => entry.entity_id === id), `un singur audit de publicare pentru ${id}`).toHaveLength(1)
  }
})

// ═══ ȘABLOANE (faza 3) ══════════════════════════════════════════════════════

function relativeTemplate(name: string) {
  return {
    name,
    slug: `bloc-${STAMP}-${Math.random().toString(36).slice(2, 7)}`,
    description: 'Șablon creat de suita acțiunilor în bloc',
    deadline_anchor: 'end',
    phases: [{
      id: 'p0', name: 'Pregătire', project_status_id: statusId,
      activities: [
        { id: 'p0a0', name: 'Cu 5 zile înainte', deadline_offset_days: -5, document_requirements: [
          { id: 'p0a0d0', name: 'Cu 20 de zile înainte', requirement_type: 'obligatoriu', attachments: [], deadline_offset_days: -20 },
          { id: 'p0a0d1', name: 'Fără termen', requirement_type: 'obligatoriu', attachments: [] },
        ] },
        { id: 'p0a1', name: 'Fără termen relativ', document_requirements: [] },
      ],
    }],
  }
}

test('§11.18 și faza 3: termenele relative la import; fără dată, ca azi; duplicarea și salvarea le păstrează', async () => {
  const createdTemplate = (await must(admin, 'POST', '/api/admin/templates', relativeTemplate(`Bloc ${STAMP} — termene relative`))).template
  created.templates.add(createdTemplate.id)
  expect.soft(createdTemplate.deadline_anchor).toBe('end')
  await must(admin, 'PATCH', `/api/admin/templates/${createdTemplate.id}`, { status: 'published' })

  const tree = (await must(admin, 'GET', '/api/admin/templates')).templates.find((t: Json) => t.id === createdTemplate.id)
  const [activityWithOffset] = tree.phases[0].activities
  expect.soft(activityWithOffset.deadline_offset_days).toBe(-5)
  expect.soft(activityWithOffset.document_requirements.map((d: Json) => d.deadline_offset_days)).toEqual([-20, null])

  // Cu data-limită peste 10 zile: activitatea are termen, cererea de −20 nu.
  const withDate = await createProject('import cu dată')
  const imported = await must(admin, 'POST', `/api/projects/${withDate}/import-template`, {
    template_id: createdTemplate.id, deadline_reference: day(10), deadline_weekend: 'keep',
  })
  expect.soft(imported.deadlines_set).toBe(1)
  expect.soft(imported.deadlines_skipped).toEqual([
    { kind: 'request', template_id: activityWithOffset.document_requirements[0].id, name: 'Cu 20 de zile înainte', would_be: day(-10) },
  ])
  const { data: activities } = await service.from('project_activities')
    .select('name, deadline_at, phase:phase_id!inner(project_id)').eq('phase.project_id', withDate)
  const byName = new Map((activities ?? []).map((a: Json) => [a.name, dayOf(a.deadline_at)]))
  expect.soft(byName.get('Cu 5 zile înainte')).toBe(day(5))
  expect.soft(byName.get('Fără termen relativ')).toBeNull()
  const { data: requests } = await service.from('document_requirements').select('name, deadline_at').eq('project_id', withDate)
  expect.soft((requests ?? []).every((r: Json) => r.deadline_at === null), 'cererile rămân fără termen').toBe(true)

  // Fără dată: nimic nu primește termen, ca înainte.
  const withoutDate = await createProject('import fără dată')
  const plain = await must(admin, 'POST', `/api/projects/${withoutDate}/import-template`, { template_id: createdTemplate.id })
  expect.soft(plain.deadlines_set).toBe(0)
  expect.soft(plain.deadlines_skipped).toEqual([])
  const { data: plainActivities } = await service.from('project_activities')
    .select('deadline_at, phase:phase_id!inner(project_id)').eq('phase.project_id', withoutDate)
  expect.soft((plainActivities ?? []).every((a: Json) => a.deadline_at === null)).toBe(true)

  // O dată greșită e refuzată înainte de orice scriere.
  const wrong = await createProject('import dată greșită')
  expectStatus(await call(admin, 'POST', `/api/projects/${wrong}/import-template`, { template_id: createdTemplate.id, deadline_reference: '2027-02-30' }), 400, 'dată inexistentă')

  // Duplicarea păstrează ancora și zilele.
  const copy = await must(admin, 'POST', `/api/admin/templates/${createdTemplate.id}/duplicate`)
  const copyId = (copy.template ?? copy).id as string
  created.templates.add(copyId)
  const copyTree = (await must(admin, 'GET', '/api/admin/templates')).templates.find((t: Json) => t.id === copyId)
  expect.soft(copyTree.deadline_anchor).toBe('end')
  expect.soft(copyTree.phases[0].activities.map((a: Json) => a.deadline_offset_days)).toEqual([-5, null])
  expect.soft(copyTree.phases[0].activities[0].document_requirements.map((d: Json) => d.deadline_offset_days)).toEqual([-20, null])

  // Un editor vechi, fără chei, nu șterge nimic; unul nou schimbă exact ce trimite.
  // Salvarea cere versiunea de la care a pornit editorul (#150).
  const editorTree = (keys: boolean, version: number) => ({
    base_version: version,
    name: copyTree.name,
    description: copyTree.description,
    ...(keys ? { deadline_anchor: 'start' } : {}),
    phases: copyTree.phases.map((phase: Json) => ({
      id: phase.id, name: phase.name, project_status_id: phase.project_status_id,
      activities: phase.activities.map((activity: Json) => ({
        id: activity.id, name: activity.name, default_consultant_id: activity.default_consultant_id,
        ...(keys ? { deadline_offset_days: activity.deadline_offset_days === null ? null : 7 } : {}),
        document_requirements: activity.document_requirements.map((doc: Json) => ({
          id: doc.id, name: doc.name, description: doc.description, is_outgoing: doc.is_outgoing,
          requirement_type: doc.requirement_type, attachments: doc.attachments,
        })),
      })),
    })),
  })
  const kept = (await must(admin, 'PUT', `/api/admin/templates/${copyId}/tree`, editorTree(false, copyTree.tree_version))).template
  expect.soft(kept.deadline_anchor).toBe('end')
  expect.soft(kept.phases[0].activities[0].deadline_offset_days).toBe(-5)
  const changed = (await must(admin, 'PUT', `/api/admin/templates/${copyId}/tree`, editorTree(true, kept.tree_version))).template
  expect.soft(changed.deadline_anchor).toBe('start')
  expect.soft(changed.phases[0].activities[0].deadline_offset_days).toBe(7)
  expect.soft(changed.phases[0].activities[0].document_requirements[0].deadline_offset_days, 'cererea fără cheie își păstrează zilele').toBe(-20)
})

// ═══ INTERFAȚA ══════════════════════════════════════════════════════════════

test('Interfața: bifezi, pui termen din bară, „Anulează” îl scoate; Esc golește (§11.17)', async ({ browser }) => {
  const projectId = await createProject('interfata')
  const phaseId = await addPhase(projectId, 'Faza interfață')
  const a = await addActivity(phaseId, 'Prima activitate')
  const b = await addActivity(phaseId, 'A doua activitate')
  await addActivity(phaseId, 'A treia activitate')
  const { context, page } = await login(browser, ADMIN_LOGIN.email, ADMIN_LOGIN.password)
  try {
    await openTable(page, projectId)
    await page.getByRole('checkbox', { name: 'Selectează activitatea Prima activitate' }).check()
    await page.getByRole('checkbox', { name: 'Selectează activitatea A doua activitate' }).check()
    const bar = page.getByTestId('bara-selectie')
    await expect(bar).toContainText('Selectate: 2')
    // Anunțul pentru cititorul de ecran se schimbă o dată, după o pauză scurtă.
    await expect(page.getByTestId('anunt-selectie')).toHaveText('Selectate: 2')

    await bar.getByRole('button', { name: 'Termen' }).click()
    const panel = page.getByRole('dialog', { name: /Termen pentru/ })
    await panel.getByRole('button', { name: 'Peste o săptămână' }).click()
    await expect(page.getByText(/Am pus termenul/)).toBeVisible()
    await expect.poll(async () => dayOf((await row('project_activities', a)).deadline_at)).toBe(day(7))
    await expect.poll(async () => dayOf((await row('project_activities', b)).deadline_at)).toBe(day(7))

    await page.getByRole('button', { name: 'Anulează' }).click()
    await expect.poll(async () => (await row('project_activities', a)).deadline_at).toBeNull()
    await expect.poll(async () => (await row('project_activities', b)).deadline_at).toBeNull()

    // Selecția rămâne după acțiune (decizia 1); Esc o golește.
    await expect(bar).toContainText('Selectate: 2')
    await page.keyboard.press('Escape')
    await expect(bar).toHaveCount(0)
    await expect(page.getByTestId('anunt-selectie')).toHaveText('Selecția a fost golită.')

    // Shift+clic selectează intervalul din aceeași listă.
    await page.getByRole('checkbox', { name: 'Selectează activitatea Prima activitate' }).check()
    await page.getByRole('checkbox', { name: 'Selectează activitatea A treia activitate' }).click({ modifiers: ['Shift'] })
    await expect(bar).toContainText('Selectate: 3')
    await expect(page.getByRole('checkbox', { name: 'Selectează activitatea A doua activitate' })).toBeChecked()
  } finally {
    await context.close()
  }
})

test('Interfața: fază strânsă, filtru activ și tastatura (§11.1, §11.2)', async ({ browser }) => {
  const projectId = await createProject('faze')
  const phases: string[] = []
  for (const n of [1, 2, 3]) phases.push(await addPhase(projectId, `Faza ${n}`))
  const one = await addActivity(phases[0], 'F1 prima')
  await addActivity(phases[0], 'F1 a doua')
  await service.from('project_phases').update({ visibility: 'published' }).eq('id', phases[1])
  const seen = await addActivity(phases[1], 'F2 vizibilă', { visibility: 'published', assigned_to: second.id, deadline_at: day(9) })
  const unseen = await addActivity(phases[1], 'F2 în pregătire')
  const hiddenA = await addActivity(phases[2], 'F3 prima')
  const hiddenB = await addActivity(phases[2], 'F3 a doua')
  const { context, page } = await login(browser, ADMIN_LOGIN.email, ADMIN_LOGIN.password)
  try {
    await openTable(page, projectId)
    const bar = page.getByTestId('bara-selectie')
    const group = (n: number) => page.getByRole('checkbox', { name: `Selectează activitățile fazei Faza ${n}` }).first()

    // Tastatura: Tab ajunge la căsuță, Space o bifează.
    const first = page.getByRole('checkbox', { name: 'Selectează activitatea F1 prima' })
    await first.focus()
    await page.keyboard.press('Space')
    await expect(bar).toContainText('Selectate: 1')
    await expect(group(1)).toHaveAttribute('data-group-state', 'some')

    // §11.1: faza 3 strânsă; căsuța ei din antet selectează și rândurile ascunse.
    await page.getByRole('button', { name: 'Restrânge grupul Faza 3' }).click()
    await expect(page.getByText('F3 prima')).toHaveCount(0)
    await group(3).click()
    await expect(group(3)).toHaveAttribute('data-group-state', 'all')
    await expect(bar).toContainText('Selectate: 3')
    await bar.getByRole('button', { name: 'Termen' }).click()
    await page.getByRole('dialog', { name: /Termen pentru/ }).getByRole('button', { name: 'Peste 2 săptămâni' }).click()
    await expect(page.getByText(/Am pus termenul/)).toBeVisible()
    for (const id of [one, hiddenA, hiddenB]) {
      await expect.poll(async () => dayOf((await row('project_activities', id)).deadline_at)).toBe(day(14))
    }
    await page.keyboard.press('Escape')
    await expect(bar).toHaveCount(0)

    // §11.2: cu filtrul „Doar ce nu vede clientul”, antetul selectează doar ce trece filtrul.
    await page.getByRole('checkbox', { name: 'Doar ce nu vede clientul' }).check()
    await expect(page.getByText('F2 vizibilă')).toHaveCount(0)
    await group(2).click()
    await expect(bar).toContainText('Selectate: 1')
    await bar.getByRole('button', { name: 'Termen' }).click()
    await page.getByRole('dialog', { name: /Termen pentru/ }).getByRole('button', { name: 'Peste o lună' }).click()
    await expect(page.getByText(/Am pus termenul/).first()).toBeVisible()
    await expect.poll(async () => (await row('project_activities', unseen)).deadline_at).not.toBeNull()
    expect.soft(dayOf((await row('project_activities', seen)).deadline_at), 'ce vede clientul rămâne neatins').toBe(day(9))
  } finally {
    await context.close()
  }
})

test('Interfața: clientul nu vede căsuțe; proiectul încheiat nu are nici căsuțe, nici bară (§11.12, §11.13)', async ({ browser }) => {
  const projectId = await createProject('fara casute')
  const phaseId = await addPhase(projectId, 'Faza publicată')
  await addActivity(phaseId, 'Activitate publicată', { visibility: 'published', assigned_to: second.id, deadline_at: day(10) })
  await service.from('project_phases').update({ visibility: 'published' }).eq('id', phaseId)

  const asClient = await login(browser, CONFIG.clientEmail, CONFIG.clientPassword)
  try {
    await openTable(asClient.page, projectId)
    await expect(asClient.page.getByText('Activitate publicată').first()).toBeVisible()
    await expect(asClient.page.getByRole('checkbox', { name: /^Selectează/ })).toHaveCount(0)
    await expect(asClient.page.getByTestId('bara-selectie')).toHaveCount(0)
  } finally {
    await asClient.context.close()
  }

  await must(admin, 'POST', `/api/projects/${projectId}/close`)
  const asAdmin = await login(browser, ADMIN_LOGIN.email, ADMIN_LOGIN.password)
  try {
    await openTable(asAdmin.page, projectId)
    await expect(asAdmin.page.getByText('Activitate publicată').first()).toBeVisible()
    await expect(asAdmin.page.getByRole('checkbox', { name: /^Selectează/ })).toHaveCount(0)
  } finally {
    await asAdmin.context.close()
  }
})

test('Interfața pe telefon: căsuțe de 44 px, foaia se închide cu Esc (§11.16)', async ({ browser }) => {
  const projectId = await createProject('telefon')
  const phaseId = await addPhase(projectId, 'Faza telefon')
  await addActivity(phaseId, 'Activitate pe telefon')
  const { context, page } = await login(browser, ADMIN_LOGIN.email, ADMIN_LOGIN.password, {
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
  })
  try {
    await openTable(page, projectId)
    const box = page.getByRole('checkbox', { name: 'Selectează activitatea Activitate pe telefon' })
    const size = await box.boundingBox()
    expect.soft(size?.width ?? 0).toBeGreaterThanOrEqual(44)
    expect.soft(size?.height ?? 0).toBeGreaterThanOrEqual(44)
    await box.tap()
    const bar = page.getByTestId('bara-selectie')
    await expect(bar).toContainText('Selectate: 1')
    await bar.getByRole('button', { name: 'Termen' }).tap()
    const sheet = page.getByRole('dialog', { name: /Termen pentru/ })
    await expect(sheet).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(sheet).toHaveCount(0)
    // Esc închide întâi foaia; selecția rămâne.
    await expect(bar).toContainText('Selectate: 1')
  } finally {
    await context.close()
  }
})
