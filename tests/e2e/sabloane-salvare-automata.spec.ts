import fs from 'node:fs'
import path from 'node:path'
import { test, expect, devices, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { e2eEnv, requireE2EConfig, serviceClient } from './helpers/project-state'
import { editorAction, expandEditor, templateAction } from './helpers/sabloane-ui'
import { TemplateEditorPage } from './pages/TemplateEditorPage'

/**
 * Issue #150: nimic din editorul de șabloane nu se mai pierde.
 *
 * Faza 1 (doar client): confirmare la închiderea tab-ului și pe linkurile
 * interne cât există ceva nesalvat, copie locală cu restaurare, copia dispare
 * la ieșirea din cont. Scenariile folosesc un șablon publicat: acolo
 * salvarea rămâne manuală, deci „nesalvat” durează cât vrea testul.
 */
const ENV = e2eEnv()
const CONFIG = requireE2EConfig(ENV)
const ADMIN = {
  email: ENV.E2E_ADMIN_EMAIL || CONFIG.staffEmail,
  password: ENV.E2E_ADMIN_PASSWORD || CONFIG.staffPassword,
}
const STAMP = `${Date.now()}`
const PREFIX = `E2E Salvare ${STAMP}`
const DRAFT_PREFIX = 'bonie:sablon-ciorna:'

test.describe.configure({ mode: 'serial' })

const service = serviceClient() as SupabaseClient
const created = { templates: new Set<string>() }
let token = ''
let statusId = ''
let consultantName = ''

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any

async function signIn() {
  const anon = createClient(CONFIG.supabaseUrl, CONFIG.anonKey, { auth: { persistSession: false } })
  const { data, error } = await anon.auth.signInWithPassword(ADMIN)
  if (error || !data.session) throw new Error(`Autentificarea adminului E2E a eșuat: ${error?.message}`)
  token = data.session.access_token
}

async function api(method: string, path: string, body?: unknown) {
  const send = () => fetch(`${CONFIG.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  let res = await send()
  // „Ieși din cont” din interfață închide toate sesiunile adminului, și pe a testului.
  if (res.status === 401) {
    await signIn()
    res = await send()
  }
  const json = await res.json().catch(() => null) as Json | null
  return { status: res.status, json: json ?? {} }
}

async function ok(method: string, path: string, body?: unknown) {
  const res = await api(method, path, body)
  expect(res.status, `${method} ${path}: ${JSON.stringify(res.json)}`).toBeLessThan(300)
  return res
}

/** Un șablon cu două faze, câte o activitate și o cerere; publicat, dacă se cere. */
async function createTemplate(name: string, { publish = false } = {}) {
  const { json } = await ok('POST', '/api/admin/templates', {
    name,
    slug: `${name}`.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-'),
    description: 'Descriere inițială',
    phases: ['Faza A', 'Faza B'].map((phase, p) => ({
      id: `p${p}`, name: phase, project_status_id: statusId,
      activities: [{ id: `p${p}a0`, name: `Activitate ${phase.slice(-1)}`, document_requirements: [
        { id: `p${p}a0d0`, name: `Cerere ${phase.slice(-1)}`, requirement_type: 'obligatoriu', attachments: [] },
      ] }],
    })),
  })
  created.templates.add(json.template.id)
  if (publish) await ok('PATCH', `/api/admin/templates/${json.template.id}`, { status: 'published' })
  return json.template as Json
}

async function login(page: Page, who: { email: string; password: string } = ADMIN) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.locator('input[type=email]').fill(who.email)
  await page.locator('input[type=password]').fill(who.password)
  await page.getByRole('button', { name: 'Intră în cont' }).click()
  await page.waitForURL('/', { timeout: 25_000 })
}

async function openEditor(page: Page, name: string) {
  await page.goto('/admin/templates', { waitUntil: 'domcontentloaded' })
  await templateAction(page, name, 'Editează')
  await expect(page.getByRole('heading', { name: 'Editează șablonul' })).toBeVisible()
}

// Capturile pentru raportul de verificare (#150); doar ecranul vizibil, ca
// emularea de atingere să nu se piardă pe telefon.
const CAPTURI = path.join('playwright-report', 'salvare-automata', 'capturi')
async function capture(page: Page, name: string) {
  fs.mkdirSync(CAPTURI, { recursive: true })
  await page.waitForTimeout(150)
  await page.screenshot({ path: path.join(CAPTURI, `${name}.png`) })
}

const nameInput = (page: Page) => page.getByPlaceholder('Ex: Proiect Standard')
const localDraftKeys = (page: Page) =>
  page.evaluate(prefix => Object.keys(window.localStorage).filter(key => key.startsWith(prefix)), DRAFT_PREFIX)

test.beforeAll(async () => {
  expect(service, 'Clientul service E2E lipsește din configurația dedicată').toBeTruthy()
  await signIn()
  const { data: statuses } = await service.from('project_statuses').select('id').order('id').limit(1)
  statusId = statuses![0].id
  const { data: consultant } = await service.from('profiles').select('full_name')
    .eq('role', 'consultant').eq('is_active', true).not('full_name', 'is', null).order('full_name').limit(1).single()
  consultantName = consultant!.full_name
})

test.afterAll(async () => {
  if (!service) return
  for (const id of created.templates) await service.from('project_templates').delete().eq('id', id)
})

test('Faza 1: linkurile interne cer confirmare doar cu modificări nesalvate', async ({ page }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} gardă`
  await createTemplate(name, { publish: true })
  await login(page)

  // Fără modificări: meniul navighează direct.
  await openEditor(page, name)
  await page.getByRole('link', { name: 'Calendar', exact: true }).click()
  await page.waitForURL('**/calendar')

  // Cu modificări: confirmarea apare, iar „Anulează” lasă editorul neatins.
  await openEditor(page, name)
  await nameInput(page).fill(`${name} schimbat`)
  await page.getByRole('link', { name: 'Calendar', exact: true }).click()
  const leave = page.getByRole('dialog', { name: 'Ai modificări nesalvate în șablon' })
  await expect(leave).toContainText('Ce ai schimbat de la ultima salvare se pierde.')
  await capture(page, '01-garda-link-intern')
  await leave.getByRole('button', { name: 'Anulează' }).click()
  await expect(leave).toHaveCount(0)
  await expect(page).toHaveURL(/\/admin\/templates$/)
  await expect(nameInput(page)).toHaveValue(`${name} schimbat`)

  // „Ies fără să salvez” pleacă.
  await page.getByRole('link', { name: 'Calendar', exact: true }).click()
  await leave.getByRole('button', { name: 'Ies fără să salvez' }).click()
  await page.waitForURL('**/calendar')
})

test('Faza 1: închiderea tab-ului întreabă doar când există ceva nesalvat', async ({ context }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} tab`
  await createTemplate(name, { publish: true })
  const page = await context.newPage()
  await login(page)

  const closeAndCount = async (target: Page) => {
    const dialogs: string[] = []
    target.on('dialog', dialog => { dialogs.push(dialog.type()); void dialog.dismiss() })
    await target.close({ runBeforeUnload: true })
    // Dialogul vine asincron; dacă a apărut, pagina rămâne deschisă.
    await expect.poll(() => dialogs.length > 0 || target.isClosed(), { timeout: 5_000 }).toBe(true)
    // Pagina poate fi deja închisă (fără dialog): așteptarea nu ține de ea.
    await new Promise(resolve => setTimeout(resolve, 300))
    return dialogs
  }

  // Fără modificări (dar cu interacțiune, ca browserul să aibă voie să întrebe).
  await openEditor(page, name)
  await expandEditor(page)
  expect(await closeAndCount(page)).toEqual([])

  const second = await context.newPage()
  await openEditor(second, name)
  await nameInput(second).fill(`${name} schimbat`)
  // Imediat după tastare, înainte de verificarea întârziată: tot întreabă.
  expect(await closeAndCount(second)).toEqual(['beforeunload'])
  expect(second.isClosed()).toBe(false)
  await second.close()
})

test('Faza 1: după o ieșire forțată, redeschiderea oferă restaurarea', async ({ page }) => {
  test.setTimeout(120_000)
  const name = `${PREFIX} copie`
  const template = await createTemplate(name, { publish: true })
  await login(page)
  await openEditor(page, name)

  // Nume, descriere, ordine și consultant.
  await nameInput(page).fill(`${name} restaurat`)
  await page.getByPlaceholder('Descriere scurtă…').fill('Descriere din copie')
  await editorAction(page, 'faza', 'Faza B', 'Mută sus')
  await expandEditor(page)
  await page.getByRole('combobox', { name: 'Consultant implicit pentru activitatea Activitate A' }).selectOption({ label: consultantName })
  // Copia se scrie la ~1 s după ultima schimbare.
  await expect.poll(() => localDraftKeys(page), { timeout: 10_000 }).toHaveLength(1)

  // Reîncărcarea întreabă; acceptată, editorul dispare.
  page.once('dialog', dialog => { expect(dialog.type()).toBe('beforeunload'); void dialog.accept() })
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openEditor(page, name)
  await expect(nameInput(page)).toHaveValue(name)
  const offer = page.getByText(/^Ai modificări nesalvate din /)
  await expect(offer).toBeVisible()
  await capture(page, '02-oferta-restaurare')
  await page.getByRole('button', { name: 'Restaurează', exact: true }).click()
  await expect(offer).toHaveCount(0)
  await expect(nameInput(page)).toHaveValue(`${name} restaurat`)
  await expect(page.getByPlaceholder('Descriere scurtă…')).toHaveValue('Descriere din copie')
  await expect(page.getByRole('heading', { level: 3 }).first()).toHaveText('Faza B')
  await expandEditor(page)
  const consultantLabel = await page.getByRole('combobox', { name: 'Consultant implicit pentru activitatea Activitate A' })
    .evaluate(select => (select as HTMLSelectElement).selectedOptions[0]?.textContent ?? '')
  expect(consultantLabel).toBe(consultantName)

  // Serverul n-a primit nimic: totul a venit din copia locală.
  const { data: row } = await service.from('project_templates').select('name').eq('id', template.id).single()
  expect(row?.name).toBe(name)

  // „Renunță” la oferta următoare șterge copia.
  page.once('dialog', dialog => void dialog.accept())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openEditor(page, name)
  await page.getByRole('button', { name: 'Renunță', exact: true }).click()
  await expect(offer).toHaveCount(0)
  await expect(nameInput(page)).toHaveValue(name)
  expect(await localDraftKeys(page)).toEqual([])
})

test('Faza 1: ieșirea din cont cere confirmare și șterge copiile locale', async ({ page }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} ieșire`
  await createTemplate(name, { publish: true })
  await login(page)
  await openEditor(page, name)
  await nameInput(page).fill(`${name} schimbat`)
  await expect.poll(() => localDraftKeys(page), { timeout: 10_000 }).toHaveLength(1)

  await page.getByRole('button', { name: 'Deconectare' }).click()
  const leave = page.getByRole('dialog', { name: 'Ai modificări nesalvate în șablon' })
  await leave.getByRole('button', { name: 'Ies fără să salvez' }).click()
  await page.waitForURL('**/login')
  expect(await localDraftKeys(page)).toEqual([])
})

