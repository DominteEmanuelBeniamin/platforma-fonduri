// Ajutoarele testelor despre documentele de trimis clientului (#148): fișiere cu
// amprentă, apeluri API ca o anumită persoană, documente scrise direct în bază.
import { createHash, randomUUID } from 'node:crypto'
import { expect, type Locator, type Page } from '@playwright/test'
import { BUCKET, anon, config, q, seedProject, service, sql, sqlJson, type Account, type ProjectSeed, type SeededProject } from './support'

export const FAR = '2030-05-05T00:00:00.000Z'

const MIME: Record<string, string> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
}

export type TestFile = { name: string; mimeType: string; buffer: Buffer }

/** Un fișier cu conținut unic, ca amprenta lui să nu se poată confunda cu a altuia. */
export function testFile(name: string, size?: number): TestFile {
  const mimeType = MIME[name.split('.').pop() ?? ''] ?? 'application/octet-stream'
  const head = Buffer.from(mimeType === MIME.pdf ? `%PDF-1.4\n% ${name} ${randomUUID()}\n%%EOF\n` : `${name} ${randomUUID()}`)
  return { name, mimeType, buffer: size ? Buffer.concat([head, Buffer.alloc(size - head.length, 32)]) : head }
}

export const sha = (data: Buffer | ArrayBuffer) => createHash('sha256').update(Buffer.from(data as ArrayBuffer)).digest('hex')

export async function storedSha(storagePath: string) {
  const { data, error } = await service.storage.from(BUCKET).download(storagePath)
  if (error || !data) return null
  return sha(await data.arrayBuffer())
}

// ── API, ca o anumită persoană ────────────────────────────────────────────────

const tokens = new Map<string, { value: string; at: number }>()

async function tokenOf(account: Account) {
  const known = tokens.get(account.id)
  if (known && Date.now() - known.at < 20 * 60_000) return known.value
  const { data, error } = await anon().auth.signInWithPassword({ email: account.email, password: account.password })
  if (error || !data.session) throw new Error('Autentificarea de test a eșuat: ' + error?.message)
  tokens.set(account.id, { value: data.session.access_token, at: Date.now() })
  return data.session.access_token
}

export type ApiResult = { status: number; json: Record<string, any> } // eslint-disable-line @typescript-eslint/no-explicit-any

