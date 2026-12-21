import AxeBuilder from '@axe-core/playwright'
import { test, expect } from './fixtures'
import { pdf, q, seedProject, seedTemplate, sql, sqlJson, tag } from './support'
import { ProjectTablePage } from '../pages/ProjectTablePage'
import { TemplatesListPage } from '../pages/TemplatesListPage'
import { TemplateEditorPage } from '../pages/TemplateEditorPage'
import { AssigneePicker } from '../pages/AssigneePicker'
import { DatePickerPanel, dayString, midNextMonth, todayIn } from '../pages/DatePicker'
import { ClientUploadDialog } from '../pages/ClientUploadDialog'
import { RequestForm } from '../pages/RequestForm'
import { addSentDocument, documentsNamed, must, onlyDocument, projectSeed, sentWindow, sha, storedSha, sweepProjectStorage, testFile } from './document-trimis'
import type { Locator, Page } from '@playwright/test'
import type { Team } from './fixtures'

/**
 * Flux 12 — telefon (390×844) și tabletă (768×1024), cu atingere. Rulează doar
 * în proiectele cu atingere (vezi playwright.pr122.config.ts). Tabelul e pe fișe,
 * fără derulare laterală; țintele au cel puțin 44px (DESIGN.md: „Ținte de
 * atingere de 44px pe telefon”); în editor mânerele de tras lipsesc, iar
 * reordonarea merge din „⋯”; calendarul, alegătorul și încărcarea se folosesc
 * cu degetul; antetul paginilor nu se lipește pe telefon (D5).
 */

function seed(team: Team) {
  return seedProject({
    label: 'atingere',
    client: team.client,
    members: [team.senior, team.junior],
    phases: [{
      name: 'Pe teren',
      activities: [
        { name: 'Măsurători', assignedTo: team.senior.id, deadline: '2030-08-08T00:00:00.000Z', requests: [{ name: 'Releveu' }] },
        { name: 'Fără termen', assignedTo: team.senior.id, visibility: 'draft' },
      ],
    }],
  })
}

async function noHorizontalScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 'pagina derulează lateral').toBeLessThanOrEqual(1)
}

/** Elementele apăsabile vizibile dintr-o zonă, mai mici de 44×44. */
async function smallTargets(scope: Locator) {
  return scope.evaluateAll(roots => roots.flatMap(root => [...root.querySelectorAll<HTMLElement>('button, a[href], [role="button"], input[type="checkbox"], select')]
    .filter(el => {
      const r = el.getBoundingClientRect()
      const s = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.opacity !== '0'
    })
    .filter(el => { const r = el.getBoundingClientRect(); return r.width < 44 || r.height < 44 })
    .map(el => { const r = el.getBoundingClientRect(); return `${(el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 50)} ${Math.round(r.width)}×${Math.round(r.height)}` })))
}

