import AxeBuilder from '@axe-core/playwright'
import { randomUUID } from 'node:crypto'
import type { Locator, Page, Request } from '@playwright/test'
import { test, expect, projectContextOptions, type Team } from './fixtures'
import { AccountRegistry, emailsSince, env, q, seedProject, seedTemplate, service, sql, tag, type Account, type SeededProject } from './support'
import {
  FAR, addSentDocument, api, auditOf, documentsNamed, downloadSha, must, onlyDocument, projectSeed, seedWithClientDocument,
  previousSentWindow, sentDownload, sentFile, sentWindow, sha, storedSha, sweepProjectStorage, testFile, type StoredDocument, type TestFile,
} from './document-trimis'
import { RequestForm } from '../pages/RequestForm'
import { ProjectTablePage } from '../pages/ProjectTablePage'
import { ConfirmDialog, confirmWithWord } from '../pages/ConfirmDialog'
import { LoginPage } from '../pages/LoginPage'
import { DatePickerPanel, addDays, dayString, midNextMonth, todayIn } from '../pages/DatePicker'

/**
 * Flux 15 — „Document de trimis (fără răspuns)” adăugat din proiect (#148).
 *
 * Bifa din formularul cererii face un document pe care clientul îl descarcă și
 * la care nu răspunde: fără termen, fără tip, cu cel puțin un fișier. Stă sub
 * activitatea lui, e în pregătire până îl publică echipa și nu intră în
 * progres, remindere sau „Ce ai de făcut”.
 *
 * Codul din titlu (A1…J6) e cel din planul de testare. Fiecare test își face
 * proiectul. Partea cu atingere (J1, J2) stă în 12-telefon-tableta.spec.ts.
 *
 * `E2E_PREVIOUS_URL`, opțional: un server cu versiunea dinainte, pe aceeași
 * bază. Cu el, I1 compară drepturile cu ea, iar I4 arată că o întoarcere la
 * versiunea veche nu pierde documente.
 */

const ACTIVITY = 'Semnarea contractului'
const PHASE = 'Contractare'
const SENT_GROUP = 'Documente trimise clientului'
const ADDED = 'Documentul a fost adăugat în pregătire. Publică-l ca să-l vadă clientul.'
const PREVIOUS = process.env.E2E_PREVIOUS_URL

test.afterEach(async ({ seeds }) => {
  for (const id of seeds.projects) await sweepProjectStorage(id)
})

const toast = (page: Page, text: string | RegExp) => page.getByText(text).first()
const chromiumOnly = () => test.skip(test.info().project.name !== 'desktop-chromium', 'nu depinde de browser')

async function openProject(page: Page, project: SeededProject, expand: string | null = ACTIVITY) {
  const table = new ProjectTablePage(page)
  await table.goto(project.id)
  if (expand) await table.expandActivity(project.activities.get(expand)!, expand)
  return table
}

/** „Trimite documente”, jos în grupul documentelor trimise: formularul cererilor, fără bifă (#148). */
async function openSend(page: Page, table: ProjectTablePage) {
  const form = new RequestForm(page)
  await table.group(SENT_GROUP).getByRole('button', { name: 'Trimite documente', exact: true }).click()
  await expect(form.root).toHaveAccessibleName('Document de trimis clientului')
  return form
}

async function fillSent(form: RequestForm, name: string, files: TestFile[], description = '') {
  await form.outgoing.check()
  await form.name.fill(name)
  if (description) await form.description.fill(description)
  await form.files.setInputFiles(files)
}

/**
 * Autentificat pe serverul cu versiunea dinainte. După login aplicația mai face o
 * redirecționare; o navigare pornită înaintea ei era întreruptă pe WebKit.
 */
async function loginOnPrevious(page: Page, who: Account) {
  await new LoginPage(page).login(who.email, who.password)
  await expect(page.getByRole('heading', { level: 1, name: /^Salut/ })).toBeVisible()
  await page.waitForLoadState('networkidle')
}

/** Descarcă din interfață și întoarce amprenta fișierului primit de browser. */
async function clickDownload(page: Page, button: Locator) {
  const [download] = await Promise.all([page.waitForEvent('download'), button.click()])
  const chunks: Buffer[] = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer)
  return sha(Buffer.concat(chunks))
}

/** Ține pe loc reîncărcarea listei de după salvare, până la `release`. */
async function holdReload(page: Page) {
  let release = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(/\/api\/projects\/[^/]+\/document-requests$/, async route => {
    if (route.request().method() === 'GET') await held
    await route.fallback()
  })
  return async () => {
    const loaded = page.waitForResponse(response => /\/document-requests$/.test(new URL(response.url()).pathname) && response.request().method() === 'GET')
    release()
    await (await loaded).finished()
    // Saltul la grup vine imediat după răspuns; lăsăm pagina să-l facă, dacă l-ar face.
    await page.waitForTimeout(700)
  }
}

/** Lista „de făcut” și documentele recente ale clientului, dacă are ceva în ele. */
async function openClientDrawer(page: Page) {
  // Butonul apare abia după ce sosesc cererile și documentele clientului.
  const loaded = page.waitForResponse(response => new URL(response.url()).pathname === '/api/my-document-requests')
  await page.goto('/')
  const { requests, informativeDocs } = await (await loaded).json()
  await expect(page.getByRole('heading', { level: 1, name: /^Salut/ })).toBeVisible()
  const button = page.getByRole('button', { name: /^(Documente|Ce ai de făcut): \d+/ })
  await expect(page.getByRole('main').getByText(/E2E122/).first()).toBeVisible()
  if (requests.length + informativeDocs.length > 0) await button.click()
}

/** Toate drumurile pe care clientul ar putea ajunge la un document. */
async function expectHiddenFromClient(client: Account, page: Page, project: SeededProject, doc: { id: string; name: string }, activity = ACTIVITY) {
  const list = await api(client, 'GET', `/api/projects/${project.id}/document-requests`)
  expect(list.status).toBe(200)
  expect(JSON.stringify(list.json), 'apare în lista proiectului').not.toContain(doc.id)
  const mine = await api(client, 'GET', '/api/my-document-requests')
  expect(mine.status).toBe(200)
  expect(JSON.stringify(mine.json), 'apare în lista personală').not.toContain(doc.id)
  expect((await downloadSha(client, doc.id)).status, 'descărcarea').toBe(404)

  const table = new ProjectTablePage(page)
  const loaded = page.locator('main section[id^="phase-"]').first()
  await table.goto(project.id)
  await expect(loaded).toBeVisible()
  await expect(page.getByText(doc.name)).toHaveCount(0)
  await openClientDrawer(page)
  await expect(page.getByText(doc.name)).toHaveCount(0)
  await page.goto(`/projects/${project.id}?phase=${project.phases.values().next().value}&activity=${project.activities.get(activity)}&document=${doc.id}`)
  await expect(loaded).toBeVisible()
  await page.waitForTimeout(800)
  await expect(page.getByText(doc.name)).toHaveCount(0)
}

// ─── A. Adăugarea ────────────────────────────────────────────────────────────