/** Un apel la API, cu tokenul contului sau fără (`null` = neautentificat). */
export async function api(account: Account | null, method: string, url: string, body?: unknown, base = config.baseUrl): Promise<ApiResult> {
  const res = await fetch(new URL(url, base), {
    method,
    headers: { 'Content-Type': 'application/json', ...(account ? { Authorization: 'Bearer ' + await tokenOf(account) } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: res.status, json: await res.json().catch(() => null) ?? {} }
}

export async function must(account: Account, method: string, url: string, body?: unknown) {
  const res = await api(account, method, url, body)
  expect(res.status, `${method} ${url}: ${JSON.stringify(res.json).slice(0, 300)}`).toBeLessThan(300)
  return res.json
}

/** Descarcă un fișier al documentului prin API și îi întoarce amprenta. */
export async function downloadSha(account: Account, requestId: string, attachmentId?: string) {
  const res = await api(account, 'POST', `/api/document-requests/${requestId}/attachment/signed-download`, attachmentId ? { attachment_id: attachmentId } : {})
  if (res.status !== 200) return { status: res.status, sha: null }
  const file = await fetch(res.json.url)
  return { status: file.status, sha: sha(await file.arrayBuffer()) }
}

// ── Baza ──────────────────────────────────────────────────────────────────────

export type StoredDocument = {
  id: string
  name: string
  description: string | null
  is_outgoing: boolean
  activity_id: string | null
  requirement_type: string
  is_mandatory: boolean
  /** Ziua termenului, `AAAA-LL-ZZ`. */
  deadline: string | null
  visibility: 'draft' | 'published'
  status: string
  assigned_to: string | null
  attachment_path: string | null
  attachment_original_name: string | null
  order_index: number
  files: { id: string; path: string; name: string | null; mime: string | null; size: number | null }[]
}

export function documentsNamed(projectId: string, name: string): StoredDocument[] {
  return sqlJson<StoredDocument[]>(`select coalesce(json_agg(json_build_object(
      'id', d.id, 'name', d.name, 'description', d.description, 'is_outgoing', d.is_outgoing, 'activity_id', d.activity_id,
      'requirement_type', d.requirement_type, 'is_mandatory', d.is_mandatory,
      'deadline', to_char(d.deadline_at at time zone 'UTC', 'YYYY-MM-DD'), 'visibility', d.visibility, 'status', d.status,
      'assigned_to', d.assigned_to, 'attachment_path', d.attachment_path, 'attachment_original_name', d.attachment_original_name,
      'order_index', d.order_index,
      'files', (select coalesce(json_agg(json_build_object('id', a.id, 'path', a.storage_path, 'name', a.original_name, 'mime', a.mime_type, 'size', a.file_size) order by a.order_index), '[]')
                from document_requirement_attachments a where a.document_requirement_id = d.id)
    ) order by d.created_at), '[]') from document_requirements d
    where d.project_id=${q(projectId)} and d.name=${q(name)} and d.deleted_at is null`)
}

/** Singurul document cu numele ăsta; pică dacă lipsește sau e dublat. */
export function onlyDocument(projectId: string, name: string): StoredDocument {
  const rows = documentsNamed(projectId, name)
  expect(rows.map(row => row.name), `documente numite „${name}”`).toEqual([name])
  return rows[0]
}

/** Un document de trimis gata făcut, cu fișierele lui în Storage. */
export async function addSentDocument(project: SeededProject, activity: string | null, doc: {
  name: string
  description?: string
  visibility?: 'draft' | 'published'
  files?: TestFile[]
}) {
  const id = randomUUID()
  const files = doc.files ?? [testFile(doc.name + '.pdf')]
  const stored: { storage_path: string; original_name: string; mime_type: string; file_size: number }[] = []
  for (const file of files) {
    const storage_path = `${project.id}/cereri/${randomUUID()}_${file.name.replace(/[^\w.-]+/g, '_')}`
    const up = await service.storage.from(BUCKET).upload(storage_path, file.buffer, { contentType: file.mimeType })
    if (up.error) throw new Error('încărcarea fișierului de test: ' + up.error.message)
    stored.push({ storage_path, original_name: file.name, mime_type: file.mimeType, file_size: file.buffer.length })
  }
  const made = await service.from('document_requirements').insert({
    id, project_id: project.id, activity_id: activity ? project.activities.get(activity) : null, name: doc.name,
    description: doc.description ?? null, order_index: 500, requirement_type: 'optional', is_mandatory: false, is_outgoing: true,
    status: 'pending', visibility: doc.visibility ?? 'published', is_locked: false,
    attachment_path: stored[0]?.storage_path ?? null, attachment_original_name: stored[0]?.original_name ?? null,
  })
  if (made.error) throw new Error(`documentul ${doc.name}: ${made.error.message}`)
  if (stored.length) {
    const linked = await service.from('document_requirement_attachments').insert(stored.map((row, order_index) => ({ ...row, order_index, document_requirement_id: id })))
    if (linked.error) throw new Error(`fișierele documentului ${doc.name}: ${linked.error.message}`)
  }
  project.requests.set(doc.name, id)
  return { id, files }
}

export function auditOf(entityId: string) {
  return sqlJson<{ action: string; description: string }[]>(`select coalesce(json_agg(json_build_object('action', action_type, 'description', description) order by created_at), '[]')
    from audit_logs where entity_id::text=${q(entityId)}`)
}

/** Proiectul obișnuit al testelor: o fază cu o activitate, plus ce cere testul. */
export function projectSeed(team: { senior: Account; junior: Account; client: Account }, label: string, extra: Partial<ProjectSeed> = {}): ProjectSeed {
  return {
    label, client: team.client, members: [team.senior, team.junior], generalConsultant: team.senior,
    phases: [{ name: 'Contractare', activities: [{ name: 'Semnarea contractului', assignedTo: team.senior.id, deadline: FAR }] }],
    ...extra,
  }
}

export async function seedWithClientDocument(team: { senior: Account; junior: Account; client: Account }, label: string, doc: Parameters<typeof addSentDocument>[2], extra?: Partial<ProjectSeed>) {
  const project = await seedProject(projectSeed(team, label, extra))
  const sent = await addSentDocument(project, 'Semnarea contractului', doc)
  return { project, sent }
}

/**
 * Fișierele rămase după înlocuiri sau salvări întrerupte: aplicația nu le șterge
 * din Storage, iar curățarea finală le numără.
 */
export async function sweepProjectStorage(projectId: string) {
  const names = JSON.parse(sql(`select coalesce(json_agg(name), '[]') from storage.objects where bucket_id=${q(BUCKET)} and name like ${q(projectId + '/%')}`)) as string[]
  if (!names.length) return
  const removed = await service.storage.from(BUCKET).remove(names)
  if (removed.error) throw new Error('ștergerea fișierelor de test: ' + removed.error.message)
}

/**
 * Fișa documentului trimis, deschisă din rândul lui din tabel: aceeași
 * fereastră ca la cererile de documente (`DocumentModal`).
 */
export function sentWindow(page: Page, name: string) {
  return page.getByRole('dialog').filter({ has: page.getByRole('heading', { name, exact: true, level: 2 }) })
}

/** Rândul unui fișier din fișă: numele, apoi „Deschide” și „Descarcă”. */
export function sentFile(window: Locator, fileName: string) {
  return window.getByText(fileName, { exact: true }).locator('xpath=ancestor::div[contains(@class,"rounded-xl")][1]')
}

/** Descărcarea unui fișier din fișă; la unul marcat lipsă, butonul e „Încearcă din nou”. */
export function sentDownload(window: Locator, fileName: string) {
  return sentFile(window, fileName).getByRole('button', { name: /^(Descarcă|Încearcă din nou)$/ })
}

/** Fereastra veche a documentului trimis, a versiunii dinainte de #148 (I4). */
export function previousSentWindow(page: Page, name: string) {
  return page.locator('div.fixed').filter({ has: page.getByRole('heading', { name, exact: true, level: 3 }) })
}