/*
 * Faza 2: serverul. Versiunea arborelui (`tree_version`), id-uri generate în
 * browser, salvarea într-o singură tranzacție, POST idempotent.
 */

const uuid = () => crypto.randomUUID()

/** Arborele în forma trimisă de editor, pornind de la răspunsul serverului. */
function editorBody(template: Json) {
  return {
    name: template.name,
    description: template.description,
    phases: template.phases.map((phase: Json) => ({
      id: phase.id, name: phase.name, project_status_id: phase.project_status_id,
      activities: phase.activities.map((activity: Json) => ({
        id: activity.id, name: activity.name, default_consultant_id: activity.default_consultant_id,
        document_requirements: activity.document_requirements.map((doc: Json) => ({
          id: doc.id, name: doc.name, description: doc.description, is_outgoing: doc.is_outgoing,
          requirement_type: doc.requirement_type, attachments: doc.attachments,
        })),
      })),
    })),
  }
}

async function version(templateId: string) {
  const { data } = await service.from('project_templates').select('tree_version').eq('id', templateId).single()
  return data!.tree_version as number
}

async function activeCounts(templateId: string) {
  const { data: phases } = await service.from('template_phases').select('id').eq('template_id', templateId).eq('is_active', true)
  const phaseIds = (phases ?? []).map(row => row.id)
  const { data: activities } = await service.from('template_activities').select('id').in('template_phase_id', phaseIds).eq('is_active', true)
  const activityIds = (activities ?? []).map(row => row.id)
  const { count: docs } = await service.from('template_document_requirements').select('id', { count: 'exact', head: true })
    .in('template_activity_id', activityIds).eq('is_active', true)
  return [phaseIds.length, activityIds.length, docs]
}