test.describe('Flux 15 A — adăugarea', () => {
  for (const [code, role] of [['A1', 'admin'], ['A2', 'senior'], ['A3', 'junior']] as const) {
    test(`${code}: ${role} adaugă un document cu două fișiere sub o activitate`, async ({ team, as, seeds }) => {
      const project = await seedProject(projectSeed(team, 'doc-' + role))
      seeds.projects.add(project.id)
      const activityId = project.activities.get(ACTIVITY)!
      const page = await as(team[role])
      const table = await openProject(page, project)
      const form = await RequestForm.openIn(page, table.activity(activityId))

      const name = 'Model de contract ' + tag()
      const description = 'Citește contractul.\nSemnează fiecare pagină.'
      const files = [testFile('Contract.pdf'), testFile('Anexa 1.docx')]
      await form.outgoing.check()
      await expect(form.root).toHaveAccessibleName('Document de trimis clientului')
      await expect(form.root.getByText('Clientul îl vede după ce îl publici.', { exact: true })).toBeVisible()
      await expect(form.deadline).toHaveCount(0)
      await expect(form.types).toHaveCount(0)
      await expect(form.root.getByText(SENT_GROUP)).toHaveCount(0)
      await form.name.fill(name)
      await form.description.fill(description)
      await form.files.setInputFiles(files)
      await expect(form.submit).toHaveText('Adaugă documentul')
      await form.submit.click()
      await form.expectClosed()
      await expect(toast(page, ADDED)).toBeVisible()

      const doc = onlyDocument(project.id, name)
      const row = table.activity(activityId).locator(`#request-${doc.id}`)
      await expect(row.getByText('De trimis', { exact: true })).toBeVisible()
      await expect(row).toContainText('Citește contractul.')
      await expect(row).toContainText('2 fișiere')
      await expect(row.locator('[data-client-visibility="draft"]')).toBeVisible()

      expect(doc).toMatchObject({
        is_outgoing: true, activity_id: activityId, requirement_type: 'optional', is_mandatory: false, deadline: null,
        visibility: 'draft', description, attachment_path: doc.files[0].path, attachment_original_name: 'Contract.pdf',
      })
      expect(doc.files.map(file => file.name)).toEqual(['Contract.pdf', 'Anexa 1.docx'])
      for (const [i, file] of files.entries()) expect(await storedSha(doc.files[i].path)).toBe(sha(file.buffer))
      expect(auditOf(doc.id)).toEqual([{
        action: 'create',
        description: `${team[role].email} a adăugat documentul "${name}" pentru client în proiectul "${project.title}" cu fișierul "Contract.pdf"`,
      }])
    })
  }

  test('A4: termenul și tipul completate înainte de bifă revin când o scoți', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'bifa-inapoi'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const day = midNextMonth(todayIn('Europe/Bucharest'))
    const name = 'Cerere obișnuită ' + tag()

    await form.name.fill(name)
    await form.deadline.click()
    await new DatePickerPanel(page, form.root.getByRole('dialog', { name: 'Termen limită' })).pick(day)
    const chosen = await form.deadline.innerText()
    await form.root.getByRole('radio', { name: 'Opțional' }).check()

    await form.outgoing.check()
    await expect(form.deadline).toHaveCount(0)
    await expect(form.types).toHaveCount(0)
    await form.outgoing.uncheck()
    await expect(form.root).toHaveAccessibleName('Cerere de document nouă')
    await expect(form.deadline).toHaveText(chosen)
    await expect(form.root.getByRole('radio', { name: 'Opțional' })).toBeChecked()
    await expect(form.name).toHaveValue(name)

    await form.submit.click()
    await form.expectClosed()
    await expect.poll(() => documentsNamed(project.id, name).length).toBe(1)
    expect(onlyDocument(project.id, name)).toMatchObject({
      is_outgoing: false, requirement_type: 'optional', deadline: dayString(day), files: [],
    })
  })

  test('A5: termenul completat înainte de bifă nu ajunge pe document', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'fara-termen'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const name = 'Document fără termen ' + tag()
    await form.deadline.click()
    await new DatePickerPanel(page, form.root.getByRole('dialog', { name: 'Termen limită' })).pick(midNextMonth(todayIn('Europe/Bucharest')))
    await fillSent(form, name, [testFile('Ghid.pdf')])
    const [request] = await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith(`/projects/${project.id}/document-requests`)),
      form.submit.click(),
    ])
    expect(Object.keys(request.postDataJSON())).not.toEqual(expect.arrayContaining(['deadline_at']))
    expect(Object.keys(request.postDataJSON())).not.toEqual(expect.arrayContaining(['requirement_type']))
    await form.expectClosed()
    expect(onlyDocument(project.id, name)).toMatchObject({ is_outgoing: true, deadline: null, requirement_type: 'optional' })
  })

  test('A6: fără fișier, documentul nu se poate trimite, nici cu Enter', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'fara-fisier'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const sent: string[] = []
    page.on('request', r => { if (r.method() === 'POST' && r.url().includes(`/projects/${project.id}/document-requests`)) sent.push(r.url()) })
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const name = 'Document fără fișier ' + tag()
    await form.outgoing.check()
    await form.name.fill(name)
    await expect(form.needsFile).toBeVisible()
    await expect(form.submit).toBeDisabled()
    await form.name.press('Enter')
    await form.root.locator('form').evaluate((el: HTMLFormElement) => el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })))
    await page.waitForTimeout(500)
    await expect(form.root).toBeVisible()
    expect(sent).toEqual([])

    // Un fișier scos aduce mesajul înapoi; unul ales îl ia.
    const file = testFile('Ghid.pdf')
    await form.files.setInputFiles([file])
    await expect(form.needsFile).toHaveCount(0)
    await expect(form.submit).toBeEnabled()
    await form.removeFile(file.name).click()
    await expect(form.needsFile).toBeVisible()
    await expect(form.submit).toBeDisabled()
    expect(documentsNamed(project.id, name)).toEqual([])
  })

  test('A7: fișierele nepotrivite sunt refuzate cu motivul lor; cel bun rămâne', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'fisiere-refuzate'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const good = testFile('Bun.pdf')
    await form.outgoing.check()
    await form.files.setInputFiles([testFile('Program.exe'), testFile('Prea mare.pdf', 25 * 1024 * 1024 + 1), good, good])
    await expect(form.root.getByText(/Program\.exe: Tip de fișier nepermis/)).toBeVisible()
    await expect(form.root.getByText(/Prea mare\.pdf: Fișierul depășește 25/)).toBeVisible()
    await expect(form.root.getByText(/Bun\.pdf: Fișier duplicat/)).toBeVisible()
    await expect(form.root.getByRole('button', { name: /^Elimină / })).toHaveCount(1)
    await expect(form.removeFile('Bun.pdf')).toBeVisible()
    await expect(form.needsFile).toHaveCount(0)
  })

  test('A8: închis cu Esc și redeschis, formularul e gol și bifa stinsă', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'redeschis'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const scope = table.activity(project.activities.get(ACTIVITY)!)
    const form = await RequestForm.openIn(page, scope)
    await fillSent(form, 'Ceva început', [testFile('Ghid.pdf')], 'Instrucțiuni începute')
    await page.keyboard.press('Escape')
    await form.expectClosed()
    await RequestForm.openIn(page, scope)
    await expect(form.root).toHaveAccessibleName('Cerere de document nouă')
    await expect(form.outgoing).not.toBeChecked()
    await expect(form.name).toHaveValue('')
    await expect(form.description).toHaveValue('')
    await expect(form.deadline).toBeVisible()
    await expect(form.root.getByRole('button', { name: /^Elimină / })).toHaveCount(0)
  })

  test('A9: cererea obișnuită are aceleași texte și trimite același corp ca înainte', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'cerere-obisnuita'))
    seeds.projects.add(project.id)
    const activityId = project.activities.get(ACTIVITY)!
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(activityId))
    await expect(form.root).toHaveAccessibleName('Cerere de document nouă')
    await expect(form.root).toHaveAccessibleDescription('Completează detaliile cererii pentru client.')
    // Singura schimbare: titlul are steluța de câmp obligatoriu (#148), ca fișierele documentului de trimis.
    await expect(form.root.locator('label[for="request-name"]')).toHaveText('Titlu document*')
    for (const label of ['Termen limită', 'Instrucțiuni', 'Tip cerință', 'Atașează modele (opțional)']) {
      await expect(form.root.getByText(label, { exact: true }).first(), label).toBeVisible()
    }
    await expect(form.submit).toHaveText('Trimite cerere')
    await expect(form.root.getByRole('radio', { name: 'Obligatoriu', exact: true })).toBeChecked()

    const post = (r: Request) => r.method() === 'POST' && r.url().endsWith(`/projects/${project.id}/document-requests`)
    const plain = 'Certificat ' + tag()
    await form.name.fill(plain)
    const [bare] = await Promise.all([page.waitForRequest(post), form.submit.click()])
    expect(bare.postDataJSON()).toEqual({
      name: plain, description: null, requirement_type: 'obligatoriu', deadline_at: null,
      attachments: [], attachment_path: null, attachment_original_name: null, activity_id: activityId,
    })
    await form.expectClosed()

    await RequestForm.openIn(page, table.activity(activityId))
    const full = 'Bilanț ' + tag()
    const day = midNextMonth(todayIn('Europe/Bucharest'))
    const model = testFile('Model bilanț.pdf')
    await form.name.fill(full)
    await form.description.fill('Pe ultimii trei ani.')
    await form.deadline.click()
    await new DatePickerPanel(page, form.root.getByRole('dialog', { name: 'Termen limită' })).pick(day)
    await form.root.getByRole('radio', { name: 'Opțional' }).check()
    await form.files.setInputFiles([model])
    const [withAll] = await Promise.all([page.waitForRequest(post), form.submit.click()])
    const body = withAll.postDataJSON()
    const path = body.attachments[0].storage_path
    expect(path).toMatch(new RegExp(`^${project.id}/cereri/`))
    expect(body).toEqual({
      name: full, description: 'Pe ultimii trei ani.', requirement_type: 'optional', deadline_at: dayString(day),
      attachments: [{ storage_path: path, original_name: model.name, mime_type: model.mimeType, file_size: model.buffer.length }],
      attachment_path: path, attachment_original_name: model.name, activity_id: activityId,
    })
    await form.expectClosed()
    expect(onlyDocument(project.id, full)).toMatchObject({ is_outgoing: false, visibility: 'draft', requirement_type: 'optional' })
    expect(auditOf(onlyDocument(project.id, full).id)[0].description).toContain(`a adăugat cererea de document "${full}" în proiectul`)
  })

  test('A10: două apăsări în aceeași clipă fac un singur document', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'dublu-clic'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const posts: string[] = []
    page.on('request', r => { if (r.method() === 'POST' && r.url().includes(`/projects/${project.id}/document-requests`)) posts.push(new URL(r.url()).pathname.split('/').pop()!) })
    const table = await openProject(page, project)
    const scope = table.activity(project.activities.get(ACTIVITY)!)

    const form = await RequestForm.openIn(page, scope)
    const first = 'Dublu clic ' + tag()
    await fillSent(form, first, [testFile('Ghid.pdf')])
    await form.submit.dblclick()
    await form.expectClosed()
    await expect(toast(page, ADDED)).toBeVisible()

    // Două evenimente în același cadru, înainte ca React să apuce să dezactiveze butonul.
    await RequestForm.openIn(page, scope)
    const second = 'Două apăsări ' + tag()
    await fillSent(form, second, [testFile('Ghid.pdf')])
    await form.submit.evaluate((el: HTMLButtonElement) => { el.click(); el.click() })
    await form.expectClosed()
    await page.waitForTimeout(800)
    expect(documentsNamed(project.id, first)).toHaveLength(1)
    expect(documentsNamed(project.id, second)).toHaveLength(1)
    expect(posts).toEqual(['init', 'document-requests', 'init', 'document-requests'])
  })

  test('A12: după salvare, formularul se poate folosi imediat, fără să aștepte reîncărcarea listei', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'imediat'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const scope = table.activity(project.activities.get(ACTIVITY)!)
    const form = await RequestForm.openIn(page, scope)
    const names = ['Primul ' + tag(), 'Al doilea ' + tag()]
    await fillSent(form, names[0], [testFile('Unu.pdf')])
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    await page.route(/\/api\/projects\/[^/]+\/document-requests$/, async route => {
      if (route.request().method() === 'GET') await held
      await route.fallback()
    })
    await form.submit.click()
    await form.expectClosed()
    await RequestForm.openIn(page, scope)
    await expect(form.submit).toHaveText('Trimite cerere')
    await page.keyboard.press('Escape')
    await form.expectClosed()
    await RequestForm.openIn(page, scope)
    await fillSent(form, names[1], [testFile('Doi.pdf')])
    await form.submit.click()
    await form.expectClosed()
    release()
    for (const name of names) await expect(table.request(onlyDocument(project.id, name).id)).toBeVisible()
  })

  test('A13: două documente la rând rămân amândouă, chiar dacă prima reîncărcare a listei sosește ultima', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'suprapuse'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const scope = table.activity(project.activities.get(ACTIVITY)!)
    const names = ['Primul ' + tag(), 'Al doilea ' + tag()]
    let release = () => {}
    const held = new Promise<void>(resolve => { release = resolve })
    let reloads = 0
    let late = () => {}
    const delivered = new Promise<void>(resolve => { late = resolve })
    await page.route(/\/api\/projects\/[^/]+\/document-requests$/, async route => {
      if (route.request().method() !== 'GET' || reloads++ > 0) return route.fallback()
      // Citită înainte de al doilea document, dar livrată după reîncărcarea lui.
      const response = await route.fetch()
      await held
      await route.fulfill({ response })
      late()
    })
    for (const name of names) {
      const form = await RequestForm.openIn(page, scope)
      await fillSent(form, name, [testFile('Fișier.pdf')])
      await form.submit.click()
      await form.expectClosed()
      await expect.poll(() => reloads).toBeGreaterThan(names.indexOf(name))
    }
    for (const name of names) await expect(table.request(onlyDocument(project.id, name).id)).toBeVisible()
    release()
    await delivered
    await page.waitForTimeout(700)
    for (const name of names) await expect(table.request(onlyDocument(project.id, name).id)).toBeVisible()
  })

  for (const [step, pattern, method] of [
    ['pregătirea încărcării', '**/document-requests/attachment/init', 'POST'],
    ['încărcarea', '**/storage/v1/object/upload/sign/**', 'PUT'],
    ['salvarea', /\/api\/projects\/[^/]+\/document-requests$/, 'POST'],
  ] as const) {
    test(`A11: când pică ${step}, formularul rămâne completat și a doua încercare reușește`, async ({ team, as, seeds }) => {
      const project = await seedProject(projectSeed(team, 'pica'))
      seeds.projects.add(project.id)
      const page = await as(team.senior)
      const table = await openProject(page, project)
      const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
      const name = 'Document reîncercat ' + tag()
      const file = testFile('Ghid.pdf')
      await fillSent(form, name, [file], 'Citește înainte.')

      let failures = 0
      await page.route(pattern, async route => {
        if (route.request().method() !== method || failures > 0) return route.fallback()
        failures++
        await route.fulfill({ status: 500, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: '{"error":"defect de test"}' })
      })
      await form.submit.click()
      await expect(toast(page, 'Nu am putut salva documentul. Reîncearcă.')).toBeVisible()
      expect(failures).toBe(1)
      await expect(form.root).toBeVisible()
      await expect(form.outgoing).toBeChecked()
      await expect(form.name).toHaveValue(name)
      await expect(form.description).toHaveValue('Citește înainte.')
      await expect(form.removeFile(file.name)).toBeVisible()
      expect(documentsNamed(project.id, name)).toEqual([])

      await expect(form.submit).toBeEnabled()
      await form.submit.click()
      await form.expectClosed()
      await expect(toast(page, ADDED)).toBeVisible()
      const doc = onlyDocument(project.id, name)
      expect(await storedSha(doc.files[0].path)).toBe(sha(file.buffer))
    })
  }
})

// ─── B. Ce vede clientul ─────────────────────────────────────────────────────

