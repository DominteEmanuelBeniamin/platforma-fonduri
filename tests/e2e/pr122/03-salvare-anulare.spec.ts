import { test, expect } from './fixtures'
import { PREFIX, q, seedTemplate, sqlJson, tag } from './support'
import { TemplatesListPage } from '../pages/TemplatesListPage'
import { TemplateEditorPage } from '../pages/TemplateEditorPage'
import type { Page, Route } from '@playwright/test'

/**
 * Flux 3 — salvarea șablonului nu se întrerupe (S-29) și „Anulează” cere
 * confirmare doar când ai ce pierde (D12, Z-02).
 *
 * De la #150, ciornele se salvează singure, iar „Gata” salvează ce a rămas și
 * închide; „Anulează” și confirmarea de renunțare au rămas la șabloanele
 * publicate, deci al doilea scenariu rulează pe unul publicat.
 *
 * Singura intervenție în rețea: răspunsul salvării e ținut până îl eliberează
 * testul (`route.fetch()` — cererea ajunge întreagă la server).
 */

function holdResponses(page: Page, pattern: string, method: string) {
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  const seen: string[] = []
  return {
    seen,
    release,
    install: () => page.route(pattern, async (route: Route) => {
      if (route.request().method() !== method) return route.fallback()
      seen.push(`${method} ${new URL(route.request().url()).pathname}`)
      const response = await route.fetch()
      await released
      await route.fulfill({ response })
    }),
  }
}

function templateSnapshot(templateId: string) {
  return sqlJson(`select json_build_object('name', t.name, 'description', t.description, 'phases', (
      select coalesce(json_agg(json_build_object('name', p.name, 'status', p.project_status_id, 'activities', (
        select coalesce(json_agg(a.name order by a.order_index), '[]') from template_activities a where a.template_phase_id=p.id and a.is_active
      )) order by p.order_index), '[]') from template_phases p where p.template_id=t.id and p.is_active))
    from project_templates t where t.id=${q(templateId)}`)
}

test.describe('Flux 3 — salvarea nu se întrerupe, „Anulează” cere confirmare', () => {
  test('dublu clic pe „Gata” cât ciorna nouă se creează: un singur șablon; ieșirea din pagină în timpul ei cere confirmare', async ({ team, as, seeds }) => {
    const page = await as(team.admin)
    const list = new TemplatesListPage(page)
    const editor = new TemplateEditorPage(page)
    const name = `${PREFIX} dublu ${tag()}`
    await list.goto()
    // Crearea pleacă singură, după nume și prima fază (#150, D8): răspunsul ei
    // e ținut de la început.
    const hold = holdResponses(page, '**/api/admin/templates', 'POST')
    await hold.install()
    await list.newTemplate.click()
    await editor.expectOpen()
    await editor.name.fill(name)
    await editor.addPhaseNamed('Faza unică 1')
    await expect.poll(() => hold.seen.length).toBe(1)
    await editor.addPhaseNamed('Faza unică 2')

    const dialogs: string[] = []
    page.on('dialog', dialog => { dialogs.push(dialog.type()); void dialog.dismiss() })

    await editor.save.dblclick()
    await expect(editor.save).toHaveAttribute('aria-busy', 'true')
    // „Șabloane” din fâșie nu închide editorul cât se salvează.
    await page.getByRole('navigation', { name: 'Locație' }).getByRole('button', { name: 'Șabloane' }).click()
    await expect(editor.heading).toHaveText('Șablon nou')
    await expect(editor.discardDialog().root).toHaveCount(0)

    // Închiderea filei cere confirmare (beforeunload); refuzată, pagina rămâne.
    await page.close({ runBeforeUnload: true })
    await expect.poll(() => dialogs).toEqual(['beforeunload'])
    expect(page.isClosed()).toBe(false)
    await expect(editor.heading).toBeVisible()

    hold.release()
    await expect(editor.heading).toHaveCount(0)
    await expect(list.menuButton(name)).toBeVisible()
    // O singură creare; a doua fază a plecat după ea, ca actualizare.
    expect(hold.seen, 'câte creări au plecat').toEqual(['POST /api/admin/templates'])
    const rows = sqlJson<{ id: string; phases: string[] }[]>(`select coalesce(json_agg(json_build_object('id', t.id, 'phases', (select json_agg(p.name order by p.order_index) from template_phases p where p.template_id=t.id))), '[]') from project_templates t where t.name=${q(name)}`)
    for (const row of rows) seeds.templates.add(row.id)
    expect(rows.map(r => r.phases)).toEqual([['Faza unică 1', 'Faza unică 2']])
  })

  test('„Anulează”: fără modificări închide direct; cu modificări întreabă, refuzul le păstrează, confirmarea lasă baza neschimbată', async ({ team, as, seeds }) => {
    const template = await seedTemplate({
      label: `anulare ${tag()}`,
      status: 'published',
      phases: [{ name: 'Faza 1', activities: [{ name: 'Activitate 1' }] }, { name: 'Faza 2' }],
    })
    seeds.templates.add(template.id)
    const before = templateSnapshot(template.id)
    const page = await as(team.admin)
    const list = new TemplatesListPage(page)
    const editor = new TemplateEditorPage(page)
    const discard = editor.discardDialog()
    await list.goto()

    // Fără modificări: nicio întrebare.
    await list.action(template.name, 'Editează')
    await editor.expectOpen()
    await editor.cancel.click()
    await expect(editor.heading).toHaveCount(0)
    await expect(discard.root).toHaveCount(0)
    await expect(list.heading).toBeVisible()

    // Cu modificări: întreabă; „Anulează” din confirmare păstrează tot ce era pe ecran.
    await list.action(template.name, 'Editează')
    await editor.rename('faza', 'Faza 1', 'Faza 1 schimbată')
    await editor.addPhaseNamed('Faza 3')
    await editor.description.fill('Descriere care nu trebuie să ajungă în bază')
    await editor.cancel.click()
    await discard.expectOpen('Ce ai schimbat de la ultima salvare se pierde.')
    await discard.cancel()
    await expect(editor.heading).toBeVisible()
    await expect(page.getByRole('heading', { level: 3 })).toHaveText(['Faza 1 schimbată', 'Faza 2', 'Faza 3'])
    await expect(editor.description).toHaveValue('Descriere care nu trebuie să ajungă în bază')

    // Același drum din fâșia de locație: tot întreabă.
    await page.getByRole('navigation', { name: 'Locație' }).getByRole('button', { name: 'Șabloane' }).click()
    await discard.expectOpen()
    await discard.confirm('Renunță la modificări')
    await expect(editor.heading).toHaveCount(0)
    await expect(list.menuButton(template.name)).toBeVisible()
    expect(templateSnapshot(template.id)).toEqual(before)
  })
})