test('Faza 2: două salvări de la aceeași versiune — a doua primește 409 cu arborele actual', async () => {
  const template = await createTemplate(`${PREFIX} conflict`)
  const base = template.tree_version as number
  expect(typeof base).toBe('number')

  const first = editorBody(template)
  first.phases[0].name = 'Faza A de la primul'
  const saved = await ok('PUT', `/api/admin/templates/${template.id}/tree`, { ...first, base_version: base })
  expect(saved.json.tree_version).toBe(base + 1)
  expect(saved.json.template.tree_version).toBe(base + 1)

  const second = editorBody(template)
  second.phases.push({ id: uuid(), name: 'Faza de la al doilea', project_status_id: statusId, activities: [] })
  const refused = await api('PUT', `/api/admin/templates/${template.id}/tree`, { ...second, base_version: base })
  expect(refused.status).toBe(409)
  expect(refused.json.code).toBe('template_version_conflict')
  expect(refused.json.tree_version).toBe(base + 1)
  expect(refused.json.template.phases.map((phase: Json) => phase.name)).toEqual(['Faza A de la primul', 'Faza B'])
  expect(await version(template.id)).toBe(base + 1)
  expect(await activeCounts(template.id)).toEqual([2, 2, 2])
})

test('Faza 2: fără base_version, 428; o reîncercare după succes nu dublează nimic', async () => {
  const template = await createTemplate(`${PREFIX} reîncercare`)
  const missing = await api('PUT', `/api/admin/templates/${template.id}/tree`, editorBody(template))
  expect(missing.status).toBe(428)
  expect(missing.json.code).toBe('template_version_required')

  // Elemente noi cu UUID din browser.
  const body = editorBody(template)
  body.phases.push({
    id: uuid(), name: 'Faza C', project_status_id: statusId,
    activities: [{ id: uuid(), name: 'Activitate C', document_requirements: [
      { id: uuid(), name: 'Cerere C', requirement_type: 'obligatoriu', attachments: [] },
    ] }],
  })
  const saved = await ok('PUT', `/api/admin/templates/${template.id}/tree`, { ...body, base_version: template.tree_version })
  // Elementele noi au păstrat id-urile din browser.
  expect(saved.json.template.phases[2].id).toBe(body.phases[2].id)
  expect(saved.json.template.phases[2].activities[0].document_requirements[0].id)
    .toBe(body.phases[2].activities[0].document_requirements[0].id)

  // Același corp, cu versiunea nouă (răspunsul s-a pierdut, editorul reîncearcă):
  // nimic nou, versiunea nu crește.
  const again = await ok('PUT', `/api/admin/templates/${template.id}/tree`, { ...body, base_version: saved.json.tree_version })
  expect(again.json.tree_version).toBe(saved.json.tree_version)
  expect(await activeCounts(template.id)).toEqual([3, 3, 3])
})

test('Faza 2: un element scos între timp nu se poate reînvia cu același id', async () => {
  const template = await createTemplate(`${PREFIX} scos`)
  const body = editorBody(template)
  const removed = body.phases.pop()
  const saved = await ok('PUT', `/api/admin/templates/${template.id}/tree`, { ...body, base_version: template.tree_version })
  const stale = { ...editorBody(template), base_version: saved.json.tree_version }
  stale.phases.push(removed)
  const refused = await api('PUT', `/api/admin/templates/${template.id}/tree`, stale)
  expect(refused.status).toBe(409)
  expect(refused.json.code).toBe('template_item_gone')
})