test.describe('Flux 15 B — ce vede clientul', () => {
  test('B1: un document în pregătire nu se vede și nu se descarcă', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'doc-in-pregatire', { name: 'Model nepublicat', visibility: 'draft' })
    seeds.projects.add(project.id)
    const page = await as(team.client)
    await expectHiddenFromClient(team.client, page, project, { id: sent.id, name: 'Model nepublicat' })
    const table = await openProject(page, project)
    await expect(table.activityLine(project.activities.get(ACTIVITY)!).locator('[data-sent-count]')).toHaveCount(0)
  })

  for (const [level, reason] of [['activitatea', /activitatea/], ['faza', /faza/]] as const) {
    test(`B2: publicat, dar cu ${level} în pregătire, rămâne ascuns clientului și „De trimis” la echipă`, async ({ team, as, seeds }) => {
      const { project, sent } = await seedWithClientDocument(team, 'parinte-in-pregatire', { name: 'Model ascuns' }, {
        phases: [
          { name: PHASE, visibility: level === 'faza' ? 'draft' : 'published', activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, visibility: level === 'activitatea' ? 'draft' : 'published' }] },
          { name: 'Fază vizibilă', activities: [{ name: 'Altceva', assignedTo: team.senior.id, deadline: FAR }] },
        ],
      })
      seeds.projects.add(project.id)
      const page = await as(team.junior)
      const table = await openProject(page, project)
      const row = table.request(sent.id)
      await expect(row.getByText('De trimis', { exact: true })).toBeVisible()
      await expect(row.getByText('Trimis clientului', { exact: true })).toHaveCount(0)
      const eye = row.locator('[data-client-visibility="hidden"]')
      await expect(eye).toBeVisible()
      await expect(eye).toHaveAttribute('data-tooltip', reason)
      await expect(row.locator('[data-tooltip]').filter({ hasText: /^De trimis$/ }).first()).toHaveAttribute('data-tooltip', reason)
      await expectHiddenFromClient(team.client, await as(team.client), project, { id: sent.id, name: 'Model ascuns' })
    })
  }

  test('B3: cu toate publicate, clientul îl vede sub activitate și descarcă ambele fișiere', async ({ team, as, seeds }) => {
    const description = 'Citește contractul și semnează fiecare pagină.\nAdu originalul la întâlnirea de luni, împreună cu buletinul administratorului și cu ștampila firmei.'
    const files = [testFile('Contract.pdf'), testFile('Anexa 1.docx')]
    const { project, sent } = await seedWithClientDocument(team, 'doc-publicat', { name: 'Model de contract', description, files })
    seeds.projects.add(project.id)
    const page = await as(team.client)
    const table = await openProject(page, project)
    const row = table.activity(project.activities.get(ACTIVITY)!).locator(`#request-${sent.id}`)
    await expect(row.getByText('De la consultant', { exact: true })).toBeVisible()
    await expect(row).toContainText('2 fișiere')
    await expect(row).toContainText('Fără termen')
    await expect(row.getByRole('button', { name: /Încarcă/ })).toHaveCount(0)
    await expect(page.getByRole('region', { name: 'Documente de la consultant', exact: true })).toHaveCount(0)

    await row.getByRole('button', { name: 'Model de contract', exact: true }).click()
    const window = sentWindow(page, 'Model de contract')
    await expect(window.getByText('De la consultant', { exact: true })).toBeVisible()
    expect(await window.locator('p.whitespace-pre-line').innerText()).toBe(description)
    await expect(window.getByText(/[Tt]ermen/)).toHaveCount(0)
    await expect(window.getByRole('button', { name: /Încarcă|Șterge/ })).toHaveCount(0)
    for (const file of files) {
      expect(await clickDownload(page, sentDownload(window, file.name)), file.name).toBe(sha(file.buffer))
    }
  })

  test('B4: clientul altui proiect e refuzat la citire și la descărcare', async ({ team, seeds }) => {
    chromiumOnly()
    const registry = new AccountRegistry('altclient')
    try {
      const stranger = await registry.create('client', 'E2E122 Altă Firmă')
      const { project, sent } = await seedWithClientDocument(team, 'client-strain', { name: 'Model privat' })
      const own = await seedProject({ ...projectSeed(team, 'proiectul-strainului'), client: stranger })
      seeds.projects.add(project.id).add(own.id)
      expect((await api(stranger, 'GET', `/api/projects/${own.id}/document-requests`)).status).toBe(200)
      expect([403, 404]).toContain((await api(stranger, 'GET', `/api/projects/${project.id}/document-requests`)).status)
      expect([403, 404]).toContain((await downloadSha(stranger, sent.id)).status)
      expect(JSON.stringify((await api(stranger, 'GET', '/api/my-document-requests')).json)).not.toContain(sent.id)
      expect((await downloadSha(team.client, sent.id)).sha).toBe(sha(sent.files[0].buffer))
      for (const id of [project.id, own.id]) { await sweepProjectStorage(id); await service.from('projects').delete().eq('id', id); seeds.projects.delete(id) }
    } finally {
      await registry.cleanup()
    }
  })

  test('B5: publicarea din rând schimbă eticheta în „Trimis clientului”', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'publicare-din-rand', { name: 'Model de publicat', visibility: 'draft' })
    seeds.projects.add(project.id)
    const page = await as(team.junior)
    const table = await openProject(page, project)
    const row = table.request(sent.id)
    await expect(row.getByText('De trimis', { exact: true })).toBeVisible()
    await row.getByRole('switch').click()
    const confirm = new ConfirmDialog(page, 'Publică documentul?')
    await confirm.expectOpen()
    await confirm.confirm('Publică')
    await expect(toast(page, 'Documentul a fost publicat.')).toBeVisible()
    await expect(row.getByText('Trimis clientului', { exact: true })).toBeVisible()
    await expect(row.getByText('De trimis', { exact: true })).toHaveCount(0)
    await expect(row.locator('[data-client-visibility="visible"]')).toBeVisible()
    expect(onlyDocument(project.id, 'Model de publicat').visibility).toBe('published')

    const client = await openProject(await as(team.client), project)
    await expect(client.request(sent.id).getByText('De la consultant', { exact: true })).toBeVisible()
  })
})

// ─── C. Acțiunile în bloc ────────────────────────────────────────────────────

test.describe('Flux 15 C — acțiunile în bloc', () => {
  test('C1: „Pregătește pentru client” publică faza cu cererea și documentul ei', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'pregateste', { name: 'Model de contract', visibility: 'draft' }, {
      phases: [{ name: PHASE, visibility: 'draft', activities: [{ name: ACTIVITY, visibility: 'draft', assignedTo: team.senior.id, deadline: FAR, requests: [{ name: 'Certificat', visibility: 'draft', deadline: FAR }] }] }],
    })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.chooseFromMenu(`Acțiuni pentru faza ${PHASE}`, 'Pregătește pentru client')
    const dialog = page.getByTestId('dialog-publicare')
    await expect(dialog.getByText(/^Se publică: 4/)).toBeVisible()
    await expect(dialog).toContainText('1 document')
    await expect(dialog.locator('[data-publish-group]')).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Publică 4', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(table.request(sent.id).getByText('Trimis clientului', { exact: true })).toBeVisible()
    expect(sql(`select string_agg(visibility, ',') from document_requirements where project_id=${q(project.id)}`)).toBe('published,published')
    expect(onlyDocument(project.id, 'Model de contract')).toMatchObject({ deadline: null, assigned_to: null, visibility: 'published' })
  })

  test('C2: într-o selecție mixtă, documentul e sărit la termen și responsabil, dar se publică', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'selectie-mixta', { name: 'Model de contract', visibility: 'draft' }, {
      phases: [{ name: PHASE, activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, requests: [{ name: 'Certificat', visibility: 'draft' }] }] }],
    })
    seeds.projects.add(project.id)
    const requestId = project.requests.get('Certificat')!
    const state = (id: string) => sql(`select coalesce(to_char(deadline_at at time zone 'UTC','YYYY-MM-DD'),'-')||' '||coalesce(assigned_to::text,'-')||' '||visibility from document_requirements where id=${q(id)}`)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.activity(project.activities.get(ACTIVITY)!).getByRole('checkbox', { name: `Selectează toate cererile și documentele activității ${ACTIVITY}` }).check()
    await expect(page.getByRole('checkbox', { name: 'Selectează documentul Model de contract' })).toBeChecked()
    await expect(page.getByRole('checkbox', { name: 'Selectează cererea Certificat' })).toBeChecked()
    const bar = page.getByTestId('bara-selectie')
    await expect(bar).toContainText('Selectate: 2')

    await bar.getByRole('button', { name: 'Termen', exact: true }).click()
    await page.getByRole('dialog', { name: /Termen pentru/ }).getByRole('button', { name: 'Peste 2 săptămâni' }).click()
    await expect(toast(page, /Am pus termenul .*Am sărit 1 — nu se aplică \(fază sau document trimis\): 1\./)).toBeVisible()
    const day = dayString(addDays(todayIn('Europe/Bucharest'), 14))
    expect(state(requestId)).toBe(`${day} - draft`)
    expect(state(sent.id)).toBe('- - draft')
    await page.getByRole('button', { name: 'Anulează', exact: true }).click()
    await expect.poll(() => state(requestId)).toBe('- - draft')

    await bar.getByRole('button', { name: 'Responsabil', exact: true }).click()
    await page.getByRole('dialog', { name: /Responsabil pentru/ }).getByRole('option', { name: team.junior.fullName }).click()
    await expect(toast(page, /Am atribuit .*Am sărit 1 — nu se aplică \(fază sau document trimis\): 1\./)).toBeVisible()
    expect(state(requestId)).toBe(`- ${team.junior.id} draft`)
    expect(state(sent.id)).toBe('- - draft')
    await page.getByRole('button', { name: 'Anulează', exact: true }).click()
    await expect.poll(() => state(requestId)).toBe('- - draft')

    // Cererea fără termen rămâne în pregătire; documentul n-are nevoie de termen.
    await bar.getByRole('button', { name: 'Publică…', exact: true }).click()
    const dialog = page.getByTestId('dialog-publicare')
    await expect(dialog.getByText(/^Se publică: 1/)).toBeVisible()
    await expect(dialog.locator('[data-publish-group="Fără termen"]')).toContainText('Certificat')
    await dialog.getByRole('button', { name: 'Publică 1', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(table.request(sent.id).getByText('Trimis clientului', { exact: true })).toBeVisible()
    expect(state(requestId)).toBe('- - draft')
    expect(state(sent.id)).toBe('- - published')
  })

  test('C3: documentul intră în „Vizibil clientului” și în „Doar ce nu vede clientul”', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'numarat', { name: 'Model de contract', visibility: 'draft' }, {
      phases: [{ name: PHASE, activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, requests: [{ name: 'Certificat', deadline: FAR }] }] }],
    })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const count = table.group(PHASE).locator('[data-visibility-count]')
    await expect(count).toHaveAttribute('data-visibility-count', '3 din 4')
    const filter = page.getByRole('checkbox', { name: 'Doar ce nu vede clientul' })
    await filter.check()
    await expect(table.request(sent.id)).toBeVisible()
    await expect(table.request(project.requests.get('Certificat')!)).toHaveCount(0)
    await filter.uncheck()
    await table.request(sent.id).getByRole('switch').click()
    await new ConfirmDialog(page, 'Publică documentul?').confirm('Publică')
    await expect(count).toHaveAttribute('data-visibility-count', '4 din 4')
    await filter.check()
    await expect(table.request(sent.id)).toHaveCount(0)
  })
})

// ─── D. Emailuri ─────────────────────────────────────────────────────────────

test.describe('Flux 15 D — emailuri', () => {
  const mentioning = (since: number, text: string) => emailsSince(since).filter(mail => JSON.stringify(mail.body ?? {}).includes(text))

  test('D1: adăugarea și publicarea nu trimit nimic; „Anunță clientul” trimite un singur email', async ({ team, as, seeds }) => {
    chromiumOnly()
    const project = await seedProject(projectSeed(team, 'anunta'))
    seeds.projects.add(project.id)
    const since = Date.now()
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const name = 'Model de anunțat ' + tag()
    await fillSent(form, name, [testFile('Model.pdf')])
    await form.submit.click()
    await form.expectClosed()
    const doc = onlyDocument(project.id, name)
    await table.request(doc.id).getByRole('switch').click()
    await new ConfirmDialog(page, 'Publică documentul?').confirm('Publică')
    await expect(toast(page, 'Documentul a fost publicat.')).toBeVisible()
    await page.waitForTimeout(1500)
    expect(mentioning(since, project.title).concat(mentioning(since, name)), 'niciun email înainte de „Anunță clientul”').toEqual([])

    await page.getByRole('button', { name: 'Anunță clientul despre actualizări' }).click()
    await new ConfirmDialog(page, 'Anunță clientul despre actualizări?').confirm('Trimite email')
    await expect(toast(page, 'Clientul a fost anunțat prin email.')).toBeVisible()
    const mails = mentioning(since, project.title)
    expect(mails).toHaveLength(1)
    expect([mails[0].body?.to].flat()).toEqual([team.client.email])
    expect(mails[0].body?.html).toMatch(new RegExp(`${name} <span[^>]*>— Document nou disponibil</span>`))
    expect(mails[0].body?.html).not.toContain('Cerere nouă de document')
  })

  test('D2: cron-ul amintește de cerere, nu și de documentul din aceeași activitate', async ({ team, seeds }) => {
    chromiumOnly()
    const secret = env.CRON_SECRET || process.env.CRON_SECRET
    test.skip(!secret, 'CRON_SECRET lipsește din fișierul de mediu al testelor')
    const soon = dayString(addDays(todayIn('Europe/Bucharest'), 1)) + 'T00:00:00.000Z'
    const request = 'Certificat fiscal ' + tag()
    const document = 'Model de completat ' + tag()
    const { project, sent } = await seedWithClientDocument(team, 'remindere', { name: document }, {
      phases: [{ name: PHASE, activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, requests: [{ name: request, deadline: soon }] }] }],
    })
    seeds.projects.add(project.id)
    const since = Date.now()
    const res = await fetch(new URL('/api/cron/deadline-reminders', env.E2E_BASE_URL), { headers: { Authorization: 'Bearer ' + secret } })
    expect(res.status).toBe(200)
    await expect.poll(() => mentioning(since, request).length).toBeGreaterThanOrEqual(1)
    expect(mentioning(since, request).some(mail => [mail.body?.to].flat().includes(team.client.email)), 'reminderul clientului').toBe(true)
    expect(mentioning(since, document)).toEqual([])
    expect(mentioning(since, sent.id)).toEqual([])
  })
})

// ─── E. Pagina clientului și „Cereri generale” ───────────────────────────────