test.describe('Flux 12 — telefon și tabletă', () => {
  test('tabelul proiectului e pe fișe, fără derulare laterală, cu ținte de cel puțin 44px', async ({ team, as, seeds }) => {
    const project = await seed(team)
    seeds.projects.add(project.id)
    const table = new ProjectTablePage(await as(team.senior))
    await table.goto(project.id)
    const id = project.activities.get('Măsurători')!

    expect((await table.tableContainer.boundingBox())!.width).toBeLessThan(800)
    await expect(table.group('Pe teren').locator('div[aria-hidden="true"]').filter({ hasText: 'Responsabil' })).toBeHidden()
    const name = (await table.activityLine(id).getByText('Măsurători', { exact: true }).boundingBox())!
    const status = (await table.activityStatus(id).boundingBox())!
    expect(status.y, 'pe fișă, starea stă sub nume').toBeGreaterThanOrEqual(name.y + name.height - 1)
    await noHorizontalScroll(table.page)
    // Pe touch, „⋯” e la vedere fără hover.
    await expect(table.actionMenu('Acțiuni pentru activitatea Măsurători')).toBeVisible()
    expect(await table.actionMenu('Acțiuni pentru activitatea Măsurători').evaluate(el => getComputedStyle(el.parentElement!.parentElement!).opacity)).toBe('1')

    await table.expandActivity(id, 'Măsurători')
    await noHorizontalScroll(table.page)
    expect(await smallTargets(table.group('Pe teren')), 'ținte sub 44px în tabel').toEqual([])
  })

  for (const width of [undefined, 320]) test(`alegătorul și calendarul se folosesc cu degetul și încap în ecran${width ? ` la ${width}px` : ''}`, async ({ team, as, seeds }) => {
    const project = await seed(team)
    seeds.projects.add(project.id)
    const table = new ProjectTablePage(await as(team.senior))
    const page = table.page
    if (width) await page.setViewportSize({ width, height: page.viewportSize()!.height })
    await table.goto(project.id)
    const viewport = page.viewportSize()!
    const id = project.activities.get('Fără termen')!

    const picker = AssigneePicker.inside(page, table.activityLine(id))
    await picker.trigger.tap()
    await expect(picker.listbox).toBeVisible()
    const panel = (await picker.listbox.locator('xpath=..').boundingBox())!
    expect(panel.x).toBeGreaterThanOrEqual(0)
    expect(panel.x + panel.width).toBeLessThanOrEqual(viewport.width)
    await picker.option(team.junior.fullName).tap()
    await expect(picker.listbox).toHaveCount(0)
    await picker.expectShows(team.junior.fullName)
    await expect.poll(() => sql(`select assigned_to from project_activities where id=${q(id)}`)).toBe(team.junior.id)

    const target = midNextMonth(todayIn('Europe/Bucharest'))
    await table.activityLine(id).getByRole('button', { name: 'Adaugă termen pentru Fără termen' }).tap()
    const calendar = DatePickerPanel.named(page, 'Termen limită pentru Fără termen')
    await calendar.expectOpen()
    expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches)).toBe(true)
    await calendar.expectInside()
    expect(await smallTargets(calendar.root), 'ținte sub 44px în calendarul plutitor').toEqual([])
    if (width === 320) await test.info().attach('calendar-320', {
      body: await page.screenshot({ path: test.info().outputPath('calendar-320.png'), fullPage: false }),
      contentType: 'image/png',
    })
    await calendar.goToMonth(target)
    await calendar.dayButton(target).tap()
    await expect(calendar.root).toHaveCount(0)
    await expect.poll(() => sql(`select to_char(deadline_at at time zone 'Europe/Bucharest', 'YYYY-MM-DD') from project_activities where id=${q(id)}`)).toBe(dayString(target))

    await table.expandActivity(id, 'Fără termen')
    await table.activity(id).getByRole('button', { name: 'Adaugă cerere de document nouă' }).tap()
    const form = page.getByRole('dialog', { name: 'Cerere de document nouă' })
    const field = form.locator('#request-deadline')
    await field.tap()
    const formCalendar = new DatePickerPanel(page, form.getByRole('dialog', { name: 'Termen limită' }))
    await formCalendar.expectOpen()
    await formCalendar.root.scrollIntoViewIfNeeded()
    await formCalendar.expectInside(form)
    expect(await smallTargets(formCalendar.root), 'ținte sub 44px în calendarul formularului').toEqual([])
    await formCalendar.today.tap()
    await field.tap()
    await formCalendar.root.scrollIntoViewIfNeeded()
    await expect(formCalendar.clear).toBeVisible()
    expect(await smallTargets(formCalendar.root), 'ținte sub 44px la ștergerea termenului').toEqual([])
    await noHorizontalScroll(page)
  })

  test('clientul încarcă din dialog cu degetul; folderul e anunțat ca indisponibil', async ({ team, as, seeds }) => {
    const project = await seed(team)
    seeds.projects.add(project.id)
    const client = new ProjectTablePage(await as(team.client))
    await client.goto(project.id)
    const page = client.page
    const id = project.activities.get('Măsurători')!
    const requestId = project.requests.get('Releveu')!
    await client.activity(id).getByRole('button', { name: 'Extinde activitatea Măsurători' }).tap()
    await expect(client.request(requestId).getByText('Folder indisponibil pe mobil')).toBeVisible()
    await ClientUploadDialog.opener(page, requestId).tap()
    const dialog = new ClientUploadDialog(page, 'Releveu')
    await dialog.expectOpen()
    await expect(dialog.root.getByText('Folder indisponibil pe mobil')).toBeVisible()
    const box = (await dialog.root.boundingBox())!
    expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize()!.width)
    const chooser = page.waitForEvent('filechooser')
    await dialog.choose.tap()
    await (await chooser).setFiles(pdf('releveu.pdf'))
    await dialog.upload.tap()
    await expect(dialog.root).toHaveCount(0)
    expect(sqlJson(`select json_agg(original_name) from files where requirement_id=${q(requestId)}`)).toEqual(['releveu.pdf'])
    await noHorizontalScroll(page)
  })

  test('în editor nu există mânere de tras; reordonarea merge din „⋯”, cu ținte de 44px', async ({ team, as, seeds }) => {
    const template = await seedTemplate({ label: `atingere ${tag()}`, phases: [{ name: 'Prima', activities: [{ name: 'A1', requests: ['D1'] }] }, { name: 'A doua', activities: [{ name: 'A2' }] }] })
    seeds.templates.add(template.id)
    const page = await as(team.admin)
    const list = new TemplatesListPage(page)
    const editor = new TemplateEditorPage(page)
    await list.goto()
    await list.search.fill(template.name)
    await list.expandButton(template.name).tap()
    await expect(list.phaseItems(template.id)).toHaveCount(2)
    expect((await new AxeBuilder({ page }).withRules(['color-contrast']).analyze()).violations).toEqual([])
    await list.menuButton(template.name).tap()
    await page.getByRole('menuitem', { name: 'Editează', exact: true }).tap()
    await editor.expectOpen()
    await editor.expandEverything()

    await expect(editor.phasesSection.locator('span[draggable="true"]').first()).toBeAttached()
    for (const handle of await editor.phasesSection.locator('span[draggable="true"]').all()) await expect(handle).toBeHidden()
    expect(await smallTargets(editor.phasesSection), 'ținte sub 44px în editor').toEqual([])

    await editor.menuButton('faza', 'A doua').tap()
    await page.getByRole('menuitem', { name: 'Mută sus', exact: true }).tap()
    await expect(page.getByRole('heading', { level: 3 })).toHaveText(['A doua', 'Prima'])
    await editor.save.tap()
    await expect(editor.heading).toHaveCount(0)
    expect(sqlJson(`select json_agg(name order by order_index) from template_phases where template_id=${q(template.id)} and is_active`)).toEqual(['A doua', 'Prima'])
    await noHorizontalScroll(page)
  })

  test('antetul paginilor din meniu: lipit pe tabletă, nu și pe telefon', async ({ team, as }) => {
    const page = await as(team.admin)
    await page.goto('/admin/users')
    const heading = page.getByRole('heading', { level: 1, name: 'Utilizatori' })
    await expect(heading).toBeVisible()
    const header = page.locator('header').filter({ has: heading })
    const start = (await header.boundingBox())!
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight)).toBeGreaterThan(page.viewportSize()!.height + 600)
    // Fără rotiță pe WebKit mobil: pagina se derulează până la ultimul rând, ca la un swipe.
    await page.getByRole('main').getByRole('button').filter({ visible: true }).last().scrollIntoViewIfNeeded()
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(start.y + start.height)
    // Derulat dincolo de antet: lipit, stă la 64px (sub meniu); nelipit, a ieșit pe sus.
    const y = Math.round((await header.boundingBox())!.y)
    expect(y === 64 ? 'lipit' : y < 0 ? 'derulat odată cu pagina' : `y=${y}`, 'D5: lipit de la 768px (md) în sus, nu pe telefon')
      .toBe(page.viewportSize()!.width >= 768 ? 'lipit' : 'derulat odată cu pagina')
    await noHorizontalScroll(page)
  })
})