test('Faza 2: o eroare la jumătatea tranzacției nu lasă nimic scris', async () => {
  const template = await createTemplate(`${PREFIX} tranzacție`)
  const before = await version(template.id)
  const [phaseA, phaseB] = template.phases
  const newPhase = uuid()
  // Inserarea și redenumirea trec; actualizarea cererii încalcă un CHECK.
  const { error } = await service.rpc('apply_template_save', {
    p_template_id: template.id,
    p_base_version: before,
    p_actor: (await service.from('profiles').select('id').eq('email', ADMIN.email).single()).data!.id,
    p_plan: {
      template_update: { name: `${PREFIX} tranzacție redenumit` },
      phase_inserts: [{ id: newPhase, project_status_id: statusId, name: 'Faza nouă', slug: `noua-${STAMP}`, order_index: 3 }],
      phase_updates: [{ id: phaseA.id, set: { name: 'Faza A schimbată' } }],
      doc_updates: [{ id: phaseB.activities[0].document_requirements[0].id, set: { requirement_type: 'nu-exista' } }],
      removals: { phases: [], activities: [], docs: [] },
    },
  })
  expect(error?.code).toBe('23514')
  expect(await version(template.id)).toBe(before)
  const { data: row } = await service.from('project_templates').select('name').eq('id', template.id).single()
  expect(row?.name).toBe(template.name)
  const { data: phases } = await service.from('template_phases').select('id, name').eq('template_id', template.id).order('order_index')
  expect(phases?.map(phase => phase.name)).toEqual(['Faza A', 'Faza B'])
})

test('Faza 2: numele ocupat venit din tranzacție are aceeași formă ca înainte', async () => {
  const other = await createTemplate(`${PREFIX} ocupat`)
  const template = await createTemplate(`${PREFIX} redenumit`)
  const { data: admin } = await service.from('profiles').select('id').eq('email', ADMIN.email).single()
  const { error } = await service.rpc('apply_template_save', {
    p_template_id: template.id,
    p_base_version: template.tree_version,
    p_actor: admin!.id,
    p_plan: { template_update: { name: ` ${other.name.toUpperCase()} ` } },
  })
  // `templateNameErrorResponse` recunoaște exact forma asta.
  expect(error?.code).toBe('P0001')
  expect(error?.message).toBe('template_name_taken')
  expect(error?.details).toBe(` ${other.name.toUpperCase()} `)
  expect(await version(template.id)).toBe(template.tree_version)
})

test('Faza 2: POST repetat cu același id dă un singur șablon și un singur „create”; slug-ul ocupat primește sufix', async () => {
  const id = uuid()
  const name = `${PREFIX} idempotent`
  const body = {
    id, name, slug: `e2e-salvare-${STAMP}`, description: null,
    phases: [{ id: uuid(), name: 'Faza 1', project_status_id: statusId, activities: [] }],
  }
  const first = await api('POST', '/api/admin/templates', body)
  expect(first.status).toBe(201)
  created.templates.add(id)
  expect(first.json.template.id).toBe(id)
  const second = await api('POST', '/api/admin/templates', body)
  expect(second.status).toBe(200)
  expect(second.json.template.id).toBe(id)
  expect(second.json.tree_version).toBe(first.json.tree_version)
  const { count } = await service.from('project_templates').select('id', { count: 'exact', head: true }).eq('name', name)
  expect(count).toBe(1)
  const { count: audits } = await service.from('audit_logs').select('id', { count: 'exact', head: true })
    .eq('entity_type', 'template').eq('entity_id', id).eq('action_type', 'create')
  expect(audits).toBe(1)

  // Alt șablon, același slug: primește sufix, nu 400.
  const clash = await api('POST', '/api/admin/templates', {
    ...body, id: uuid(), name: `${name} 2`,
    phases: [{ id: uuid(), name: 'Faza 1', project_status_id: statusId, activities: [] }],
  })
  expect(clash.status).toBe(201)
  created.templates.add(clash.json.template.id)
  expect(clash.json.template.slug).toBe(`e2e-salvare-${STAMP}-2`)
})

test('Faza 2: versiunea crește la conținut (PATCH nume, rute per element), nu la întreținere', async () => {
  const template = await createTemplate(`${PREFIX} versiune`)
  let current = await version(template.id)

  await ok('PATCH', `/api/admin/templates/${template.id}`, { name: `${PREFIX} versiune 2` })
  expect(await version(template.id)).toBe(++current)
  await ok('PATCH', `/api/admin/templates/${template.id}`, { is_active: true })
  expect(await version(template.id)).toBe(current)

  const phase = await ok('POST', '/api/admin/templates/phases', { template_id: template.id, project_status_id: statusId, name: 'Fază din rută' })
  expect(await version(template.id)).toBe(++current)
  await ok('PATCH', `/api/admin/templates/phases/${phase.json.phase?.id ?? phase.json.id}`, { name: 'Fază din rută 2' })
  expect(await version(template.id)).toBe(++current)

  // Scrierile de întreținere (fișier-model lipsă) nu ating versiunea.
  const docId = template.phases[0].activities[0].document_requirements[0].id
  await service.from('template_document_requirements').update({ attachment_missing_checked_at: new Date().toISOString() }).eq('id', docId)
  expect(await version(template.id)).toBe(current)
})

test('Faza 2: un junior pe o ciornă publicată între timp primește 403', async () => {
  const template = await createTemplate(`${PREFIX} publicat între timp`)
  const anon = createClient(CONFIG.supabaseUrl, CONFIG.anonKey, { auth: { persistSession: false } })
  const { data } = await anon.auth.signInWithPassword({ email: CONFIG.staffEmail, password: CONFIG.staffPassword })
  const { data: staff } = await service.from('profiles').select('consultant_level').eq('email', CONFIG.staffEmail).single()
  test.skip(staff?.consultant_level !== 'junior', 'Contul STAFF nu e junior în baza asta')
  await ok('PATCH', `/api/admin/templates/${template.id}`, { status: 'published' })
  const res = await fetch(`${CONFIG.baseUrl}/api/admin/templates/${template.id}/tree`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${data.session!.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...editorBody(template), base_version: template.tree_version }),
  })
  expect(res.status).toBe(403)
})