test.describe('Flux 15 E — pagina clientului și „Cereri generale”', () => {
  test('E1: din „Documente recente” clientul ajunge la activitatea documentului', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'recente', { name: 'Model din recente' })
    seeds.projects.add(project.id)
    const page = await as(team.client)
    await openClientDrawer(page)
    await page.getByRole('link', { name: /Model din recente/ }).click()
    await expect(page).toHaveURL(new RegExp(`/projects/${project.id}\\?.*document=${sent.id}`))
    const table = new ProjectTablePage(page)
    const row = table.activity(project.activities.get(ACTIVITY)!).locator(`#request-${sent.id}`)
    await expect(row).toBeVisible()
    await expect(row).toBeInViewport()
  })

  for (const filtered of [false, true]) {
    test(`${filtered ? 'E3' : 'E2'}: din „Cereri generale”${filtered ? ' filtrat' : ''}, documentul ajunge în grupul lui și e scos în evidență`, async ({ team, as, seeds }) => {
      const project = await seedProject(projectSeed(team, 'general', { general: [{ name: 'Act constitutiv', deadline: FAR }] }))
      seeds.projects.add(project.id)
      const page = await as(team.senior)
      const table = await openProject(page, project, null)
      const general = table.group('Cereri generale')
      if (filtered) {
        await table.sidebar.getByText('Cereri generale', { exact: true }).click()
        await expect(table.group(PHASE)).toHaveCount(0)
      }
      const form = await RequestForm.openIn(page, general)
      await expect(form.root.getByText(`Apare la „${SENT_GROUP}”.`)).toBeVisible()
      const name = 'Ghid general ' + tag()
      await fillSent(form, name, [testFile('Ghid.pdf')], 'De citit înainte de prima întâlnire.')
      await form.submit.click()
      await form.expectClosed()
      const doc = onlyDocument(project.id, name)
      expect(doc.activity_id).toBeNull()

      const row = table.group(SENT_GROUP).locator(`#request-${doc.id}`)
      await expect(row).toBeVisible()
      await expect(row).toBeInViewport()
      await expect(row).toContainText('De citit înainte de prima întâlnire.')
      // Rândul primește conturul de „aici e”, ca la orice link spre un element.
      await expect.poll(() => row.evaluate(el => el.getAnimations().length)).toBeGreaterThan(0)
      if (filtered) {
        await expect(general).toHaveCount(0)
        await expect(table.group(PHASE)).toHaveCount(0)
        await expect(table.showAll).toBeVisible()
      } else {
        await expect(general).toBeVisible()
        await expect(general).not.toContainText(name)
        await expect(table.group(PHASE)).toBeVisible()
      }
    })
  }

  test('E5: formularul redeschis din „Cereri generale” nu dispare când se reîncarcă lista', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'general-doua', { general: [{ name: 'Act constitutiv', deadline: FAR }] }))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project, null)
    const general = table.group('Cereri generale')
    await table.sidebar.getByText('Cereri generale', { exact: true }).click()
    await expect(table.group(PHASE)).toHaveCount(0)
    const names = ['Primul ghid ' + tag(), 'Al doilea ghid ' + tag()]
    const form = await RequestForm.openIn(page, general)
    await fillSent(form, names[0], [testFile('Unu.pdf')])
    const reload = await holdReload(page)
    await form.submit.click()
    await form.expectClosed()
    await RequestForm.openIn(page, general)
    await fillSent(form, names[1], [testFile('Doi.pdf')])
    await reload()
    await expect(form.name).toHaveValue(names[1])
    await expect(form.root.getByText('Doi.pdf', { exact: true })).toBeVisible()
    await form.submit.click()
    await form.expectClosed()
    // Abia acum pagina trece pe grupul unde stau amândouă.
    for (const name of names) await expect(table.group(SENT_GROUP).locator(`#request-${onlyDocument(project.id, name).id}`)).toBeVisible()
    await expect(general).toHaveCount(0)
  })

  test('E7: o cerere deschisă între timp nu se închide când apare documentul adăugat', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'general-fereastra', { general: [{ name: 'Act constitutiv', deadline: FAR }] }))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project, null)
    const general = table.group('Cereri generale')
    await table.sidebar.getByText('Cereri generale', { exact: true }).click()
    await expect(table.group(PHASE)).toHaveCount(0)
    const form = await RequestForm.openIn(page, general)
    const name = 'Ghid ' + tag()
    await fillSent(form, name, [testFile('Ghid.pdf')])
    const reload = await holdReload(page)
    await form.submit.click()
    await form.expectClosed()
    await table.request(project.requests.get('Act constitutiv')!).getByText('Act constitutiv', { exact: true }).first().click()
    const title = page.getByRole('heading', { name: 'Act constitutiv', exact: true, level: 2 })
    await expect(title).toBeVisible()
    await reload()
    await expect(title).toBeVisible()
    await expect(table.group(SENT_GROUP)).toHaveCount(0)
    expect(onlyDocument(project.id, name).activity_id).toBeNull()
  })

  test('E6: cine a trecut între timp pe altă fază rămâne acolo', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'general-plecat', { general: [{ name: 'Act constitutiv', deadline: FAR }] }))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project, null)
    await table.sidebar.getByText('Cereri generale', { exact: true }).click()
    await expect(table.group(PHASE)).toHaveCount(0)
    const form = await RequestForm.openIn(page, table.group('Cereri generale'))
    const name = 'Ghid ' + tag()
    await fillSent(form, name, [testFile('Ghid.pdf')])
    const reload = await holdReload(page)
    await form.submit.click()
    await form.expectClosed()
    await table.sidebar.getByText(PHASE, { exact: true }).first().click()
    await expect(table.group(PHASE)).toBeVisible()
    await reload()
    await expect(table.group(PHASE)).toBeVisible()
    await expect(table.group(SENT_GROUP)).toHaveCount(0)
    expect(onlyDocument(project.id, name).activity_id).toBeNull()
  })

  test('E4: „Trimite documente” avertizează și când fișierul e deja într-o activitate', async ({ team, as, seeds }) => {
    const { project } = await seedWithClientDocument(team, 'nume-dublu', { name: 'Model de contract', files: [testFile('Contract.pdf')] })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project, null)
    const form = await openSend(page, table)
    await form.files.setInputFiles([testFile('Contract.pdf')])
    await expect(form.root.getByText('Există deja un document trimis cu acest nume', { exact: true })).toBeVisible()
  })

  test('E8: „Trimite documente” stă jos și deschide formularul cererilor: titlu, instrucțiuni și mai multe fișiere într-un document', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'trimite-jos'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project, null)
    const group = table.group(SENT_GROUP)
    const button = group.getByRole('button', { name: 'Trimite documente', exact: true })
    await expect(button).toHaveCount(1)
    const form = await openSend(page, table)
    // Ca la „Modifică documentul”: e mereu document de trimis, deci fără bifă, termen sau tip.
    await expect(form.outgoing).toHaveCount(0)
    await expect(form.deadline).toHaveCount(0)
    await expect(form.types).toHaveCount(0)
    await expect(form.root.locator('label[for="request-name"]')).toHaveText('Titlu document*')
    await expect(form.root.getByText('Poți pune mai multe fișiere în același document', { exact: false })).toBeVisible()
    const name = 'Pachet de depunere ' + tag()
    await form.name.fill(name)
    await form.description.fill('Citește-le înainte de semnare.')
    await form.files.setInputFiles([testFile('Anexa 1.pdf'), testFile('Anexa 2.pdf')])
    await form.submit.click()
    await form.expectClosed()

    const doc = onlyDocument(project.id, name)
    expect(doc.is_outgoing).toBe(true)
    expect(doc.activity_id).toBeNull()
    expect(doc.description).toBe('Citește-le înainte de semnare.')
    expect(doc.files.map(file => file.name)).toEqual(['Anexa 1.pdf', 'Anexa 2.pdf'])
    const row = group.locator(`#request-${doc.id}`)
    await expect(row).toBeVisible()
    // Butonul rămâne sub rânduri, ca „Adaugă cerere de document nouă”.
    const [rowBox, buttonBox] = [await row.boundingBox(), await button.boundingBox()]
    expect(buttonBox!.y).toBeGreaterThanOrEqual(rowBox!.y + rowBox!.height - 1)
  })

  test('E9: numele dublu se caută în toate fișierele documentelor trimise; la modificare, nu în documentul însuși', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'nume-dublu-toate'))
    seeds.projects.add(project.id)
    const sent = await addSentDocument(project, null, { name: 'Procedura de achiziții', files: [testFile('Procedura.pdf'), testFile('Anexa achiziții.pdf')] })
    const page = await as(team.senior)
    const table = await openProject(page, project, null)

    // Al doilea fișier al unui document, nu doar primul.
    const form = await openSend(page, table)
    await form.files.setInputFiles([testFile('Anexa achiziții.pdf')])
    await expect(form.root.getByText('Există deja un document trimis cu acest nume', { exact: true })).toBeVisible()
    await form.root.getByRole('button', { name: 'Închide' }).click()
    await form.expectClosed()

    // Înlocuit în același document, fișierul cu același nume nu e „deja trimis”.
    await table.request(sent.id).hover()
    const edit = await openEdit(page, 'Procedura de achiziții')
    await edit.removeFile('Anexa achiziții.pdf').click()
    await edit.files.setInputFiles([testFile('Anexa achiziții.pdf', 900)])
    await expect(edit.root.getByText('Anexa achiziții.pdf', { exact: true })).toBeVisible()
    await expect(edit.root.getByText(/Există deja un document trimis|Ai ales deja un fișier/)).toHaveCount(0)
    // Unul rămas în listă, da.
    await edit.files.setInputFiles([testFile('Procedura.pdf', 900)])
    await expect(edit.root.getByText('Ai ales deja un fișier cu acest nume', { exact: true })).toBeVisible()
  })
})

// ─── F. Modificarea și ștergerea ─────────────────────────────────────────────

async function openEdit(page: Page, name: string) {
  await new ProjectTablePage(page).chooseFromMenu(`Acțiuni pentru documentul ${name}`, 'Modifică documentul')
  const form = new RequestForm(page)
  await expect(form.root).toHaveAccessibleName('Modifică documentul')
  return form
}

