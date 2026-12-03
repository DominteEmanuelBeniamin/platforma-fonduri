import { test, expect, type Page } from '@playwright/test'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { e2eEnv, requireE2EConfig, serviceClient } from './helpers/project-state'
import { editorAction, expandEditor, templateAction } from './helpers/sabloane-ui'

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

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${CONFIG.baseUrl}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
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

async function login(page: Page) {
  await page.goto('/login', { waitUntil: 'domcontentloaded' })
  await page.locator('input[type=email]').fill(ADMIN.email)
  await page.locator('input[type=password]').fill(ADMIN.password)
  await page.getByRole('button', { name: 'Intră în cont' }).click()
  await page.waitForURL('/', { timeout: 25_000 })
}

async function openEditor(page: Page, name: string) {
  await page.goto('/admin/templates', { waitUntil: 'domcontentloaded' })
  await templateAction(page, name, 'Editează')
  await expect(page.getByRole('heading', { name: 'Editează șablonul' })).toBeVisible()
}

const nameInput = (page: Page) => page.getByPlaceholder('Ex: Proiect Standard')
const localDraftKeys = (page: Page) =>
  page.evaluate(prefix => Object.keys(window.localStorage).filter(key => key.startsWith(prefix)), DRAFT_PREFIX)

test.beforeAll(async () => {
  expect(service, 'Clientul service E2E lipsește din configurația dedicată').toBeTruthy()
  const anon = createClient(CONFIG.supabaseUrl, CONFIG.anonKey, { auth: { persistSession: false } })
  const { data, error } = await anon.auth.signInWithPassword(ADMIN)
  if (error || !data.session) throw new Error(`Autentificarea adminului E2E a eșuat: ${error?.message}`)
  token = data.session.access_token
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
    await target.waitForTimeout(300)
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