/*
 * Faza 3: ciornele se salvează singure. Publicatele rămân pe „Salvează
 * modificările”.
 */

async function treeOf(templateId: string) {
  const { data } = await service.from('template_phases')
    .select('name, order_index, activities:template_activities(name, order_index, is_active, default_consultant_id, docs:template_document_requirements(name, order_index, is_active, attachment_path))')
    .eq('template_id', templateId).eq('is_active', true).order('order_index')
  type Row = { name: string; order_index: number; is_active: boolean }
  const active = <T extends Row>(rows: T[]) => rows.filter(row => row.is_active).sort((a, b) => a.order_index - b.order_index)
  return (data ?? []).map(phase => ({
    name: phase.name,
    activities: active(phase.activities as (Row & { default_consultant_id: string | null; docs: (Row & { attachment_path: string | null })[] })[]).map(activity => ({
      name: activity.name,
      consultant: activity.default_consultant_id,
      docs: active(activity.docs).map(doc => doc.attachment_path ? `${doc.name} [fișier]` : doc.name),
    })),
  }))
}

const STAFF = () => ({ email: CONFIG.staffEmail, password: CONFIG.staffPassword })

test('Faza 3: ciorna nouă se creează singură, după nume și prima fază, o singură dată', async ({ page }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} ciornă nouă`
  const writes: string[] = []
  page.on('request', request => {
    if (request.url().includes('/api/admin/templates') && request.method() !== 'GET') {
      writes.push(`${request.method()} ${new URL(request.url()).pathname}`)
    }
  })
  await login(page)
  await page.goto('/admin/templates', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Șablon nou' }).click()
  const editor = new TemplateEditorPage(page)
  await expect(page.getByRole('button', { name: 'Anulează', exact: true })).toHaveCount(0)
  await expect(page.getByText('Modificările se salvează automat, pe măsură ce lucrezi.')).toBeVisible()

  // Doar nume: nu se creează nimic.
  await editor.name.fill(name)
  await expect(editor.saveStatus).toHaveText('Ciorna se salvează după ce îi dai un nume și adaugi prima fază.')
  await capture(page, '03-ciorna-noua-fara-faza')
  await page.waitForTimeout(2500)
  expect(writes).toEqual([])

  await editor.addPhaseNamed('Faza 1')
  await editor.waitForSaved()
  expect(writes).toEqual(['POST /api/admin/templates'])
  await expect(editor.heading).toHaveText('Editează șablonul')
  await capture(page, '04-ciorna-salvata-automat')
  const { data: row } = await service.from('project_templates').select('id, status').eq('name', name).single()
  created.templates.add(row!.id)
  expect(row!.status).toBe('draft')

  // După salvare nu rămâne nimic de confirmat la reîncărcare.
  const dialogs: string[] = []
  page.on('dialog', dialog => { dialogs.push(dialog.type()); void dialog.accept() })
  await page.reload({ waitUntil: 'domcontentloaded' })
  expect(dialogs).toEqual([])
  await openEditor(page, name)
  await expect(page.getByRole('heading', { level: 3 })).toHaveText(['Faza 1'])
})

test('Faza 3: fiecare acțiune ajunge pe server fără „Salvează”; tastarea în nume face puține salvări', async ({ page }) => {
  test.setTimeout(150_000)
  const name = `${PREFIX} acțiuni`
  const template = await createTemplate(name)
  const puts: string[] = []
  page.on('request', request => {
    if (request.method() === 'PUT' && request.url().endsWith('/tree')) puts.push(request.postData() ?? '')
  })
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  await expandEditor(page)

  await editor.addPhaseNamed('Faza C')
  await editor.waitForSaved()
  await editor.rename('faza', 'Faza A', 'Faza A redenumită')
  await editor.waitForSaved()
  await editor.addDoc('Activitate A', 'Cerere nouă')
  await editor.waitForSaved()
  await editorAction(page, 'faza', 'Faza B', 'Mută sus')
  await editor.waitForSaved()
  await editorAction(page, 'activitatea', 'Activitate A', 'Duplică')
  await page.getByRole('dialog', { name: 'Duplici activitatea «Activitate A»?' }).getByRole('button', { name: 'Duplică' }).click()
  await editor.waitForSaved()
  await page.getByRole('combobox', { name: 'Consultant implicit pentru activitatea Activitate B' }).selectOption({ label: consultantName })
  await editor.waitForSaved()
  await editorAction(page, 'cererea', 'Cerere B', 'Șterge')
  await page.getByRole('dialog', { name: 'Ștergi cererea «Cerere B»?' }).getByRole('button', { name: 'Șterge cererea' }).click()
  await editor.waitForSaved()

  // Tastare continuă în nume: cel mult câteva salvări, ultima cu numele final.
  const before = puts.length
  await editor.name.click()
  await editor.name.press('End')
  await editor.name.pressSequentially(' bis și ceva mai lung', { delay: 120 })
  await editor.waitForSaved()
  const typing = puts.slice(before)
  expect(typing.length, 'salvări în timpul tastării').toBeLessThanOrEqual(3)
  expect(JSON.parse(typing.at(-1)!).name).toBe(`${name} bis și ceva mai lung`)

  const { data: consultant } = await service.from('profiles').select('id').eq('full_name', consultantName).limit(1).single()
  expect(await treeOf(template.id)).toEqual([
    { name: 'Faza B', activities: [{ name: 'Activitate B', consultant: consultant!.id, docs: [] }] },
    { name: 'Faza A redenumită', activities: [
      { name: 'Activitate A', consultant: null, docs: ['Cerere A', 'Cerere nouă'] },
      { name: 'Activitate A (copie)', consultant: null, docs: ['Cerere A', 'Cerere nouă'] },
    ] },
    { name: 'Faza C', activities: [] },
  ])
  // Deschiderea și închiderea fazelor nu salvează nimic.
  const count = puts.length
  await editor.collapseAll.click().catch(() => undefined)
  await page.waitForTimeout(1000)
  expect(puts.length).toBe(count)
})

// #152 peste #150: termenele relative trec prin aceeași salvare, prin copia
// locală și prin funcția SQL care scrie o listă fixă de coloane.
const anchorSelect = (page: Page) => page.getByTestId('ancora-termene')
const offsetInput = (page: Page, activity: string) =>
  page.getByRole('spinbutton', { name: new RegExp(`^Termenul pentru activitatea ${activity}: zile`) })
async function deadlinesOf(templateId: string) {
  const { data: template } = await service.from('project_templates').select('deadline_anchor').eq('id', templateId).single()
  const { data: activities } = await service.from('template_activities')
    .select('name, deadline_offset_days, phase:template_phases!inner(template_id)').eq('phase.template_id', templateId).order('name')
  return { anchor: template!.deadline_anchor, offsets: (activities ?? []).map(a => [a.name, a.deadline_offset_days]) }
}

test('Faza 3 + #152: ancora și zilele se salvează singure și rămân după reîncărcare', async ({ page }) => {
  test.setTimeout(120_000)
  const name = `${PREFIX} termene`
  const template = await createTemplate(name)
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  // Doar ancora: nicio fază nu se schimbă, dar tot se salvează.
  await anchorSelect(page).selectOption('end')
  await editor.waitForSaved()
  expect(await deadlinesOf(template.id)).toEqual({ anchor: 'end', offsets: [['Activitate A', null], ['Activitate B', null]] })

  await expandEditor(page)
  await offsetInput(page, 'Activitate A').fill('30')
  await editor.waitForSaved()
  expect(await deadlinesOf(template.id)).toEqual({ anchor: 'end', offsets: [['Activitate A', -30], ['Activitate B', null]] })

  // Schimbarea ancorei întoarce semnul zilelor, în aceeași salvare.
  await anchorSelect(page).selectOption('start')
  await editor.waitForSaved()
  expect(await deadlinesOf(template.id)).toEqual({ anchor: 'start', offsets: [['Activitate A', 30], ['Activitate B', null]] })

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openEditor(page, name)
  await expandEditor(page)
  await expect(anchorSelect(page)).toHaveValue('start')
  await expect(offsetInput(page, 'Activitate A')).toHaveValue('30')
})

test('Faza 1 + #152: copia locală readuce ancora și zilele; „Salvează modificările” le scrie', async ({ page }) => {
  test.setTimeout(120_000)
  const name = `${PREFIX} termene copie`
  const template = await createTemplate(name, { publish: true })
  await login(page)
  await openEditor(page, name)
  await anchorSelect(page).selectOption('end')
  await expandEditor(page)
  await offsetInput(page, 'Activitate B').fill('12')
  await expect.poll(() => localDraftKeys(page), { timeout: 10_000 }).toHaveLength(1)
  await page.waitForTimeout(1200)

  page.once('dialog', dialog => void dialog.accept())
  await page.reload({ waitUntil: 'domcontentloaded' })
  await openEditor(page, name)
  await expect(anchorSelect(page)).toHaveValue('start')
  await page.getByRole('button', { name: 'Restaurează', exact: true }).click()
  await expect(anchorSelect(page)).toHaveValue('end')
  await expandEditor(page)
  await expect(offsetInput(page, 'Activitate B')).toHaveValue('12')
  expect(await deadlinesOf(template.id)).toEqual({ anchor: 'start', offsets: [['Activitate A', null], ['Activitate B', null]] })

  const saved = page.waitForResponse(res => res.url().endsWith(`/api/admin/templates/${template.id}/tree`) && res.request().method() === 'PUT')
  await page.getByRole('button', { name: 'Salvează modificările' }).click()
  expect((await saved).ok()).toBe(true)
  expect(await deadlinesOf(template.id)).toEqual({ anchor: 'end', offsets: [['Activitate A', null], ['Activitate B', -12]] })
})

test('Faza 3: fără rețea, statusul spune asta; la revenire, totul pleacă într-o cerere', async ({ page, context }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} offline`
  const template = await createTemplate(name)
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  const puts: string[] = []
  page.on('request', request => { if (request.method() === 'PUT') puts.push(request.url()) })

  await context.setOffline(true)
  for (const phase of ['Faza X', 'Faza Y', 'Faza Z']) await editor.addPhaseNamed(phase)
  await expect(editor.saveStatus).toHaveText(/^(Fără conexiune\. Salvez când revine conexiunea\.|Nu s-a putut salva\.)$/, { timeout: 15_000 })
  await capture(page, '05-fara-conexiune')
  // „Gata” fără rețea: editorul rămâne deschis, cu eroarea la vedere.
  await editor.save.click()
  await expect(editor.heading).toBeVisible()
  await expect(page.getByText(/Nu s-a putut salva\. Editorul rămâne deschis/)).toBeVisible({ timeout: 15_000 })
  await capture(page, '06-gata-fara-conexiune')

  const offlineAttempts = puts.length
  await context.setOffline(false)
  await editor.waitForSaved(30_000)
  expect(puts.length - offlineAttempts, 'o singură cerere după revenire').toBe(1)
  expect((await treeOf(template.id)).map(phase => phase.name)).toEqual(['Faza A', 'Faza B', 'Faza X', 'Faza Y', 'Faza Z'])
})