test.describe('Flux 15 F — modificarea și ștergerea', () => {
  for (const place of ['sub activitate', 'în grupul de jos'] as const) {
    test(`${place === 'sub activitate' ? 'F1' : 'F4'}: titlul, descrierea și fișierul modificate ${place} ajung la client`, async ({ team, as, seeds }) => {
      const project = await seedProject(projectSeed(team, 'modificare'))
      seeds.projects.add(project.id)
      const activity = place === 'sub activitate' ? ACTIVITY : null
      const sent = await addSentDocument(project, activity, { name: 'Model vechi', description: 'Descriere veche.' })
      const page = await as(team.senior)
      const table = await openProject(page, project, activity)
      await table.request(sent.id).hover()
      const form = await openEdit(page, 'Model vechi')
      await expect(form.outgoing).toHaveCount(0)
      await expect(form.deadline).toHaveCount(0)
      await expect(form.types).toHaveCount(0)
      await expect(form.name).toHaveValue('Model vechi')
      await expect(form.description).toHaveValue('Descriere veche.')
      const replacement = testFile('Model nou.pdf')
      await form.name.fill('Model nou')
      await form.description.fill('Descriere nouă.')
      await form.removeFile('Model vechi.pdf').click()
      await expect(form.submit).toBeDisabled()
      await form.files.setInputFiles([replacement])
      await form.submit.click()
      await form.expectClosed()
      await expect(table.request(sent.id)).toContainText('Model nou')
      await expect(table.request(sent.id)).toContainText('Descriere nouă.')

      const doc = onlyDocument(project.id, 'Model nou')
      expect(doc).toMatchObject({ id: sent.id, description: 'Descriere nouă.', is_outgoing: true, requirement_type: 'optional', is_mandatory: false, deadline: null, visibility: 'published' })
      expect(doc.files.map(file => file.name)).toEqual(['Model nou.pdf'])
      expect(doc.attachment_path).toBe(doc.files[0].path)

      const clientPage = await as(team.client)
      const client = await openProject(clientPage, project, activity)
      await client.request(sent.id).getByRole('button', { name: 'Model nou', exact: true }).click()
      const window = sentWindow(clientPage, 'Model nou')
      await expect(window).toContainText('Descriere nouă.')
      expect(await clickDownload(clientPage, sentDownload(window, 'Model nou.pdf'))).toBe(sha(replacement.buffer))
    })
  }

  test('F2: documentul nu poate rămâne fără fișiere, nici din interfață, nici prin API', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'fara-fisiere', { name: 'Model păstrat', files: [testFile('Unu.pdf'), testFile('Doi.pdf')] })
    seeds.projects.add(project.id)
    const before = onlyDocument(project.id, 'Model păstrat')
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Model păstrat')
    await form.removeFile('Unu.pdf').click()
    await expect(form.submit).toBeEnabled()
    await form.removeFile('Doi.pdf').click()
    await expect(form.needsFile).toBeVisible()
    await expect(form.submit).toBeDisabled()
    for (const body of [{ attachments: [] }, { attachment_path: null }, { attachments: [], attachment_path: before.attachment_path }, { name: 'Alt nume', attachments: [] }]) {
      const res = await api(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, body)
      expect(res.status, JSON.stringify(body)).toBe(400)
      expect(res.json.message).toBe('Trebuie atașat un fișier pentru documentul trimis clientului.')
    }
    expect(onlyDocument(project.id, 'Model păstrat')).toEqual(before)
  })

  test('F3: schimbarea titlului nu atinge fișierele', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'doar-titlul', { name: 'Titlu vechi', files: [testFile('Unu.pdf'), testFile('Doi.pdf')] })
    seeds.projects.add(project.id)
    const before = onlyDocument(project.id, 'Titlu vechi')
    const page = await as(team.junior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Titlu vechi')
    await form.name.fill('Titlu nou')
    await form.submit.click()
    await form.expectClosed()
    await expect(table.request(sent.id)).toContainText('Titlu nou')
    expect(onlyDocument(project.id, 'Titlu nou')).toEqual({ ...before, name: 'Titlu nou' } satisfies StoredDocument)
  })

  test('F5: fișa deschisă prin link are eticheta corectă, iar un fișier lipsă se reîncarcă', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'fisa', { name: 'Model din fișă', visibility: 'draft', description: 'De semnat.' })
    seeds.projects.add(project.id)
    const link = `/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${project.activities.get(ACTIVITY)}&document=${sent.id}`
    const page = await as(team.senior)
    await page.goto(link)
    const title = page.getByRole('heading', { name: 'Model din fișă', exact: true, level: 2 })
    await expect(title).toBeVisible()
    const header = title.locator('xpath=..')
    await expect(header.getByText('De trimis', { exact: true })).toBeVisible()
    await expect(header).not.toContainText('Opțional')
    await expect(page.getByRole('heading', { name: 'Fișier atașat', exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Elimină documentul' })).toHaveCount(0)

    const [path] = onlyDocument(project.id, 'Model din fișă').files.map(file => file.path)
    await service.storage.from('project-files').remove([path])
    sql(`update document_requirements set attachment_missing_at=now(), visibility='published' where id=${q(sent.id)}`)
    await page.goto(link)
    await expect(header.getByText('Trimis clientului', { exact: true })).toBeVisible()
    await expect(page.getByText('Document indisponibil', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Elimină documentul' })).toHaveCount(0)
    const again = testFile('Model reîncărcat.pdf')
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Reîncarcă documentul' }).click()])
    await chooser.setFiles([again])
    await expect(toast(page, 'Documentul a fost actualizat.')).toBeVisible()
    expect((await downloadSha(team.client, sent.id)).sha).toBe(sha(again.buffer))
    expect(onlyDocument(project.id, 'Model din fișă').is_outgoing).toBe(true)
  })

  test('F7: un fișier dispărut din storage rămâne marcat, nu le blochează pe celelalte și se poate înlocui', async ({ team, as, seeds }) => {
    const files = [testFile('Pierdut.pdf'), testFile('Bun.pdf')]
    const { project, sent } = await seedWithClientDocument(team, 'fisier-pierdut', { name: 'Model cu două fișiere', files })
    seeds.projects.add(project.id)
    const [lost] = onlyDocument(project.id, 'Model cu două fișiere').files
    await service.storage.from('project-files').remove([lost.path])
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const name = table.request(sent.id).getByRole('button', { name: 'Model cu două fișiere', exact: true })
    const window = sentWindow(page, 'Model cu două fișiere')
    const missing = (path: string) => sql(`select missing_at is not null from document_requirement_attachments where storage_path=${q(path)}`)

    // Descărcarea nereușită îl marchează doar pe el.
    await name.click()
    await sentDownload(window, 'Pierdut.pdf').click()
    await expect(sentFile(window, 'Pierdut.pdf')).toContainText('Indisponibil')
    expect(await clickDownload(page, sentDownload(window, 'Bun.pdf'))).toBe(sha(files[1].buffer))
    await window.getByRole('button', { name: 'Închide', exact: true }).click()

    // Un fișier adăugat alături: cel pierdut trece la coadă și rămâne marcat.
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Model cu două fișiere')
    await expect(form.root.getByText('Indisponibil', { exact: true })).toHaveCount(1)
    await expect(form.root.getByText('Fișierul marcat „Indisponibil” nu mai există. Elimină-l și alege altul.')).toBeVisible()
    await form.removeFile('Bun.pdf').click()
    await expect(form.needsFile, 'un fișier pierdut nu ține loc de fișier').toBeVisible()
    await expect(form.submit).toBeDisabled()
    const added = testFile('Nou.pdf')
    await form.files.setInputFiles([added])
    await form.submit.click()
    await form.expectClosed()
    const doc = onlyDocument(project.id, 'Model cu două fișiere')
    expect(doc.files.map(file => file.name)).toEqual(['Nou.pdf', 'Pierdut.pdf'])
    expect(doc.attachment_path).toBe(doc.files[0].path)
    expect([missing(doc.files[0].path), missing(lost.path)]).toEqual(['f', 't'])
    expect(sql(`select attachment_missing_at is null from document_requirements where id=${q(sent.id)}`)).toBe('t')

    // Redeschis fără reîncărcarea paginii, fișierul nou se descarcă.
    await name.click()
    expect(await clickDownload(page, sentDownload(window, 'Nou.pdf'))).toBe(sha(added.buffer))
    await expect(sentFile(window, 'Pierdut.pdf')).toContainText('Indisponibil')
    await window.getByRole('button', { name: 'Închide', exact: true }).click()
    await table.request(sent.id).hover()
    await openEdit(page, 'Model cu două fișiere')
    await form.removeFile('Pierdut.pdf').click()
    await form.submit.click()
    await form.expectClosed()
    expect(onlyDocument(project.id, 'Model cu două fișiere').files.map(file => file.name)).toEqual(['Nou.pdf'])
  })

  test('F8: în fișă, un fișier lipsă nu le ascunde pe celelalte, iar reîncărcarea îl înlocuiește doar pe el', async ({ team, as, seeds }) => {
    const files = [testFile('Bun.pdf'), testFile('Pierdut.pdf'), testFile('Al treilea.pdf')]
    const { project, sent } = await seedWithClientDocument(team, 'fisa-multe', { name: 'Model cu trei fișiere', files })
    seeds.projects.add(project.id)
    const before = onlyDocument(project.id, 'Model cu trei fișiere')
    await service.storage.from('project-files').remove([before.files[1].path])
    const link = `/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${project.activities.get(ACTIVITY)}&document=${sent.id}`
    const row = (page: Page, name: string) => page.getByText(name, { exact: true }).locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]')

    // Descărcarea nereușită îl marchează doar pe el; clientul le ia pe celelalte.
    const clientPage = await as(team.client)
    await clientPage.goto(link)
    await expect(clientPage.getByRole('heading', { name: 'Fișiere atașate (3)', exact: true })).toBeVisible()
    await row(clientPage, 'Pierdut.pdf').getByRole('button', { name: 'Descarcă', exact: true }).click()
    await expect(row(clientPage, 'Pierdut.pdf')).toContainText('Indisponibil')
    await expect(row(clientPage, 'Pierdut.pdf').getByRole('button')).toHaveCount(1)
    await expect(row(clientPage, 'Pierdut.pdf').getByRole('button', { name: 'Încearcă din nou', exact: true })).toBeVisible()
    await expect(clientPage.getByText('Momentan nu se poate descărca: „Pierdut.pdf”.')).toBeVisible()
    await expect(clientPage.getByRole('button', { name: /^Reîncarcă/ })).toHaveCount(0)
    for (const index of [0, 2]) {
      expect(await clickDownload(clientPage, row(clientPage, files[index].name).getByRole('button', { name: 'Descarcă', exact: true }))).toBe(sha(files[index].buffer))
    }

    const page = await as(team.senior)
    await page.goto(link)
    await expect(page.getByText('„Pierdut.pdf” nu mai există în storage. Reîncarcă-l; celelalte fișiere rămân neschimbate.')).toBeVisible()
    const again = testFile('Regăsit.pdf')
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Reîncarcă fișierul' }).click()])
    await chooser.setFiles([again])
    await expect(toast(page, 'Documentul a fost actualizat.')).toBeVisible()
    await expect(row(page, 'Regăsit.pdf').getByRole('button', { name: 'Descarcă', exact: true })).toBeVisible()
    await expect(page.getByText('Un fișier e indisponibil', { exact: true })).toHaveCount(0)

    const after = onlyDocument(project.id, 'Model cu trei fișiere')
    expect(after.files.map(file => file.name)).toEqual(['Bun.pdf', 'Regăsit.pdf', 'Al treilea.pdf'])
    for (const index of [0, 2]) {
      const { path, mime, size } = before.files[index]
      expect(after.files[index]).toMatchObject({ path, mime, size })
    }
    expect(after.attachment_path).toBe(before.attachment_path)
    expect((await downloadSha(team.client, sent.id, after.files[1].id)).sha).toBe(sha(again.buffer))
  })

  test('F9: și la un document făcut cu „Trimite documente”, fișierul dispărut rămâne marcat după modificare', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'trimis-vechi', { name: 'Trimis din antet' })
    seeds.projects.add(project.id)
    const lost = onlyDocument(project.id, 'Trimis din antet').files[0].path
    // „Trimite documente” scrie fișierul doar pe cerere, fără rând în lista de atașamente.
    sql(`delete from document_requirement_attachments where document_requirement_id=${q(sent.id)}`)
    await service.storage.from('project-files').remove([lost])
    expect((await downloadSha(team.client, sent.id)).status).toBe(404)

    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Trimis din antet')
    await expect(form.root.getByText('Indisponibil', { exact: true })).toBeVisible()
    const added = testFile('Nou.pdf')
    await form.files.setInputFiles([added])
    await form.submit.click()
    await form.expectClosed()
    const doc = onlyDocument(project.id, 'Trimis din antet')
    expect(doc.files.map(file => file.path)).toEqual([doc.attachment_path, lost])
    expect(sql(`select string_agg((missing_at is not null)::text, ',' order by order_index) from document_requirement_attachments where document_requirement_id=${q(sent.id)}`)).toBe('false,true')
    expect((await downloadSha(team.client, sent.id)).sha).toBe(sha(added.buffer))
  })

  test('F10: a doua reîncărcare, pornită de pe o listă veche, nu o scoate pe prima', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'doua-lipsa', { name: 'Model cu două lipsă', files: [testFile('Unu.pdf'), testFile('Doi.pdf')] })
    seeds.projects.add(project.id)
    const files = () => onlyDocument(project.id, 'Model cu două lipsă').files
    const lost = files()
    await service.storage.from('project-files').remove(lost.map(file => file.path))
    for (const file of lost) expect((await downloadSha(team.client, sent.id, file.id)).status).toBe(404)
    const page = await as(team.senior)
    await page.goto(`/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${project.activities.get(ACTIVITY)}&document=${sent.id}`)
    await expect(page.getByText('Nu mai există în storage: „Unu.pdf”, „Doi.pdf”. Reîncarcă-le pe rând, în ordinea asta.')).toBeVisible()
    const upload = async (file: TestFile, status: number) => {
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: 'Reîncarcă fișierul' }).click()])
      const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes(sent.id))
      await chooser.setFiles([file])
      expect((await saved).status()).toBe(status)
    }
    // Reîncărcarea listei pică, deci pagina rămâne cu fișierele vechi.
    const list = /\/api\/projects\/[^/]+\/document-requests$/
    await page.route(list, route => route.request().method() === 'GET' ? route.fulfill({ status: 500, body: '{}' }) : route.fallback())
    const again = [testFile('Unu nou.pdf'), testFile('Doi nou.pdf')]
    await upload(again[0], 200)
    await expect(toast(page, 'Documentul a fost actualizat.')).toBeVisible()
    await page.unroute(list)
    await upload(again[1], 409)
    await expect(toast(page, 'Fișierele documentului s-au schimbat între timp.')).toBeVisible()
    expect(files().map(file => file.name), 'nu s-a pierdut nimic').toEqual(['Unu nou.pdf', 'Doi.pdf'])
    await expect(page.getByText('„Doi.pdf” nu mai există în storage. Reîncarcă-l; celelalte fișiere rămân neschimbate.')).toBeVisible()
    await upload(again[1], 200)
    await expect(page.getByRole('button', { name: 'Reîncarcă fișierul' })).toHaveCount(0)
    expect(files().map(file => file.name)).toEqual(again.map(file => file.name))
    for (const [index, file] of again.entries()) expect((await downloadSha(team.client, sent.id, files()[index].id)).sha).toBe(sha(file.buffer))
  })

  test('F11: clientul cu pagina deschisă primește fișierul pe care apasă și după ce echipa schimbă lista', async ({ team, as, seeds }) => {
    const files = [testFile('Primul.pdf'), testFile('Al doilea.pdf')]
    const { project, sent } = await seedWithClientDocument(team, 'pagina-deschisa', { name: 'Model schimbat', files })
    seeds.projects.add(project.id)
    const before = onlyDocument(project.id, 'Model schimbat').files
    const page = await as(team.client)
    const table = await openProject(page, project)
    await table.request(sent.id).getByRole('button', { name: 'Model schimbat', exact: true }).click()
    const window = sentWindow(page, 'Model schimbat')
    await expect(window).toBeVisible()

    const body = (list: typeof before) => ({ attachments: list.map(file => ({ storage_path: file.path, original_name: file.name, mime_type: file.mime, file_size: file.size })) })
    await must(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, body([before[1], before[0]]))
    expect(await clickDownload(page, sentDownload(window, 'Al doilea.pdf'))).toBe(sha(files[1].buffer))
    expect(await clickDownload(page, sentDownload(window, 'Primul.pdf'))).toBe(sha(files[0].buffer))
    // Un fișier scos din document nu se mai descarcă, și nici altul în locul lui;
    // fereastra deschisă trece singură pe lista de acum.
    await must(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, body([before[1]]))
    expect((await downloadSha(team.client, sent.id, before[0].id)).status).toBe(404)
    await sentDownload(window, 'Primul.pdf').click()
    await expect(sentFile(window, 'Primul.pdf')).toHaveCount(0)
    await expect(window.getByRole('heading', { name: 'Fișier atașat', exact: true })).toBeVisible()
    expect(await clickDownload(page, sentDownload(window, 'Al doilea.pdf'))).toBe(sha(files[1].buffer))
    // O legătură cu un fișier de șablon care nu mai există nu golește documentul.
    await must(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, { attachments: [{ storage_path: before[1].path, original_name: before[1].name, source_template_attachment_id: randomUUID() }] })
    expect(onlyDocument(project.id, 'Model schimbat').files.map(file => file.id)).toEqual([before[1].id])
  })

  test('F12: marcajul „lipsă” pus din greșeală dispare la reîncercare, în fereastră și în fișă, sau la salvarea listei', async ({ team, as, seeds }) => {
    const files = [testFile('Contract.pdf'), testFile('Anexă.pdf')]
    const { project, sent } = await seedWithClientDocument(team, 'marcat-gresit', { name: 'Model marcat greșit', files })
    seeds.projects.add(project.id)
    const [stored, other] = onlyDocument(project.id, 'Model marcat greșit').files
    const marked = () => sql(`select d.attachment_missing_at is not null or bool_or(a.missing_at is not null) from document_requirements d join document_requirement_attachments a on a.document_requirement_id=d.id where d.id=${q(sent.id)} group by d.id`)
    const mark = () => {
      sql(`update document_requirements set attachment_missing_at=now() where id=${q(sent.id)}`)
      sql(`update document_requirement_attachments set missing_at=now() where id=${q(stored.id)}`)
    }

    // Storage-ul nu răspunde o clipă, apoi fișierul e la locul lui.
    const page = await as(team.client)
    const table = await openProject(page, project)
    const window = sentWindow(page, 'Model marcat greșit')
    const contract = sentFile(window, 'Contract.pdf')
    await table.request(sent.id).getByRole('button', { name: 'Model marcat greșit', exact: true }).click()
    const bucket = service.storage.from('project-files')
    await bucket.remove([stored.path])
    await sentDownload(window, 'Contract.pdf').click()
    await expect(contract).toContainText('Indisponibil')
    expect((await bucket.upload(stored.path, files[0].buffer, { contentType: files[0].mimeType })).error).toBeNull()
    expect(await clickDownload(page, sentDownload(window, 'Contract.pdf'))).toBe(sha(files[0].buffer))
    await expect(contract).not.toContainText('Indisponibil')
    expect(marked()).toBe('f')

    mark()
    await page.goto(`/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${project.activities.get(ACTIVITY)}&document=${sent.id}`)
    await expect(page.getByText('Un fișier e indisponibil', { exact: true })).toBeVisible()
    expect(await clickDownload(page, page.getByRole('button', { name: 'Încearcă din nou', exact: true }))).toBe(sha(files[0].buffer))
    await expect(page.getByText('Un fișier e indisponibil', { exact: true })).toHaveCount(0)
    expect(marked()).toBe('f')

    mark()
    await must(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, { attachments: [stored, other].map(file => ({ storage_path: file.path, original_name: file.name })) })
    expect(marked()).toBe('f')
  })

  test('F13: un document rămas fără fișier disponibil se poate redenumi', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'redenumire-lipsa', { name: 'Model pierdut' })
    seeds.projects.add(project.id)
    const empty = await addSentDocument(project, ACTIVITY, { name: 'Model gol', files: [] })
    const [lost] = onlyDocument(project.id, 'Model pierdut').files
    await service.storage.from('project-files').remove([lost.path])
    expect((await downloadSha(team.client, sent.id)).status).toBe(404)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Model pierdut')
    await expect(form.needsFile).toHaveCount(0)
    await form.name.fill('Model redenumit')
    await form.submit.click()
    await form.expectClosed()
    const doc = onlyDocument(project.id, 'Model redenumit')
    expect(doc.files.map(file => file.id)).toEqual([lost.id])
    expect(sql(`select missing_at is not null from document_requirement_attachments where id=${q(lost.id)}`)).toBe('t')
    // Nici unul rămas fără nicio urmă de fișier, ca după vechiul „Elimină documentul”.
    await table.request(empty.id).hover()
    await openEdit(page, 'Model gol')
    await form.name.fill('Model gol redenumit')
    await form.submit.click()
    await form.expectClosed()
    expect(onlyDocument(project.id, 'Model gol redenumit').files).toEqual([])

    // Un fișier ales din greșeală și scos înapoi nu schimbă nimic.
    await table.request(sent.id).hover()
    await openEdit(page, 'Model redenumit')
    await form.files.setInputFiles([testFile('Greșit.pdf')])
    await form.removeFile('Greșit.pdf').click()
    await expect(form.submit).toBeEnabled()
    // Fișierul pierdut, scos din listă, trebuie înlocuit înainte de salvare.
    await form.removeFile('Model pierdut.pdf').click()
    await expect(form.needsFile).toBeVisible()
    await expect(form.submit).toBeDisabled()
  })

  test('F14: formularul de modificare se închide cu lista deja reîncărcată, deci a doua modificare pornește de la fișierele de acum', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'modificari-la-rand', { name: 'Model modificat de două ori', files: [testFile('Unu.pdf')] })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Model modificat de două ori')
    await form.files.setInputFiles([testFile('Doi.pdf')])
    const reload = await holdReload(page)
    const saved = page.waitForResponse(response => response.request().method() === 'PATCH' && response.url().includes(sent.id))
    await form.submit.click()
    expect((await saved).status()).toBe(200)
    await page.waitForTimeout(500)
    await expect(form.root).toBeVisible()
    await expect(form.submit).toBeDisabled()
    await reload()
    await form.expectClosed()
    await table.request(sent.id).hover()
    await openEdit(page, 'Model modificat de două ori')
    await expect(form.removeFile('Doi.pdf')).toBeVisible()
    await form.files.setInputFiles([testFile('Trei.pdf')])
    await form.submit.click()
    await form.expectClosed()
    expect(onlyDocument(project.id, 'Model modificat de două ori').files.map(file => file.name)).toEqual(['Unu.pdf', 'Doi.pdf', 'Trei.pdf'])
  })

  test('F15: fișierul adăugat între timp de un coleg nu dispare la salvare', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'doi-colegi', { name: 'Model la patru mâini', files: [testFile('Unu.pdf')] })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    const form = await openEdit(page, 'Model la patru mâini')
    await form.name.fill('Model final')

    // Colegul adaugă o anexă cât formularul e deschis.
    const other = await as(team.junior)
    const otherTable = await openProject(other, project)
    await otherTable.request(sent.id).hover()
    const otherForm = await openEdit(other, 'Model la patru mâini')
    await otherForm.files.setInputFiles([testFile('Anexă.pdf')])
    await otherForm.submit.click()
    await otherForm.expectClosed()

    await form.files.setInputFiles([testFile('Ghid.pdf')])
    await form.submit.click()
    await expect(toast(page, 'Fișierele documentului s-au schimbat între timp.')).toBeVisible()
    await expect(form.root).toBeVisible()
    await expect(form.name).toHaveValue('Model final')
    for (const name of ['Unu.pdf', 'Anexă.pdf', 'Ghid.pdf']) await expect(form.removeFile(name)).toBeVisible()
    await form.submit.click()
    await form.expectClosed()
    expect(onlyDocument(project.id, 'Model final').files.map(file => file.name)).toEqual(['Unu.pdf', 'Anexă.pdf', 'Ghid.pdf'])
  })

  test('F6: șters cu cuvântul „sterge”, dispare la echipă și la client, dar rămâne în audit', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'stergere', { name: 'Model de șters' })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.request(sent.id).hover()
    await table.chooseFromMenu('Acțiuni pentru documentul Model de șters', 'Șterge documentul')
    await expect(page.getByText('Documentul trimis clientului va fi eliminat din proiect. Istoricul acțiunii rămâne păstrat.')).toBeVisible()
    await confirmWithWord(page, /^Șterge din proiect$/)
    await expect(table.request(sent.id)).toHaveCount(0)
    await expect(table.activityLine(project.activities.get(ACTIVITY)!).locator('[data-sent-count]')).toHaveCount(0)
    expect(documentsNamed(project.id, 'Model de șters')).toEqual([])
    expect(auditOf(sent.id).at(-1)).toEqual({ action: 'delete', description: expect.stringContaining('a șters documentul trimis clientului "Model de șters"') })
    await expectHiddenFromClient(team.client, await as(team.client), project, { id: sent.id, name: 'Model de șters' })
  })
})

