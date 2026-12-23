import { expect, type Locator, type Page } from '@playwright/test'

/**
 * Formularul din proiect (`components/document-requests/RequestFormDialog.tsx`):
 * o cerere obișnuită sau, cu bifa pusă, un document de trimis clientului.
 */
export class RequestForm {
  readonly root: Locator
  readonly outgoing: Locator
  readonly name: Locator
  readonly description: Locator
  readonly deadline: Locator
  readonly types: Locator
  readonly files: Locator
  readonly submit: Locator
  readonly needsFile: Locator

  constructor(readonly page: Page) {
    this.root = page.getByRole('dialog', { name: /^(Cerere de document nouă|Document de trimis clientului|Modifică documentul|Modifică cererea de document)$/ })
    this.outgoing = this.root.getByRole('checkbox', { name: /Document de trimis/ })
    this.name = this.root.locator('form input[type="text"]')
    this.description = this.root.locator('form textarea')
    this.deadline = this.root.locator('#request-deadline')
    this.types = this.root.getByRole('radio')
    this.files = this.root.locator('input[type="file"]')
    this.submit = this.root.locator('button[type="submit"]')
    this.needsFile = this.root.getByText('Documentul de trimis are nevoie de fișier atașat.', { exact: true })
  }

  /** Deschis din butonul de adăugare al unei zone: o activitate sau „Cereri generale”. */
  static async openIn(page: Page, scope: Locator) {
    const form = new RequestForm(page)
    await scope.getByRole('button', { name: 'Adaugă cerere de document nouă', exact: true }).click()
    await expect(form.root).toBeVisible()
    return form
  }

  /** Butonul care deschide alegătorul de fișiere; textul lui se schimbă cu starea. */
  get fileButton() {
    return this.root.locator('form button[data-tooltip]').filter({ hasText: /fișiere|modele/i }).first()
  }

  removeFile(name: string) {
    return this.root.getByRole('button', { name: `Elimină ${name}`, exact: true })
  }

  async expectClosed() {
    await expect(this.root).toHaveCount(0)
  }
}