test('Faza 3: două ferestre pe aceeași ciornă — conflict, cu ambele ieșiri', async ({ browser }) => {
  test.setTimeout(150_000)
  const name = `${PREFIX} două ferestre`
  const template = await createTemplate(name)
  const first = await (await browser.newContext()).newPage()
  const second = await (await browser.newContext()).newPage()
  await login(first)
  await login(second)
  await openEditor(first, name)
  await openEditor(second, name)
  const one = new TemplateEditorPage(first)
  const two = new TemplateEditorPage(second)

  await one.addPhaseNamed('Faza de la primul')
  await one.waitForSaved()
  await two.addPhaseNamed('Faza de la al doilea')
  const dialog = second.getByRole('dialog', { name: 'Șablonul a fost modificat de altcineva' })
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(two.saveStatus).toHaveText('Șablonul a fost modificat de altcineva.')
  await capture(second, '07-conflict-dialog')
  // Nimic nu s-a suprascris.
  expect((await treeOf(template.id)).map(phase => phase.name)).toEqual(['Faza A', 'Faza B', 'Faza de la primul'])

  // „Încarcă versiunea actuală”: editorul arată ce e salvat, iar copia locală se oferă.
  await dialog.getByRole('button', { name: 'Încarcă versiunea actuală' }).click()
  await expect(second.getByRole('heading', { level: 3 })).toHaveText(['Faza A', 'Faza B', 'Faza de la primul'])
  await expect(second.getByText(/Între timp, șablonul a fost modificat de altcineva; restaurarea înlocuiește modificările lui\./)).toBeVisible()
  await capture(second, '08-conflict-versiunea-actuala-copie-de-restaurat')

  // Primul mai salvează o dată; al doilea restaurează și păstrează versiunea lui.
  await one.rename('faza', 'Faza A', 'Faza A de la primul')
  await one.waitForSaved()
  await second.getByRole('button', { name: 'Restaurează', exact: true }).click()
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await dialog.getByRole('button', { name: 'Păstrează versiunea mea' }).click()
  const overwrite = second.getByRole('dialog', { name: 'Suprascrii ce a salvat celălalt utilizator?' })
  await expect(overwrite).toContainText('Ce a adăugat sau schimbat celălalt utilizator după ce ai deschis editorul se pierde.')
  await capture(second, '09-conflict-suprascrie-confirmare')
  await overwrite.getByRole('button', { name: 'Suprascrie' }).click()
  await two.waitForSaved()
  expect((await treeOf(template.id)).map(phase => phase.name)).toEqual(['Faza A', 'Faza B', 'Faza de la al doilea'])
  await first.context().close()
  await second.context().close()
})