// ─── G. Coloana „Documente” ──────────────────────────────────────────────────

test.describe('Flux 15 G — coloana „Documente”', () => {
  test('G1: documentele trimise se numără separat de cereri; clientul le numără doar pe cele văzute', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'coloana', {
      phases: [{ name: PHASE, activities: [
        { name: 'Doar document', assignedTo: team.senior.id, deadline: FAR },
        { name: 'Cereri și document', assignedTo: team.senior.id, deadline: FAR, requests: [{ name: 'Certificat', deadline: FAR }, { name: 'Bilanț', deadline: FAR }] },
        { name: 'Goală', assignedTo: team.senior.id, deadline: FAR },
      ] }],
    }))
    seeds.projects.add(project.id)
    await addSentDocument(project, 'Doar document', { name: 'Model unu' })
    await addSentDocument(project, 'Cereri și document', { name: 'Model doi' })
    await addSentDocument(project, 'Cereri și document', { name: 'Model trei', visibility: 'draft' })

    const cell = (table: ProjectTablePage, activity: string) => table.activityLine(project.activities.get(activity)!)
    const team_ = await openProject(await as(team.senior), project, null)
    await expect(cell(team_, 'Doar document').locator('[data-sent-count]')).toHaveAttribute('data-sent-count', '1')
    await expect(cell(team_, 'Doar document').locator('[data-sent-count]').locator('xpath=ancestor::*[2]')).not.toContainText('—')
    await expect(cell(team_, 'Cereri și document').locator('[data-sent-count]')).toHaveAttribute('data-sent-count', '2')
    await expect(cell(team_, 'Cereri și document')).toContainText('0/2')
    await expect(cell(team_, 'Goală').locator('[data-sent-count]')).toHaveCount(0)

    const client = await openProject(await as(team.client), project, null)
    await expect(cell(client, 'Doar document').locator('[data-sent-count]')).toHaveAttribute('data-sent-count', '1')
    await expect(cell(client, 'Cereri și document').locator('[data-sent-count]')).toHaveAttribute('data-sent-count', '1')
    await expect(cell(client, 'Cereri și document')).toContainText('0/2')
  })

  test('G2: un document de trimis nu schimbă progresul, starea activității sau sumarul fazei', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'progres', {
      phases: [{ name: PHASE, activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, requests: [{ name: 'Certificat', deadline: FAR, status: 'approved' }, { name: 'Bilanț', deadline: FAR, status: 'review' }] }] }],
    }))
    seeds.projects.add(project.id)
    const activityId = project.activities.get(ACTIVITY)!
    const read = async (page: Page) => {
      const table = await openProject(page, project)
      return {
        activity: await table.activityStatus(activityId).innerText(),
        progress: (await table.activityLine(activityId).getByText(/^\d+\/\d+$/).allInnerTexts()).join(' '),
        sentence: await table.activityLine(activityId).getByText(/\d+ din \d+/).allTextContents(),
        summary: await table.summary(table.group(PHASE)).innerText(),
        phase: await table.sidebarPhase(PHASE).innerText(),
        stored: sql(`select status from project_activities where id=${q(activityId)}`) + ' ' + sql(`select status||' '||coalesce(progress::text,'-') from projects where id=${q(project.id)}`),
      }
    }
    const staff = await as(team.senior)
    const client = await as(team.client)
    const before = { staff: await read(staff), client: await read(client) }
    expect(before.staff.progress).toBe('1/2')
    const name = 'Model de contract'
    const table = new ProjectTablePage(staff)
    const form = await RequestForm.openIn(staff, table.activity(activityId))
    await fillSent(form, name, [testFile('Model.pdf')])
    await form.submit.click()
    await form.expectClosed()
    await must(team.senior, 'PATCH', `/api/document-requests/${onlyDocument(project.id, name).id}`, { visibility: 'published' })
    expect({ staff: await read(staff), client: await read(client) }).toEqual(before)
  })

  test('G3: o activitate finalizată rămâne la vedere cât are un document netrimis', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'finalizata', {
      phases: [{ name: PHASE, activities: [
        { name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, status: 'completed', requests: [{ name: 'Certificat', deadline: FAR, status: 'approved' }] },
        { name: 'Încă în lucru', assignedTo: team.senior.id, deadline: FAR },
      ] }],
    }))
    seeds.projects.add(project.id)
    const sent = await addSentDocument(project, ACTIVITY, { name: 'Model netrimis', visibility: 'draft' })
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await expect(table.showFinal).not.toBeChecked()
    await expect(table.request(sent.id)).toContainText('De trimis')

    // Publicat, nu mai e nimic de făcut: se ascunde odată cu activitatea, ca până acum.
    await must(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, { visibility: 'published' })
    for (const account of [team.senior, team.client]) {
      const own = account === team.senior ? page : await as(account)
      const view = await openProject(own, project, 'Încă în lucru')
      await expect(view.activity(project.activities.get(ACTIVITY)!)).toHaveCount(0)
      await view.showFinal.check()
      await view.expandActivity(project.activities.get(ACTIVITY)!, ACTIVITY)
      await expect(view.request(sent.id)).toBeVisible()
    }
  })
})