// ─── Flux 15, partea cu atingere: „Document de trimis” din proiect (#148) ────

const SIGNING = 'Semnarea contractului'

/** Ce iese din ecran sau din dialog, cu tot cu text. */
async function outside(scope: Locator, viewportWidth: number) {
  return scope.evaluate((root, width) => [root, ...root.querySelectorAll<HTMLElement>('*')]
    .filter(el => el.checkVisibility() && !el.closest('.sr-only'))
    .map(el => ({ el, box: el.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0 && box.height > 0 && (box.left < -0.5 || box.right > width + 0.5))
    .map(({ el, box }) => `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 40)} ${Math.round(box.left)}→${Math.round(box.right)}`), viewportWidth)
}

/** Textele tăiate: conținut mai lat decât cutia lui, fără să fie prescurtat intenționat. */
async function clipped(scope: Locator) {
  return scope.evaluate(root => [...root.querySelectorAll<HTMLElement>('*')]
    .filter(el => el.checkVisibility() && !el.closest('.sr-only') && el.children.length === 0 && !/truncate|line-clamp/.test(el.className?.toString() ?? ''))
    .filter(el => el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).display !== 'inline' && !(el instanceof HTMLInputElement))
    .map(el => `${el.tagName} ${(el.textContent ?? '').trim().slice(0, 40)}`))
}

test.describe('Flux 15 — document de trimis, cu degetul', () => {
  test.afterEach(async ({ seeds }) => {
    for (const id of seeds.projects) await sweepProjectStorage(id)
  })

  test('J1: consultantul îl adaugă și clientul îl descarcă, doar cu degetul', async ({ team, as, seeds }) => {
    const project = await seedProject(projectSeed(team, 'deget'))
    seeds.projects.add(project.id)
    const activityId = project.activities.get(SIGNING)!
    const page = await as(team.junior)
    const table = new ProjectTablePage(page)
    await table.goto(project.id)
    await table.activity(activityId).getByRole('button', { name: `Extinde activitatea ${SIGNING}` }).tap()
    await table.activity(activityId).getByRole('button', { name: 'Adaugă cerere de document nouă' }).tap()
    const form = new RequestForm(page)
    await expect(form.root).toBeVisible()
    // Căsuța e mică; se apasă tot rândul ei, deci el se măsoară.
    const row = form.outgoing.locator('xpath=ancestor::label')
    const targets = async () => (await smallTargets(form.root)).filter(target => !target.startsWith('INPUT '))
    expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44)
    expect(await targets(), 'nebifat').toEqual([])
    for (const type of await form.types.all()) expect((await type.locator('xpath=ancestor::label').boundingBox())!.height).toBeGreaterThanOrEqual(44)
    await noHorizontalScroll(page)

    const before = (await form.outgoing.boundingBox())!
    await row.tap()
    await expect(form.outgoing).toBeChecked()
    await page.waitForTimeout(400)
    const after = (await form.outgoing.boundingBox())!
    expect(Math.abs(after.y - before.y), 'bifa fuge de sub deget').toBeLessThanOrEqual(4)
    expect(Math.abs(after.x - before.x)).toBeLessThanOrEqual(4)

    const name = 'Model de contract ' + tag()
    const description = 'Citește contractul.\nSemnează fiecare pagină.'
    const files = [testFile('Contract.pdf'), testFile('Anexa 1.docx')]
    await form.name.tap()
    await form.name.fill(name)
    await form.description.tap()
    await form.description.fill(description)
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), form.fileButton.tap()])
    await chooser.setFiles(files)
    await expect(form.removeFile('Anexa 1.docx')).toBeVisible()
    expect(await targets(), 'completat').toEqual([])
    await noHorizontalScroll(page)
    await form.submit.tap()
    await form.expectClosed()
    await expect(page.getByText('Documentul a fost adăugat în pregătire. Publică-l ca să-l vadă clientul.').first()).toBeVisible()

    const doc = onlyDocument(project.id, name)
    expect(doc).toMatchObject({ is_outgoing: true, activity_id: activityId, requirement_type: 'optional', is_mandatory: false, deadline: null, visibility: 'draft', description })
    for (const [i, file] of files.entries()) expect(await storedSha(doc.files[i].path)).toBe(sha(file.buffer))
    await expect(table.request(doc.id).getByText('De trimis', { exact: true })).toBeVisible()
    await expect(table.request(doc.id)).toContainText('2 fișiere')
    expect(await smallTargets(table.request(doc.id)), 'rândul la echipă').toEqual([])
    // Iconița și numele stau pe aceeași linie, oricât de mare e ținta numelui.
    const middle = async (part: Locator) => { const box = (await part.boundingBox())!; return box.y + box.height / 2 }
    const label = table.request(doc.id).getByRole('button', { name, exact: true })
    expect(Math.abs(await middle(label) - await middle(table.request(doc.id).locator('svg').first())), 'iconița față de nume').toBeLessThanOrEqual(3)
    await noHorizontalScroll(page)
    await must(team.junior, 'PATCH', `/api/document-requests/${doc.id}`, { visibility: 'published' })

    const clientPage = await as(team.client)
    const client = new ProjectTablePage(clientPage)
    await client.goto(project.id)
    await client.activity(activityId).getByRole('button', { name: `Extinde activitatea ${SIGNING}` }).tap()
    const clientRow = client.request(doc.id)
    await expect(clientRow.getByText('De la consultant', { exact: true })).toBeVisible()
    await expect(clientRow.getByRole('button', { name: /Încarcă/ })).toHaveCount(0)
    expect(await smallTargets(clientRow), 'rândul la client').toEqual([])
    await noHorizontalScroll(clientPage)
    await clientRow.getByRole('button', { name, exact: true }).tap()
    const window = sentWindow(clientPage, name)
    expect(await window.locator('p.whitespace-pre-wrap').innerText()).toBe(description)
    expect(await smallTargets(window), 'fișa la client').toEqual([])
    for (const file of files) {
      const [download] = await Promise.all([clientPage.waitForEvent('download'), window.getByRole('button', { name: new RegExp(`^${file.name}`) }).tap()])
      const chunks: Buffer[] = []
      for await (const chunk of await download.createReadStream()) chunks.push(chunk as Buffer)
      expect(sha(Buffer.concat(chunks)), file.name).toBe(sha(file.buffer))
    }
  })

  for (const width of [360, 320]) {
    test(`J2: formularul și tabelul încap la ${width}px`, async ({ team, as, seeds }) => {
      test.skip(test.info().project.name.startsWith('tableta'), 'lățimile sunt de telefon')
      const project = await seedProject(projectSeed(team, 'ingust'))
      seeds.projects.add(project.id)
      const activityId = project.activities.get(SIGNING)!
      const long = 'Declarație pe propria răspundere privind neîncadrarea în situațiile de excludere'
      const sent = await addSentDocument(project, SIGNING, { name: long, description: 'Completează datele firmei și semnează pe fiecare pagină.', files: [testFile(long + '.pdf'), testFile('Anexa.docx')] })
      const page = await as(team.junior)
      await page.setViewportSize({ width, height: 640 })
      const table = new ProjectTablePage(page)
      await table.goto(project.id)
      await table.activity(activityId).getByRole('button', { name: `Extinde activitatea ${SIGNING}` }).tap()
      await expect(table.request(sent.id)).toBeVisible()
      await noHorizontalScroll(page)
      expect(await outside(table.group('Contractare'), width), 'tabelul echipei').toEqual([])
      expect(await clipped(table.group('Contractare')), 'text tăiat în tabelul echipei').toEqual([])

      const form = await RequestForm.openIn(page, table.activity(activityId))
      const check = async (state: string) => {
        expect(await outside(form.root, width), state).toEqual([])
        expect(await clipped(form.root), `text tăiat, ${state}`).toEqual([])
        expect(await form.root.evaluate(el => el.scrollWidth - el.clientWidth), `derulare laterală în formular, ${state}`).toBeLessThanOrEqual(0)
        const box = (await form.root.boundingBox())!
        expect(box.y, state).toBeGreaterThanOrEqual(0)
        expect(box.y + box.height, state).toBeLessThanOrEqual(640)
      }
      await check('nebifat')
      await form.outgoing.check()
      await expect(form.needsFile).toBeVisible()
      await check('bifat, fără fișier')
      await form.name.fill(long)
      await form.files.setInputFiles([testFile(long + '.pdf'), testFile('Program cu nume lung.exe')])
      await expect(form.root.getByText(/Tip de fișier nepermis/)).toBeVisible()
      await check('cu un fișier și o eroare')
      await form.submit.tap()
      await form.expectClosed()
      expect(documentsNamed(project.id, long)).toHaveLength(2)
      await noHorizontalScroll(page)

      const clientPage = await as(team.client)
      await clientPage.setViewportSize({ width, height: 640 })
      const client = new ProjectTablePage(clientPage)
      await client.goto(project.id)
      await client.activity(activityId).getByRole('button', { name: `Extinde activitatea ${SIGNING}` }).tap()
      await expect(client.request(sent.id)).toBeVisible()
      await noHorizontalScroll(clientPage)
      expect(await outside(client.group('Contractare'), width), 'tabelul clientului').toEqual([])
    })
  }
})