test('Faza 3: un șablon publicat nu se salvează singur', async ({ page }) => {
  test.setTimeout(60_000)
  const name = `${PREFIX} publicat manual`
  await createTemplate(name, { publish: true })
  const writes: string[] = []
  page.on('request', request => { if (request.method() === 'PUT') writes.push(request.url()) })
  await login(page)
  await openEditor(page, name)
  await expect(page.getByRole('button', { name: 'Salvează modificările' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Anulează', exact: true })).toBeVisible()
  await nameInput(page).fill(`${name} schimbat`)
  await new TemplateEditorPage(page).addPhaseNamed('Faza nouă')
  await page.waitForTimeout(3000)
  expect(writes).toEqual([])
  await capture(page, '10-publicat-salvare-manuala')
})

test('Faza 3: numele altui șablon — eroarea sub nume; după corectare se salvează', async ({ page }) => {
  test.setTimeout(60_000)
  const taken = await createTemplate(`${PREFIX} nume ocupat`)
  const name = `${PREFIX} nume liber`
  const template = await createTemplate(name)
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  await editor.name.fill(taken.name.toUpperCase())
  await editor.name.blur()
  await expect(editor.nameField).toContainText(`Există deja un șablon numit «${taken.name.toUpperCase()}». Alege alt nume.`, { timeout: 15_000 })
  await capture(page, '11-nume-ocupat')
  const { data: unchanged } = await service.from('project_templates').select('name').eq('id', template.id).single()
  expect(unchanged?.name).toBe(name)
  await editor.name.fill(`${name} corectat`)
  await editor.name.blur()
  await editor.waitForSaved()
  const { data: renamed } = await service.from('project_templates').select('name').eq('id', template.id).single()
  expect(renamed?.name).toBe(`${name} corectat`)
})

test('Faza 3: fișierul atașat se urcă imediat și rămâne după reîncărcare', async ({ page }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} fișier`
  const template = await createTemplate(name)
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  await expandEditor(page)
  await editor.activityBlock('Activitate A').getByRole('button', { name: 'Adaugă cerere document', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Adaugă cerere document' })
  await dialog.getByPlaceholder('Ex: Certificat constatator').fill('Cerere cu model')
  await dialog.locator('input[type=file]').setInputFiles({ name: 'model-150.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 model') })
  await dialog.getByRole('button', { name: 'Adaugă', exact: true }).click()
  await editor.waitForSaved()
  const docs = (await treeOf(template.id))[0].activities[0].docs
  expect(docs).toEqual(['Cerere A', 'Cerere cu model [fișier]'])

  await page.reload({ waitUntil: 'domcontentloaded' })
  await openEditor(page, name)
  await expandEditor(page)
  await expect(editor.activityBlock('Activitate A')).toContainText('model-150.pdf')
  await capture(page, '12-fisier-urcat-dupa-reincarcare')
})

test('Faza 3: ciorna publicată între timp — adminul trece pe salvare manuală, juniorul vede de ce nu mai poate salva', async ({ browser }) => {
  test.setTimeout(120_000)
  const { data: staff } = await service.from('profiles').select('consultant_level').eq('email', CONFIG.staffEmail).single()
  test.skip(staff?.consultant_level !== 'junior', 'Contul STAFF nu e junior în baza asta')

  // Adminul.
  const adminName = `${PREFIX} publicată admin`
  const adminTemplate = await createTemplate(adminName)
  const adminPage = await (await browser.newContext()).newPage()
  await login(adminPage)
  await openEditor(adminPage, adminName)
  await ok('PATCH', `/api/admin/templates/${adminTemplate.id}`, { status: 'published' })
  await new TemplateEditorPage(adminPage).addPhaseNamed('Faza după publicare')
  await expect(adminPage.getByText('Șablonul a fost publicat între timp; modificările se salvează acum cu «Salvează modificările».')).toBeVisible({ timeout: 15_000 })
  await expect(adminPage.getByRole('button', { name: 'Salvează modificările' })).toBeVisible()
  await capture(adminPage, '13-publicat-intre-timp-admin')
  // Nimic nu s-a scris pe publicat; modificarea e de restaurat.
  expect((await treeOf(adminTemplate.id)).map(phase => phase.name)).toEqual(['Faza A', 'Faza B'])
  await expect(adminPage.getByText(/^Ai modificări nesalvate din /)).toBeVisible()
  await adminPage.context().close()

  // Juniorul.
  const juniorName = `${PREFIX} publicată junior`
  const juniorTemplate = await createTemplate(juniorName)
  const juniorPage = await (await browser.newContext()).newPage()
  await login(juniorPage, STAFF())
  await openEditor(juniorPage, juniorName)
  await ok('PATCH', `/api/admin/templates/${juniorTemplate.id}`, { status: 'published' })
  const editor = new TemplateEditorPage(juniorPage)
  await editor.addPhaseNamed('Faza juniorului')
  await expect(editor.saveStatus).toHaveText(/^Nu mai poți salva acest șablon: /, { timeout: 15_000 })
  await capture(juniorPage, '14-publicat-intre-timp-junior')
  expect((await treeOf(juniorTemplate.id)).map(phase => phase.name)).toEqual(['Faza A', 'Faza B'])
  await juniorPage.context().close()
})


test('Faza 3: pe telefon, starea salvării e la vedere, „Gata” are cel puțin 44 px și nimic nu se suprapune', async ({ browser }) => {
  test.setTimeout(90_000)
  const name = `${PREFIX} telefon`
  await createTemplate(name)
  const context = await browser.newContext({ ...devices['Pixel 7'] })
  const page = await context.newPage()
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  await editor.addPhaseNamed('Faza de pe telefon')
  await editor.waitForSaved()
  await expect(editor.saveStatus).toBeVisible()
  const done = page.getByRole('button', { name: 'Gata', exact: true })
  const box = (await done.boundingBox())!
  expect(box.height, '„Gata” are cel puțin 44 px').toBeGreaterThanOrEqual(44)
  // Statusul (textul vizibil) nu stă sub buton.
  const statusBox = (await editor.saveBar.locator('span[aria-hidden="true"]').filter({ hasText: /^Salvat la / }).boundingBox())!
  expect(statusBox.y + statusBox.height <= box.y || statusBox.x + statusBox.width <= box.x).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
  await capture(page, '15-telefon-salvat')
  await context.close()
})

test('Faza 3: șablonul de test 30×5×6 — tastarea în nume rămâne fluidă, salvarea durează sub 3 s', async ({ page }) => {
  test.setTimeout(180_000)
  const name = `${PREFIX} mare`
  const { json } = await ok('POST', '/api/admin/templates', {
    name, slug: `e2e-mare-${STAMP}`, description: null,
    phases: Array.from({ length: 30 }, (_, p) => ({
      id: uuid(), name: `Faza ${p + 1}`, project_status_id: statusId,
      activities: Array.from({ length: 5 }, (_, a) => ({
        id: uuid(), name: `Activitate ${p + 1}.${a + 1}`,
        document_requirements: Array.from({ length: 6 }, (_, d) => ({
          id: uuid(), name: `Cerere ${p + 1}.${a + 1}.${d + 1}`, requirement_type: 'obligatoriu', attachments: [],
        })),
      })),
    })),
  })
  created.templates.add(json.template.id)
  await login(page)
  await openEditor(page, name)
  const editor = new TemplateEditorPage(page)
  await editor.expandAll.click()
  await editor.name.click()
  await editor.name.press('End')
  const typed = ' — tastare fluidă'
  const started = Date.now()
  await editor.name.pressSequentially(typed)
  const perKey = (Date.now() - started) / typed.length
  console.log(`tastare pe 900 de cereri: ${perKey.toFixed(0)} ms/tastă`)
  expect(perKey, 'ms pe tastă').toBeLessThan(100)
  await expect(editor.name).toHaveValue(`${name}${typed}`)
  const response = page.waitForResponse(res => res.url().endsWith('/tree') && res.request().method() === 'PUT', { timeout: 15_000 })
  const sentAt = Date.now()
  await editor.name.blur()
  const res = await response
  const ms = Date.now() - sentAt
  console.log(`salvare 900 de cereri: ${ms} ms`)
  expect(res.ok()).toBe(true)
  expect(ms, 'salvarea durează sub 3 s').toBeLessThan(3000)
  await editor.waitForSaved()
  await capture(page, '16-sablon-mare-salvat')
})