// ─── H. Șabloane și copii ────────────────────────────────────────────────────

/** Un șablon publicat cu un document de trimis: descriere și două fișiere-model. */
async function templateWithSent(files: TestFile[], description: string) {
  const template = await seedTemplate({ label: 'doc-de-trimis', status: 'published', phases: [{ name: PHASE, activities: [{ name: ACTIVITY, requests: ['Certificat'] }] }] })
  const activityId = sql(`select ta.id from template_activities ta join template_phases tp on tp.id=ta.template_phase_id where tp.template_id=${q(template.id)}`)
  const id = randomUUID()
  const rows = []
  for (const [order_index, file] of files.entries()) {
    const storage_path = `templates/attachments/${randomUUID()}_${file.name.replace(/[^\w.-]+/g, '_')}`
    const up = await service.storage.from('project-files').upload(storage_path, file.buffer, { contentType: file.mimeType })
    if (up.error) throw new Error('fișierul-model: ' + up.error.message)
    rows.push({ template_document_requirement_id: id, storage_path, original_name: file.name, mime_type: file.mimeType, file_size: file.buffer.length, order_index })
  }
  const made = await service.from('template_document_requirements').insert({
    id, template_activity_id: activityId, name: 'Model din șablon', description, order_index: 2, is_active: true,
    requirement_type: 'optional', is_mandatory: false, is_outgoing: true, attachment_path: rows[0].storage_path, attachment_original_name: rows[0].original_name,
  })
  if (made.error) throw new Error('documentul șablonului: ' + made.error.message)
  const linked = await service.from('document_requirement_attachments').insert(rows)
  if (linked.error) throw new Error('fișierele șablonului: ' + linked.error.message)
  return { ...template, activityId }
}

/** Proiectul făcut din șablon, pe drumul aplicației: creare, apoi import. */
async function projectFromTemplate(team: Team, seeds: { projects: Set<string> }, templateId: string): Promise<SeededProject> {
  const title = `E2E122 din-sablon ${tag()}`
  const { project } = await must(team.admin, 'POST', '/api/projects', { title, client_id: team.client.id, supervisor_ids: [team.senior.id] })
  seeds.projects.add(project.id)
  await must(team.admin, 'POST', `/api/projects/${project.id}/import-template`, { template_id: templateId, assignments: {} })
  const pairs = (query: string) => new Map(JSON.parse(sql(query)) as [string, string][])
  return {
    id: project.id, title,
    phases: pairs(`select coalesce(json_agg(json_build_array(name, id)), '[]') from project_phases where project_id=${q(project.id)}`),
    activities: pairs(`select coalesce(json_agg(json_build_array(a.name, a.id)), '[]') from project_activities a join project_phases p on p.id=a.phase_id where p.project_id=${q(project.id)}`),
    requests: pairs(`select coalesce(json_agg(json_build_array(name, id)), '[]') from document_requirements where project_id=${q(project.id)}`),
  }
}

test.describe('Flux 15 H — șabloane și copii', () => {
  test('H1: documentul din șablon apare sub activitatea lui, cu descrierea și numărul', async ({ team, as, seeds }) => {
    const files = [testFile('Contract.pdf'), testFile('Anexa.docx')]
    const template = await templateWithSent(files, 'Citește înainte de semnare.')
    seeds.templates.add(template.id)
    const project = await projectFromTemplate(team, seeds, template.id)
    const activityId = project.activities.get(ACTIVITY)!
    const doc = onlyDocument(project.id, 'Model din șablon')
    expect(doc).toMatchObject({ is_outgoing: true, activity_id: activityId, visibility: 'draft' })
    expect(doc.files.map(file => file.name)).toEqual(['Contract.pdf', 'Anexa.docx'])
    const table = await openProject(await as(team.senior), project)
    const row = table.activity(activityId).locator(`#request-${doc.id}`)
    await expect(row).toContainText('Citește înainte de semnare.')
    await expect(row).toContainText('2 fișiere')
    await expect(row.getByText('De trimis', { exact: true })).toBeVisible()
    await expect(table.activityLine(activityId).locator('[data-sent-count]')).toHaveAttribute('data-sent-count', '1')
    await expect(table.group(SENT_GROUP)).not.toContainText('Model din șablon')
    await expect(table.group(SENT_GROUP)).toContainText('Documentele puse într-o activitate stau sub ea.')
  })

  test('H2: propagarea unei schimbări din șablon nu atinge documentul adăugat manual', async ({ team, seeds }) => {
    chromiumOnly()
    const template = await templateWithSent([testFile('Contract.pdf')], 'Citește înainte.')
    seeds.templates.add(template.id)
    const project = await projectFromTemplate(team, seeds, template.id)
    await addSentDocument(project, ACTIVITY, { name: 'Model manual', description: 'Pus de mână.' })
    const before = onlyDocument(project.id, 'Model manual')
    const added = await service.from('template_document_requirements').insert({
      template_activity_id: template.activityId, name: 'Cerere nouă din șablon', order_index: 3, is_active: true, requirement_type: 'obligatoriu', is_mandatory: true, is_outgoing: false,
    })
    expect(added.error).toBeNull()
    const result = await must(team.admin, 'POST', `/api/admin/templates/${template.id}/propagation/apply`, { project_ids: [project.id] })
    expect(result.results).toHaveLength(1)
    expect(result.results[0].status).not.toBe('failed')
    expect(documentsNamed(project.id, 'Cerere nouă din șablon'), 'propagarea a ajuns în proiect').toHaveLength(1)
    expect(onlyDocument(project.id, 'Model manual')).toEqual(before)
    expect(await storedSha(before.files[0].path)).not.toBeNull()
  })

  test('H3: copia activității și a fazei au documentul, cu fișierele, în pregătire', async ({ team, as, seeds }) => {
    const files = [testFile('Contract.pdf'), testFile('Anexa.docx')]
    const { project } = await seedWithClientDocument(team, 'duplicare', { name: 'Model de contract', description: 'De semnat.', files })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    await table.chooseFromMenu(`Acțiuni pentru activitatea ${ACTIVITY}`, 'Duplică')
    await page.getByRole('dialog').getByRole('button', { name: 'Duplică', exact: true }).click()
    await expect(toast(page, /Activitatea „.*” a fost duplicată/)).toBeVisible()
    expect(documentsNamed(project.id, 'Model de contract')).toHaveLength(2)
    await table.chooseFromMenu(`Acțiuni pentru faza ${PHASE}`, 'Duplică')
    await page.getByRole('dialog').getByRole('button', { name: 'Duplică', exact: true }).click()
    await expect(toast(page, /Faza „.*” a fost duplicată/)).toBeVisible()

    const [source, ...copies] = documentsNamed(project.id, 'Model de contract')
    expect(copies).toHaveLength(3)
    for (const copy of copies) {
      expect(copy).toMatchObject({ is_outgoing: true, visibility: 'draft', description: 'De semnat.', deadline: null })
      expect(copy.activity_id).not.toBe(source.activity_id)
      expect(copy.files.map(file => file.name)).toEqual(['Contract.pdf', 'Anexa.docx'])
      for (const [i, file] of files.entries()) expect((await downloadSha(team.senior, copy.id, copy.files[i].id)).sha).toBe(sha(file.buffer))
      expect((await downloadSha(team.client, copy.id)).status, 'copia nu se vede la client').toBe(404)
    }
  })
})

// ─── I. Drepturi, proiect încheiat, întoarcere ───────────────────────────────

test.describe('Flux 15 I — drepturi, proiect încheiat, întoarcere', () => {
  test('I1: drepturile pe un document trimis sunt aceleași ca pe o cerere obișnuită', async ({ team, seeds }) => {
    chromiumOnly()
    const project = await seedProject(projectSeed(team, 'drepturi'))
    seeds.projects.add(project.id)
    const activity_id = project.activities.get(ACTIVITY)!
    const statuses = async (who: Account | null, outgoing: boolean, base?: string) => {
      const upload = `${project.id}/cereri/${randomUUID()}_test.pdf`
      await service.storage.from('project-files').upload(upload, testFile('test.pdf').buffer, { contentType: 'application/pdf' })
      const post = await api(who, 'POST', `/api/projects/${project.id}/document-requests`, {
        name: 'Drepturi ' + tag(), activity_id, attachment_path: upload, attachments: [{ storage_path: upload, original_name: 'test.pdf' }],
        ...(outgoing ? { is_outgoing: true } : { requirement_type: 'obligatoriu', deadline_at: null }),
      }, base)
      const { data } = await service.from('document_requirements').insert({
        project_id: project.id, activity_id, name: 'Țintă ' + tag(), order_index: 900, requirement_type: 'optional', is_mandatory: false,
        is_outgoing: outgoing, status: 'pending', visibility: 'draft', is_locked: false, attachment_path: upload,
      }).select('id').single()
      const patch = await api(who, 'PATCH', `/api/document-requests/${data!.id}`, { name: 'Redenumit' }, base)
      const remove = await api(who, 'DELETE', `/api/document-requests/${data!.id}`, { delete_reason: null }, base)
      return { post: post.status, patch: patch.status, remove: remove.status }
    }
    const people: [string, Account | null, number[]][] = [
      ['admin', team.admin, [200]], ['senior membru', team.senior, [200]], ['junior membru', team.junior, [200]],
      ['consultant din afară', team.outsider, [403, 404]], ['client', team.client, [403]], ['neautentificat', null, [401]],
    ]
    for (const [label, who, allowed] of people) {
      const ordinary = await statuses(who, false)
      const sent = await statuses(who, true)
      expect(sent, label).toEqual(ordinary)
      for (const status of Object.values(sent)) expect(allowed, `${label}: ${JSON.stringify(sent)}`).toContain(status)
      if (PREVIOUS) expect(sent, `${label}, față de versiunea dinainte`).toEqual(await statuses(who, false, PREVIOUS))
    }
  })

  test('I2: serverul ține documentul neobligatoriu și fără termen, orice i s-ar cere', async ({ team, seeds }) => {
    chromiumOnly()
    const project = await seedProject(projectSeed(team, 'regula-serverului'))
    seeds.projects.add(project.id)
    const path = `${project.id}/cereri/${randomUUID()}_Ghid.pdf`
    await service.storage.from('project-files').upload(path, testFile('Ghid.pdf').buffer, { contentType: 'application/pdf' })
    const body = { name: 'Forțat', is_outgoing: true, requirement_type: 'obligatoriu', is_mandatory: true, deadline_at: '2030-01-01', activity_id: project.activities.get(ACTIVITY), attachments: [{ storage_path: path, original_name: 'Ghid.pdf' }] }
    const { id } = await must(team.junior, 'POST', `/api/projects/${project.id}/document-requests`, body)
    expect(onlyDocument(project.id, 'Forțat')).toMatchObject({ id, is_outgoing: true, requirement_type: 'optional', is_mandatory: false, deadline: null, visibility: 'draft' })
    const bare = await api(team.junior, 'POST', `/api/projects/${project.id}/document-requests`, { ...body, name: 'Fără fișier', attachments: [] })
    expect(bare.status).toBe(400)
    expect(documentsNamed(project.id, 'Fără fișier')).toEqual([])
  })

  test('I3: într-un proiect încheiat documentul nu se mai schimbă, dar clientul îl descarcă', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'incheiat', { name: 'Model final' })
    seeds.projects.add(project.id)
    const before = onlyDocument(project.id, 'Model final')
    await must(team.admin, 'POST', `/api/projects/${project.id}/close`, {})
    const create = await api(team.senior, 'POST', `/api/projects/${project.id}/document-requests`, { name: 'Prea târziu', is_outgoing: true, attachments: [{ storage_path: before.attachment_path, original_name: 'x.pdf' }] })
    const patch = await api(team.senior, 'PATCH', `/api/document-requests/${sent.id}`, { name: 'Prea târziu' })
    const remove = await api(team.senior, 'DELETE', `/api/document-requests/${sent.id}`, {})
    expect([create.status, patch.status, remove.status]).toEqual([409, 409, 409])
    expect(documentsNamed(project.id, 'Prea târziu')).toEqual([])
    expect(onlyDocument(project.id, 'Model final')).toEqual(before)

    const page = await as(team.senior)
    const table = await openProject(page, project)
    await expect(table.request(sent.id)).toBeVisible()
    await expect(page.getByRole('button', { name: 'Adaugă cerere de document nouă' })).toHaveCount(0)
    await expect(table.actionMenu('Acțiuni pentru documentul Model final')).toHaveCount(0)

    const clientPage = await as(team.client)
    const client = await openProject(clientPage, project)
    await client.request(sent.id).getByRole('button', { name: 'Model final', exact: true }).click()
    expect(await clickDownload(clientPage, sentDownload(sentWindow(clientPage, 'Model final'), 'Model final.pdf'))).toBe(sha(sent.files[0].buffer))
  })

  test('I4: versiunea dinainte deschide un proiect cu documente făcute de asta', async ({ team, as, seeds, newContext }) => {
    test.skip(!PREVIOUS, 'E2E_PREVIOUS_URL lipsește: niciun server cu versiunea dinainte')
    const project = await seedProject(projectSeed(team, 'intoarcere'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const form = await RequestForm.openIn(page, table.activity(project.activities.get(ACTIVITY)!))
    const file = testFile('Contract.pdf')
    await fillSent(form, 'Model făcut acum', [file, testFile('Anexa.docx')], 'De semnat.')
    await form.submit.click()
    await form.expectClosed()
    const doc = onlyDocument(project.id, 'Model făcut acum')
    await must(team.senior, 'PATCH', `/api/document-requests/${doc.id}`, { visibility: 'published' })

    for (const [who, group] of [[team.senior, SENT_GROUP], [team.client, 'Documente de la consultant']] as const) {
      const old = await (await newContext({ ...projectContextOptions(test.info()), baseURL: PREVIOUS })).newPage()
      const problems: string[] = []
      old.on('pageerror', error => problems.push(error.message))
      old.on('response', response => { if (response.status() >= 500) problems.push(`${response.status()} ${response.url()}`) })
      await loginOnPrevious(old, who)
      const oldTable = new ProjectTablePage(old)
      await oldTable.goto(project.id)
      const row = oldTable.group(group).locator(`#request-${doc.id}`)
      await expect(row).toBeVisible()
      await row.getByRole('button', { name: 'Model făcut acum', exact: true }).click()
      const window = previousSentWindow(old, 'Model făcut acum')
      await expect(window).toContainText('Anexa.docx')
      expect(await clickDownload(old, window.getByRole('button', { name: /^Contract\.pdf/ }))).toBe(sha(file.buffer))
      expect(problems).toEqual([])
    }
  })
})

// ─── J. Lățimi, tastatură, accesibilitate, tooltip-uri ───────────────────────

/** Elementul cu focus are un semn vizibil: contur sau inel. */
async function expectFocusVisible(page: Page, target: Locator, what: string) {
  await expect(target, what).toBeFocused()
  const mark = await target.evaluate(el => {
    const style = getComputedStyle(el)
    return { outline: style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0, ring: style.boxShadow !== 'none' }
  })
  expect(mark.outline || mark.ring, `${what}: focusul nu se vede`).toBe(true)
}

async function tabTo(page: Page, target: Locator, what: string, limit = 25) {
  for (let i = 0; i < limit; i++) {
    if (await target.evaluate(el => el === document.activeElement)) break
    await page.keyboard.press('Tab')
  }
  await expectFocusVisible(page, target, what)
}

const severe = async (page: Page, include: string) => (await new AxeBuilder({ page }).include(include).analyze()).violations
  .filter(violation => violation.impact === 'serious' || violation.impact === 'critical')
  .map(violation => `${violation.id}: ${violation.nodes.map(node => node.target.join(' ')).join(' | ')}`)

test.describe('Flux 15 J — lățimi, tastatură, accesibilitate', () => {
  test('J3: „12/15” și documentele trimise încap în coloana lor la orice lățime', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'latimi', {
      phases: [{ name: PHASE, activities: [{ name: ACTIVITY, assignedTo: team.senior.id, deadline: FAR, requests: Array.from({ length: 15 }, (_, i) => ({ name: `Cerere ${i + 1}`, deadline: FAR, status: i < 12 ? 'approved' as const : 'pending' as const })) }] }],
    }))
    seeds.projects.add(project.id)
    for (let i = 0; i < 12; i++) await addSentDocument(project, ACTIVITY, { name: `Model ${i + 1}` })
    const page = await as(team.senior)
    for (const width of [768, 1024, 1280, 1440]) {
      await page.setViewportSize({ width, height: 900 })
      const table = await openProject(page, project, null)
      const line = table.activityLine(project.activities.get(ACTIVITY)!)
      const sent = line.locator('[data-sent-count]')
      await expect(sent).toHaveAttribute('data-sent-count', '12')
      await expect(line).toContainText('12/15')
      const fit = await sent.evaluate(el => {
        // `sent` stă în învelișul cu cifra cererilor, iar acela în celula coloanei.
        const cell = el.parentElement!.parentElement!
        const outer = cell.getBoundingClientRect()
        const inner = [...el.parentElement!.children].map(child => child.getBoundingClientRect())
        return { left: Math.min(...inner.map(r => r.left)) - outer.left, right: outer.right - Math.max(...inner.map(r => r.right)), top: Math.min(...inner.map(r => r.top)) - outer.top, bottom: outer.bottom - Math.max(...inner.map(r => r.bottom)), overflow: cell.scrollWidth - cell.clientWidth }
      })
      for (const side of ['left', 'right', 'top', 'bottom'] as const) expect(fit[side], `${width}px, ${side}: ${JSON.stringify(fit)}`).toBeGreaterThanOrEqual(-0.5)
      expect(fit.overflow, `${width}px`).toBeLessThanOrEqual(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${width}px, derulare laterală`).toBeLessThanOrEqual(1)
    }
  })

  test('J4: formularul merge doar cu tastatura, cu focusul la vedere', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'tastatura'))
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const add = table.activity(project.activities.get(ACTIVITY)!).getByRole('button', { name: 'Adaugă cerere de document nouă' })
    await add.focus()
    await page.keyboard.press('Enter')
    const form = new RequestForm(page)
    await expect(form.root).toBeVisible()
    await tabTo(page, form.outgoing, 'bifa')
    await page.keyboard.press('Space')
    await expect(form.outgoing).toBeChecked()
    const name = 'Document de la tastatură ' + tag()
    await tabTo(page, form.name, 'titlul')
    await page.keyboard.type(name)
    await tabTo(page, form.description, 'instrucțiunile')
    await page.keyboard.type('Scris fără maus.')
    await tabTo(page, form.fileButton, 'butonul de fișiere')
    const file = testFile('Ghid.pdf')
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Enter')])
    await chooser.setFiles([file])
    await expect(form.removeFile(file.name)).toBeVisible()
    await tabTo(page, form.removeFile(file.name), '„Elimină”')
    await page.keyboard.press('Enter')
    await expect(form.needsFile).toBeVisible()
    await expectFocusVisible(page, form.fileButton, 'focusul întors pe butonul de fișiere')
    const [second] = await Promise.all([page.waitForEvent('filechooser'), page.keyboard.press('Space')])
    await second.setFiles([file])
    await tabTo(page, form.submit, 'butonul de salvare')
    await page.keyboard.press('Enter')
    await form.expectClosed()
    expect(onlyDocument(project.id, name)).toMatchObject({ is_outgoing: true, description: 'Scris fără maus.' })

    await expect(add).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(form.root).toBeVisible()
    // Deschis din tastatură, „Închide” își arată o clipă tooltip-ul, iar primul
    // Escape îl închide pe el, nu dialogul (TooltipLayer). Îl lăsăm să treacă.
    await expect(form.root.getByRole('button', { name: 'Închide' })).toBeFocused()
    await page.waitForTimeout(150)
    await expect(page.locator('[data-tooltip-state="open"]')).toHaveCount(0)
    await page.keyboard.press('Escape')
    await form.expectClosed()
    await expect(add).toBeFocused()
  })

  test('J5: axe nu găsește probleme în formular, pe rând și în fișă', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'axe', { name: 'Model de contract', description: 'De semnat.' })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const activityId = project.activities.get(ACTIVITY)!
    expect(await severe(page, `#activity-${activityId}`), 'rândul').toEqual([])
    const form = await RequestForm.openIn(page, table.activity(activityId))
    expect(await severe(page, '[role="dialog"]'), 'nebifat').toEqual([])
    await form.outgoing.check()
    await expect(form.needsFile).toBeVisible()
    expect(await severe(page, '[role="dialog"]'), 'bifat, fără fișier').toEqual([])
    await form.files.setInputFiles([testFile('Program.exe'), testFile('Ghid.pdf')])
    await expect(form.root.getByText(/Tip de fișier nepermis/)).toBeVisible()
    expect(await severe(page, '[role="dialog"]'), 'cu eroare și un fișier').toEqual([])
    await page.keyboard.press('Escape')
    await form.expectClosed()
    await page.goto(`/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${activityId}&document=${sent.id}`)
    await expect(page.getByRole('heading', { name: 'Model de contract', level: 2 })).toBeVisible()
    const found = await severe(page, 'body')
    test.info().annotations.push({ type: 'axe-fisa', description: JSON.stringify(found) })
    if (PREVIOUS) {
      const old = await (await page.context().browser()!.newContext({ ...projectContextOptions(test.info()), baseURL: PREVIOUS })).newPage()
      try {
        await loginOnPrevious(old, team.senior)
        await old.goto(`/projects/${project.id}?phase=${project.phases.get(PHASE)}&activity=${activityId}&document=${sent.id}`)
        await expect(old.getByRole('heading', { name: 'Model de contract', level: 2 })).toBeVisible()
        const rules = (list: string[]) => [...new Set(list.map(item => item.split(':')[0]))].sort()
        const known = rules(await severe(old, 'body'))
        expect(rules(found).filter(rule => !known.includes(rule)), 'reguli încălcate în plus față de versiunea dinainte').toEqual([])
      } finally {
        await old.context().close()
      }
    }
  })

  test('J6: elementele noi au tooltip la maus și la focus', async ({ team, as, seeds }) => {
    const { project, sent } = await seedWithClientDocument(team, 'tooltipuri', { name: 'Model de contract', visibility: 'draft' })
    seeds.projects.add(project.id)
    const page = await as(team.senior)
    const table = await openProject(page, project)
    const activityId = project.activities.get(ACTIVITY)!
    const row = table.request(sent.id)
    const tip = page.locator('#sg-tooltip')
    const expectHover = async (target: Locator, text: string | RegExp) => {
      await page.mouse.move(1, 1)
      await expect(tip).toHaveCount(0)
      await target.hover()
      await expect(tip).toHaveText(text)
    }
    await expectHover(table.activityLine(activityId).locator('[data-sent-count]'), /^1 document/)
    await expectHover(row.getByText('De trimis', { exact: true }), /[Cc]lientul/)
    await expectHover(row.getByRole('button', { name: 'Model de contract', exact: true }), 'Vezi documentul')
    await expectHover(row.getByRole('button', { name: 'Acțiuni pentru documentul Model de contract' }), 'Acțiuni document')
    const add = table.activity(activityId).getByRole('button', { name: 'Adaugă cerere de document nouă' })
    await expectHover(add, `Cere clientului un document pentru „${ACTIVITY}” sau pregătește unul de trimis`)
    const form = await RequestForm.openIn(page, table.activity(activityId))
    await form.outgoing.check()
    await form.name.fill('Cu tooltip')
    await expectHover(form.fileButton, 'Alege unul sau mai multe fișiere pe care clientul le descarcă')
    await form.files.setInputFiles([testFile('Ghid.pdf')])
    await expectHover(form.submit, 'Adaugă documentul în pregătire; clientul îl vede după ce îl publici')
    await expectHover(form.removeFile('Ghid.pdf'), 'Scoate fișierul din listă')

    await page.mouse.move(1, 1)
    await form.name.focus()
    for (const [target, text] of [[form.fileButton, 'Alege unul sau mai multe fișiere pe care clientul le descarcă'], [form.submit, 'Adaugă documentul în pregătire; clientul îl vede după ce îl publici'], [form.removeFile('Ghid.pdf'), 'Scoate fișierul din listă']] as const) {
      await tabTo(page, target, text)
      await expect(tip).toHaveText(text)
    }
  })
})
