/* eslint-disable @typescript-eslint/no-explicit-any */
'use client'

import { useState, useEffect, useRef, useCallback, useMemo, Fragment, Suspense } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import {
  Layers, Plus, Trash2,
  ChevronRight, ChevronsDownUp, ChevronsUpDown, Check, X,
  Loader2, Edit2, Copy,
} from 'lucide-react'
import { useAuth } from '@/app/providers/AuthProvider'
import { countLabel } from '@/lib/count-label'
import { RequirementType, normalizeRequirementType } from '@/lib/requirement-type'
import ConfirmDeleteModal from '@/components/ConfirmDeleteModal'
import { FeedbackMessage } from '@/components/FeedbackMessage'
import { useToast } from '@/app/providers/ToastProvider'
import { buildCopyName } from '@/lib/duplicate-name'
import type { Consultant, DocumentRequirement, DragKind, EditorActions, TemplateActivity, TemplateAttachment, TemplatePhase } from '@/components/template-editor/types'
import { PhaseList, countPhaseDocuments } from '@/components/template-editor/PhaseList'
import { NameDialog } from '@/components/template-editor/NameDialog'
import { DocDialog, type DocDialogValues } from '@/components/template-editor/DocDialog'
import { AutoGrowTextarea } from '@/components/template-editor/AutoGrowTextarea'
import { templateFormDirty, type TemplateFormState } from '@/lib/template-form'
import {
  buildLocalDraft,
  findNewLocalDraft,
  localDraftDiffers,
  localDraftIsStale,
  readLocalDraft,
  removeLocalDraft,
  writeLocalDraft,
  type LocalDraft,
} from '@/lib/template-local-draft'
import { useLeaveGuard } from '@/app/providers/LeaveGuardProvider'
import { reidentifyRemovedItems, treeIds } from '@/lib/template-conflict'
import { ConflictDialog } from '@/components/template-editor/ConflictDialog'
import { useTemplateAutosave } from '@/components/template-editor/useTemplateAutosave'
import { AutosaveStatus } from '@/components/template-editor/AutosaveStatus'
import { buildTemplateSaveBody, saveBodyKey, saveBodyStructureKey } from '@/lib/template-save-body'
import { autosaveBlocker, hasPendingUploads, pendingUploadMessage, validateTemplate, type TemplateValidationResult } from '@/lib/template-validation'
import type { AutosaveInput, SendResult } from '@/lib/template-autosave'
import { mapWithConcurrency } from '@/lib/template-tree'
import {
  duplicationFromSource,
} from '@/app/api/_utils/template-duplication'
import { Spinner } from '@/components/ui/Spinner'
import { LocationStrip } from '@/components/ui/LocationStrip'
import { Button } from '@/components/ui/Button'
import RowActionsMenu from '@/components/RowActionsMenu'
import { PageHeader } from '@/components/ui/PageHeader'
import { IconButton } from '@/components/ui/IconButton'
import { SearchInput } from '@/components/ui/SearchInput'
import { EmptyState } from '@/components/ui/EmptyState'
import { Plate } from '@/components/ui/Plate'
import { Signal } from '@/components/ui/Signal'
import { FloatingSurface, Scrim } from '@/components/ui/Surface'
import { bandFor, bandVar } from '@/lib/signage'
import { FoundIn, Highlight } from '@/components/ui/Highlight'
import { rangesOf, searchItems, type SearchField } from '@/lib/search'
import { programLabel } from '@/lib/search-fields'
import { isDeadlineAnchor, offsetForAnchor, type DeadlineAnchor } from '@/lib/template-deadlines'

interface ProjectStatus {
  id: string
  name: string
  slug: string
  color: string
}

interface Template {
  id: string
  name: string
  description: string | null
  status: 'draft' | 'published'
  is_active?: boolean | null
  /** De la ce dată se socotesc termenele relative (#152). */
  deadline_anchor?: DeadlineAnchor | null
  updated_at?: string | null
  /** Crește la orice schimbare de conținut; editorul o trimite la salvare (#150). */
  tree_version?: number
  /** Setat când conținutul unui șablon publicat s-a schimbat după ultima aplicare în proiecte. */
  unpropagated_changes_at?: string | null
  measure?: { name?: string | null; program?: { name?: string | null } | null } | null
  phases: {
    id: string
    name: string
    project_status_id: string | null
    order_index: number
    activities?: {
      id: string
      name: string
      order_index: number
        document_requirements?: {
          id: string
          name: string
          description: string | null
          is_mandatory: boolean
          is_outgoing?: boolean | null
          requirement_type?: RequirementType | null
          attachment_original_name?: string | null
          attachment_path: string | null
          attachment_missing_at?: string | null
          attachments?: TemplateAttachment[]
        }[]
    }[]
  }[]
}

/** Formularul editorului: ce se salvează și ce se compară. */
type EditorForm = { name: string; description: string; deadline_anchor: DeadlineAnchor; phases: TemplatePhase[] }

// Ștergerea unei faze, activități sau cereri din editor trece prin `confirm()`;
// dialogul cu cuvânt de tastat rămâne doar pentru șablonul întreg.
type TemplateDeleteTarget = {
  type: 'template'
  templateId: string
  templateName: string
  phaseCount: number
  activityCount: number
  documentCount: number
}

interface TemplatePropagationPreviewProject {
  project_id: string
  project_title: string
  eligible: boolean
  blocked_reasons?: string[]
  totals: {
    phases: number
    activities: number
    document_requests: number
  }
}

interface TemplatePropagationPreview {
  template?: {
    id: string
    name: string
  }
  eligible?: TemplatePropagationPreviewProject[]
  ineligible?: TemplatePropagationPreviewProject[]
  totals?: {
    phases: number
    activities: number
    document_requests: number
    candidate_projects?: number
    eligible_projects?: number
    ineligible_projects?: number
  }
}

type PropagationTotals = TemplatePropagationPreviewProject['totals']

// UUID-ul se alege în browser (#150, D4): serverul inserează elementul cu el,
// deci o salvare repetată nu-l mai dublează, iar după salvare editorul și
// serverul vorbesc despre același id.
function generateId() {
  return crypto.randomUUID()
}

function generateSlug(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s-]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '') || generateId()
}


function hasPropagationChanges(project: TemplatePropagationPreviewProject) {
  return project.totals.phases + project.totals.activities + project.totals.document_requests > 0
}

function sumPropagationTotals(projects: TemplatePropagationPreviewProject[]): PropagationTotals {
  return projects.reduce(
    (totals, project) => ({
      phases: totals.phases + project.totals.phases,
      activities: totals.activities + project.totals.activities,
      document_requests: totals.document_requests + project.totals.document_requests,
    }),
    { phases: 0, activities: 0, document_requests: 0 }
  )
}

function countTemplateDocuments(template: Template) {
  return (template.phases ?? []).reduce(
    (sum, phase) =>
      sum + (phase.activities ?? []).reduce(
        (activitySum, activity) => activitySum + (activity.document_requirements?.length ?? 0),
        0
      ),
    0
  )
}

/** Tooltip-ul statutului: se poate sau nu alege la crearea unui proiect (S-22). */
function templateStatusHint(template: { status: 'draft' | 'published'; is_active?: boolean | null }) {
  if (template.status === 'draft') return 'Ciornă: nu apare la crearea unui proiect până nu o publică un administrator.'
  if (template.is_active === false) return 'Publicat, dar dezactivat: nu apare la crearea unui proiect nou.'
  return 'Publicat: se poate alege la crearea unui proiect nou.'
}

function getDeleteModalText(target: TemplateDeleteTarget | null) {
  if (!target) {
    return {
      title: 'Confirmare ștergere',
      description: 'Această acțiune este permanentă și nu poate fi anulată.',
      confirmText: 'Șterge',
    }
  }

  return {
    title: `Șterge template-ul "${target.templateName}"?`,
    description: 'Template-ul va fi șters permanent împreună cu toate fazele, activitățile și cererile de document definite în el.',
    confirmText: 'Șterge template-ul',
  }
}

/** Reordonare cu un pas — perechea accesibilă de la tastatură a tragerii cu mouse-ul. */
function moveInArray<T extends { id: string }>(list: T[], id: string, direction: -1 | 1): T[] {
  const index = list.findIndex(item => item.id === id)
  const targetIndex = index + direction
  if (index === -1 || targetIndex < 0 || targetIndex >= list.length) return list
  const next = [...list]
  const [item] = next.splice(index, 1)
  next.splice(targetIndex, 0, item)
  return next
}

/** Câmpul de formular: etichetă, ajutor vizibil sub câmp și input. */
function Camp({
  label, required, hint, error, children,
}: { label: string; required?: boolean; hint?: string; error?: string | null; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-semibold text-ink">
        {label}{required && <span className="ml-0.5 text-[var(--sg-danger)]" aria-hidden="true">*</span>}
      </span>
      {children}
      {error ? (
        <span className="mt-1 block text-xs text-[var(--sg-danger)]">{error}</span>
      ) : hint ? (
        <span className="mt-1 block text-xs text-ink-soft">{hint}</span>
      ) : null}
    </label>
  )
}

const inputClass =
  'h-11 w-full rounded-[var(--radius-plate)] border border-rule bg-plate px-3 text-sm text-ink ' +
  'placeholder:text-ink-faint transition-colors duration-[120ms] focus:border-[var(--sg-accent)] sm:h-10'
const inputErrorClass =
  'h-11 w-full rounded-[var(--radius-plate)] border border-[var(--sg-danger)] bg-[var(--sg-danger-soft)] px-3 text-sm text-ink ' +
  'placeholder:text-ink-faint transition-colors duration-[120ms] focus:border-[var(--sg-danger)] sm:h-10'

function AdminTemplatesContent() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const { loading: authLoading, token, apiFetch, profile, userId } = useAuth()
  const { setGuard } = useLeaveGuard()
  const isAdmin = profile?.role === 'admin'
  // Seniorul editează și șablonele publicate, le șterge și le duplică; publicarea
  // și propagarea rămân la admin. Serverul verifică oricum aceleași reguli.
  const canManageTemplates = isAdmin || (profile?.role === 'consultant' && profile?.consultant_level === 'senior')
  const canEditTemplate = (template: Template) => canManageTemplates || template.status === 'draft'
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null)
  const { showToast, confirm } = useToast()

  const [templates, setTemplates] = useState<Template[]>([])
  const [statuses, setStatuses] = useState<ProjectStatus[]>([])
  const [loading, setLoading] = useState(true)
  const [templateSearch, setTemplateSearch] = useState('')

  const [showForm, setShowForm] = useState(false)
  const [editingTemplate, setEditingTemplate] = useState<Template | null>(null)

  const [templateName, setTemplateName] = useState('')
  const [templateDescription, setTemplateDescription] = useState('')
  const [deadlineAnchor, setDeadlineAnchor] = useState<DeadlineAnchor>('start')
  const [phases, setPhases] = useState<TemplatePhase[]>([])
  // Ultima listă de faze, pentru textele confirmărilor din funcțiile stabile.
  const phasesRef = useRef(phases)
  useEffect(() => { phasesRef.current = phases })
  const [saving, setSaving] = useState(false)
  // Garda salvării, pe lângă `saving`: pe un șablon mare randarea întârzie, iar
  // un al doilea clic apucă butonul încă activ (S-29).
  const savingRef = useRef(false)
  // Formularul de la deschidere (sau de la ultima salvare): „Anulează” întreabă
  // doar dacă s-a schimbat ceva de atunci (D12).
  const formSnapshotRef = useRef<TemplateFormState>({ name: '', description: '', deadline_anchor: 'start', phases: [] })
  // Formularul curent, pentru gărzile chemate în afara randării (clic pe un
  // link, închiderea tab-ului).
  const formRef = useRef<EditorForm>({ name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases })
  useEffect(() => { formRef.current = { name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases } })
  // Id-ul șablonului nou, fixat la deschiderea formularului: cheia copiei
  // locale (#150, D12).
  const newTemplateIdRef = useRef('')
  // „Ai modificări nesalvate”, calculat cu întârziere: amprenta unui șablon
  // mare costă, deci nu la fiecare tastă (#150, 5.1).
  const [isDirty, setIsDirty] = useState(false)
  // O copie locală găsită la deschidere, care diferă de ce e pe server.
  const [restoreOffer, setRestoreOffer] = useState<{ draft: LocalDraft; stale: boolean } | null>(null)
  // Altcineva a salvat între timp (#150, D11): arborele actual de pe server.
  const [conflict, setConflict] = useState<{ template: Template } | null>(null)
  // Un mesaj de informare deasupra formularului (de ex. „publicat între timp”).
  const [formNotice, setFormNotice] = useState<string | null>(null)
  // „Gata” la o ciornă: așteaptă salvarea înainte să închidă editorul.
  const [finishing, setFinishing] = useState(false)
  // Șablonul din editor, pentru funcțiile chemate după un `await` (salvarea
  // automată, urcarea fișierelor), care altfel ar vedea o randare veche.
  const editingTemplateRef = useRef<Template | null>(null)
  // Crește la fiecare deschidere și închidere a editorului: un răspuns venit
  // după ce s-a închis sau s-a deschis alt șablon nu mai atinge editorul.
  const editorSessionRef = useRef(0)

  // Salvarea automată a ciornelor (#150, faza 3). Funcțiile de mai jos sunt
  // chemate doar după randare (temporizatoare, evenimente), deci pot fi
  // definite mai jos în componentă.
  const autosave = useTemplateAutosave<EditorForm>({
    send: (body, options) => sendAutosave(body, options),
    onSaved: payload => onAutosaved(payload),
    onNameTaken: message => setNameError(message),
    onConflict: result => { void onVersionConflict((result.data ?? {}) as { template?: Template }) },
    currentInput: () => autosaveInput(),
  })
  // Rândurile `memo` primesc funcții stabile: textele confirmărilor citesc
  // modul de salvare de aici, nu din randare.
  const autosaveModeRef = useRef(false)
  // Adminul rămâne în editor până închide propagarea; abia apoi iese în listă.
  const exitAfterPropagationRef = useRef(false)
  const [formError, setFormError] = useState<string | null>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [validationErrors, setValidationErrors] = useState<Set<string>>(new Set())
  const [consultants, setConsultants] = useState<Consultant[]>([])
  const [deleteTarget, setDeleteTarget] = useState<TemplateDeleteTarget | null>(null)
  const [deleteLoading, setDeleteLoading] = useState(false)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [publishTarget, setPublishTarget] = useState<Template | null>(null)
  const [publishLoading, setPublishLoading] = useState(false)
  const [publishError, setPublishError] = useState<string | null>(null)
  const [expandedTemplateIds, setExpandedTemplateIds] = useState<Set<string>>(new Set())
  const deepLinkAppliedRef = useRef(false)

  const toggleTemplateExpanded = (templateId: string) => {
    setExpandedTemplateIds(current => {
      const next = new Set(current)
      if (next.has(templateId)) next.delete(templateId)
      else next.add(templateId)
      return next
    })
  }

  // Dialogurile editorului își țin câmpurile în ele; aici stă doar ce e deschis.
  const [docDialog, setDocDialog] = useState<{ phaseId: string; activityId: string; doc: DocumentRequirement | null } | null>(null)
  const [nameDialog, setNameDialog] = useState<
    | { kind: 'new-phase' }
    | { kind: 'new-activity'; phaseId: string }
    | { kind: 'rename-phase'; phaseId: string; name: string }
    | { kind: 'rename-activity'; phaseId: string; activityId: string; name: string }
    | null
  >(null)
  const [propagationTemplateId, setPropagationTemplateId] = useState<string | null>(null)
  const [propagationPreview, setPropagationPreview] = useState<TemplatePropagationPreview | null>(null)
  const [propagationSelectedProjectIds, setPropagationSelectedProjectIds] = useState<string[]>([])
  const [propagationApplying, setPropagationApplying] = useState(false)
  const [propagationError, setPropagationError] = useState<string | null>(null)

  // Drag & drop reorder — doar în array-urile locale; handleSave persistă
  // order_index = index + 1. Elementul tras stă într-un ref, ca funcțiile de
  // tras să rămână stabile pentru rândurile `memo`; `dragId` doar îl estompează.
  const dragRef = useRef<{ kind: DragKind; parentKey: string; id: string; targetId?: string } | null>(null)
  const [dragId, setDragId] = useState<string | null>(null)

  const fetchData = useCallback(async () => {
    try {
      const [templatesRes, statusesRes, usersRes] = await Promise.all([
        apiFetch('/api/admin/templates'),
        apiFetch('/api/admin/statuses'),
        apiFetch('/api/users?state=all'),
      ])
      if (templatesRes.ok) {
        const data = await templatesRes.json()
        setTemplates(data.templates || [])
      }
      if (statusesRes.ok) {
        const data = await statusesRes.json()
        setStatuses(data.statuses || [])
      }
      if (usersRes.ok) {
        const data = await usersRes.json()
        setConsultants((data.users || []).filter((u: any) => u.role === 'consultant'))
      }
    } catch (error) {
      console.error('Eroare:', error)
    } finally {
      setLoading(false)
    }
  }, [apiFetch])

  useEffect(() => {
    if (authLoading) return
    if (!token) { router.replace('/login'); return }
    if (!profile) return
    if (profile.role !== 'admin' && profile.role !== 'consultant') { router.replace('/'); return }
    fetchData()
  }, [authLoading, token, profile, router, fetchData])

  // Statusul fazei nu se mai alege în editor; faza nouă îl primește pe primul,
  // ca importul în proiect să meargă ca înainte. Numele vine din dialog (D9):
  // din interfață nu se mai poate crea o fază sau o activitate fără nume.
  const addPhase = (name: string) => {
    setPhases(current => [...current, {
      id: generateId(),
      name,
      project_status_id: statuses[0]?.id || null,
      activities: [],
      expanded: true,
    }])
  }

  const removePhase = (phaseId: string) => {
    setPhases(current => current.filter(p => p.id !== phaseId))
  }

  const allPhasesExpanded = phases.length > 0 && phases.every(p => p.expanded)
  const setAllPhasesExpanded = (expanded: boolean) => {
    setPhases(current => current.map(p => ({ ...p, expanded })))
  }

  const removeActivity = (phaseId: string, activityId: string) => {
    setPhases(current => current.map(p =>
      p.id === phaseId ? { ...p, activities: p.activities.filter(a => a.id !== activityId) } : p))
  }

  const removeDocRequirement = (phaseId: string, activityId: string, docId: string) => {
    setPhases(current => current.map(p => p.id === phaseId
      ? { ...p, activities: p.activities.map(a => a.id === activityId
          ? { ...a, document_requirements: a.document_requirements.filter(d => d.id !== docId) }
          : a) }
      : p))
  }

  /** Schimbă o activitate, fără să atingă restul arborelui (referințele rămân, deci și `memo`). */
  const patchActivity = useCallback((phaseId: string, activityId: string, patch: (activity: TemplateActivity) => TemplateActivity) => {
    setPhases(current => current.map(p => p.id === phaseId
      ? { ...p, activities: p.activities.map(a => a.id === activityId ? patch(a) : a) }
      : p))
  }, [])

  const dropError = useCallback((key: string) => {
    setValidationErrors(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
  }, [])

  // Schimbarea ancorei păstrează numerele din câmpuri și le întoarce semnul:
  // „la 10 zile după început” devine „cu 10 zile înainte de data-limită”.
  const changeDeadlineAnchor = (next: DeadlineAnchor) => {
    if (next === deadlineAnchor) return
    setDeadlineAnchor(next)
    setPhases(prev => prev.map(phase => ({
      ...phase,
      activities: phase.activities.map(activity => ({
        ...activity,
        deadline_offset_days: offsetForAnchor(activity.deadline_offset_days, next),
        document_requirements: activity.document_requirements.map(doc => ({
          ...doc,
          deadline_offset_days: offsetForAnchor(doc.deadline_offset_days, next),
        })),
      })),
    })))
  }

  /**
   * Urcă fișierele unei cereri imediat, nu la salvare (#150, D9): în starea
   * editorului rămân după aceea doar atașamente cu `storage_path`. Cât se urcă,
   * salvarea așteaptă; dacă nu merge, cererea arată „Reîncearcă”.
   */
  const uploadDocFiles = async (phaseId: string, activityId: string, docId: string, requested: File[]) => {
    // Un fișier încă pe drum (cererea redeschisă și salvată din nou) nu se
    // urcă a doua oară: ar apărea de două ori printre atașamente.
    const files = requested.filter(file => !uploadingFilesRef.current.has(file))
    if (files.length === 0) return
    for (const file of files) uploadingFilesRef.current.add(file)
    const results = await mapWithConcurrency(files, 4, async file => ({ file, path: await uploadTemplateFile(file) }))
    for (const file of files) uploadingFilesRef.current.delete(file)
    const uploaded: TemplateAttachment[] = results
      .filter(result => result.path)
      .map(result => ({
        id: crypto.randomUUID(),
        storage_path: result.path as string,
        original_name: result.file.name,
        mime_type: result.file.type || 'application/octet-stream',
        file_size: result.file.size,
      }))
    const failed = new Set(results.filter(result => !result.path).map(result => result.file))
    const handled = new Set(files)
    patchActivity(phaseId, activityId, activity => ({
      ...activity,
      document_requirements: activity.document_requirements.map(doc => {
        if (doc.id !== docId) return doc
        // Fișierele alese între timp (altă urcare, încă pe drum) rămân.
        const remaining = doc.templateFiles.filter(file => !handled.has(file) || failed.has(file))
        const templateAttachments = [...doc.templateAttachments, ...uploaded]
        const uploadState: DocumentRequirement['uploadState'] = remaining.some(file => failed.has(file))
          ? 'failed'
          : remaining.length > 0 ? 'uploading' : undefined
        return {
          ...doc,
          templateAttachments,
          templateFiles: remaining,
          uploadState,
          templateFileName: templateAttachments[0]?.original_name || remaining[0]?.name || doc.templateFileName,
          templateFileRemoved: templateAttachments.length === 0 && remaining.length === 0 ? doc.templateFileRemoved : false,
        }
      }),
    }))
  }
  const uploadingFilesRef = useRef(new WeakSet<File>())
  // Rândurile `memo` cheamă urcarea printr-un ref, ca funcțiile lor să rămână stabile.
  const uploadDocFilesRef = useRef(uploadDocFiles)
  useEffect(() => { uploadDocFilesRef.current = uploadDocFiles })

  const saveDocDialog = (values: DocDialogValues) => {
    if (!docDialog) return
    const { phaseId, activityId, doc } = docDialog
    const firstAttachmentName = values.templateAttachments[0]?.original_name || values.templateAttachments[0]?.storage_path.split('/').pop()
    const fields: Partial<DocumentRequirement> = {
      name: values.name,
      description: values.description,
      is_outgoing: values.is_outgoing,
      deadline_offset_days: values.is_outgoing ? null : values.deadline_offset_days,
      requirement_type: values.requirement_type,
      templateFiles: values.templateFiles,
      templateAttachments: values.templateAttachments,
      templateFileName: firstAttachmentName || values.templateFiles[0]?.name || null,
      templateFileMissingAt: values.templateAttachments.find(attachment => attachment.missing_at)?.missing_at || null,
      templateFileRemoved: values.templateAttachments.length === 0 && values.templateFiles.length === 0,
      uploadState: values.templateFiles.length > 0 ? 'uploading' : undefined,
    }
    const docId = doc?.id ?? generateId()
    patchActivity(phaseId, activityId, a => ({
      ...a,
      document_requirements: doc
        ? a.document_requirements.map(d => d.id === doc.id ? { ...d, ...fields } : d)
        : [...a.document_requirements, { id: docId, ...fields, templateFileRemoved: false } as DocumentRequirement],
    }))
    if (values.templateFiles.length > 0) void uploadDocFiles(phaseId, activityId, docId, values.templateFiles)
    if (doc) {
      dropError(`doc:${phaseId}:${activityId}:${doc.id}:name`)
      dropError(`doc:${phaseId}:${activityId}:${doc.id}:templateFile`)
    }
    setDocDialog(null)
  }

  const saveNameDialog = (name: string) => {
    if (!nameDialog) return
    if (nameDialog.kind === 'new-phase') addPhase(name)
    else if (nameDialog.kind === 'new-activity') {
      const { phaseId } = nameDialog
      setPhases(current => current.map(p => p.id === phaseId
        ? { ...p, expanded: true, activities: [...p.activities, { id: generateId(), name, document_requirements: [], expanded: true }] }
        : p))
    } else if (nameDialog.kind === 'rename-phase') {
      const { phaseId } = nameDialog
      setPhases(current => current.map(p => p.id === phaseId ? { ...p, name } : p))
      dropError(`phase:${phaseId}:name`)
    } else {
      const { phaseId, activityId } = nameDialog
      patchActivity(phaseId, activityId, a => ({ ...a, name }))
      dropError(`activity:${phaseId}:${activityId}:name`)
    }
    setFormError(null)
    setNameDialog(null)
  }

  // Duplicare (#15). Copia primește id-uri locale noi, deci salvarea o creează
  // ca element nou, cu tot cu cererile de documente și fișierele-model.
  const editorActions = useMemo<EditorActions>(() => {
    const cloneDocRequirement = (doc: DocumentRequirement): DocumentRequirement => ({
      ...doc,
      id: generateId(),
      templateFiles: [...(doc.templateFiles ?? [])],
      templateAttachments: (doc.templateAttachments ?? []).map(attachment => ({ ...attachment })),
      ...duplicationFromSource(doc, 'template_document'),
    })
    const cloneActivity = (activity: TemplateActivity, name: string): TemplateActivity => ({
      ...activity,
      id: generateId(),
      name,
      expanded: true,
      document_requirements: activity.document_requirements.map(cloneDocRequirement),
      ...duplicationFromSource(activity, 'template_activity'),
    })
    const reorderList = <T extends { id: string }>(list: T[], draggedId: string, targetId: string): T[] => {
      const from = list.findIndex(item => item.id === draggedId)
      const to = list.findIndex(item => item.id === targetId)
      if (from === -1 || to === -1 || from === to) return list
      const next = [...list]
      const [moved] = next.splice(from, 1)
      next.splice(to, 0, moved)
      return next
    }
    const patchDocs = (phaseId: string, activityId: string, patch: (docs: DocumentRequirement[]) => DocumentRequirement[]) =>
      patchActivity(phaseId, activityId, a => ({ ...a, document_requirements: patch(a.document_requirements) }))

    return {
      togglePhase: phaseId => setPhases(current => current.map(p => p.id === phaseId ? { ...p, expanded: !p.expanded } : p)),
      toggleActivity: (phaseId, activityId) => patchActivity(phaseId, activityId, a => ({ ...a, expanded: !a.expanded })),
      renamePhase: phase => setNameDialog({ kind: 'rename-phase', phaseId: phase.id, name: phase.name }),
      renameActivity: (phaseId, activity) => setNameDialog({ kind: 'rename-activity', phaseId, activityId: activity.id, name: activity.name }),
      // Duplicarea întreabă întâi și spune apoi ce a făcut: un clic greșit în
      // „⋯” crea o fază întreagă fără niciun semn (feedback-ul lui Sandu, 22
      // octombrie 2026).
      duplicatePhase: async phaseId => {
        const name = phasesRef.current.find(p => p.id === phaseId)?.name || 'fără nume'
        if (!(await confirm({
          title: `Duplici faza «${name}»?`,
          description: `Copia apare sub ea, cu activitățile și cererile ei.${autosaveModeRef.current ? '' : ' Se salvează odată cu șablonul.'}`,
          confirmText: 'Duplică',
        }))) return
        let copyName = ''
        setPhases(current => {
        const index = current.findIndex(p => p.id === phaseId)
        if (index === -1) return current
        const source = current[index]
        const copy: TemplatePhase = {
          ...source,
          id: generateId(),
          name: buildCopyName(source.name, current.map(p => p.name)),
          expanded: true,
          activities: source.activities.map(activity => cloneActivity(activity, activity.name)),
          ...duplicationFromSource(source, 'template_phase'),
        }
        copyName = copy.name
        return [...current.slice(0, index + 1), copy, ...current.slice(index + 1)]
        })
        showToast(`Am duplicat faza «${name}»${copyName ? `: copia e «${copyName}»` : ''}.`, 'success')
      },
      duplicateActivity: async (phaseId, activityId) => {
        const name = phasesRef.current.find(p => p.id === phaseId)?.activities.find(a => a.id === activityId)?.name || 'fără nume'
        if (!(await confirm({
          title: `Duplici activitatea «${name}»?`,
          description: `Copia apare sub ea, cu cererile ei.${autosaveModeRef.current ? '' : ' Se salvează odată cu șablonul.'}`,
          confirmText: 'Duplică',
        }))) return
        let copyName = ''
        setPhases(current => current.map(p => {
          if (p.id !== phaseId) return p
          const index = p.activities.findIndex(a => a.id === activityId)
          if (index === -1) return p
          const source = p.activities[index]
          const copy = cloneActivity(source, buildCopyName(source.name, p.activities.map(a => a.name)))
          copyName = copy.name
          return { ...p, activities: [...p.activities.slice(0, index + 1), copy, ...p.activities.slice(index + 1)] }
        }))
        showToast(`Am duplicat activitatea «${name}»${copyName ? `: copia e «${copyName}»` : ''}.`, 'success')
      },
      movePhase: (phaseId, direction) => setPhases(current => moveInArray(current, phaseId, direction)),
      moveActivity: (phaseId, activityId, direction) => setPhases(current => current.map(p => p.id === phaseId
        ? { ...p, activities: moveInArray(p.activities, activityId, direction) }
        : p)),
      moveDoc: (phaseId, activityId, docId, direction) => patchDocs(phaseId, activityId, docs => moveInArray(docs, docId, direction)),
      // Ștergerile din editor cer o confirmare cu un clic, nu un cuvânt de
      // tastat: nu ating baza până la salvare (feedback-ul lui Sandu).
      deletePhase: async phase => {
        const documents = countPhaseDocuments(phase)
        if (!(await confirm({
          title: `Ștergi faza «${phase.name.trim() || 'fără nume'}»?`,
          description: `Pleacă împreună cu ${countLabel(phase.activities.length, 'activitate', 'activități')} și ${countLabel(documents, 'cerere', 'cereri')}.${autosaveModeRef.current ? '' : ' Se șterge din șablon la salvare.'}`,
          confirmText: 'Șterge faza',
        }))) return
        removePhase(phase.id)
      },
      deleteActivity: async (phaseId, activity) => {
        if (!(await confirm({
          title: `Ștergi activitatea «${activity.name.trim() || 'fără nume'}»?`,
          description: `Pleacă împreună cu ${countLabel(activity.document_requirements.length, 'cerere', 'cereri')}.${autosaveModeRef.current ? '' : ' Se șterge din șablon la salvare.'}`,
          confirmText: 'Șterge activitatea',
        }))) return
        removeActivity(phaseId, activity.id)
      },
      deleteDoc: async (phaseId, activityId, doc) => {
        if (!(await confirm({
          title: `Ștergi cererea «${doc.name.trim() || 'fără nume'}»?`,
          description: autosaveModeRef.current ? 'Cererea dispare din șablon.' : 'Se șterge din șablon la salvare.',
          confirmText: 'Șterge cererea',
        }))) return
        removeDocRequirement(phaseId, activityId, doc.id)
      },
      addActivity: phaseId => setNameDialog({ kind: 'new-activity', phaseId }),
      addDoc: (phaseId, activityId) => setDocDialog({ phaseId, activityId, doc: null }),
      editDoc: (phaseId, activityId, doc) => setDocDialog({ phaseId, activityId, doc }),
      setConsultant: (phaseId, activityId, consultantId) => patchActivity(phaseId, activityId, a => ({ ...a, default_consultant_id: consultantId })),
      setActivityOffset: (phaseId, activityId, offset) => patchActivity(phaseId, activityId, a => ({ ...a, deadline_offset_days: offset })),
      attachFiles: (phaseId, activityId, docId, files) => {
        patchDocs(phaseId, activityId, docs => docs.map(d => d.id === docId
          ? {
              ...d,
              templateFiles: [...d.templateFiles, ...files],
              uploadState: 'uploading',
              templateFileName: d.templateFileName || files[0].name,
              templateFileMissingAt: d.templateAttachments.find(attachment => attachment.missing_at)?.missing_at || null,
              templateFileRemoved: false,
            }
          : d))
        dropError(`doc:${phaseId}:${activityId}:${docId}:templateFile`)
        void uploadDocFilesRef.current(phaseId, activityId, docId, files)
      },
      retryUpload: (phaseId, activityId, docId) => {
        const doc = phasesRef.current.find(p => p.id === phaseId)?.activities
          .find(a => a.id === activityId)?.document_requirements.find(d => d.id === docId)
        if (!doc || doc.templateFiles.length === 0) return
        const files = doc.templateFiles
        patchDocs(phaseId, activityId, docs => docs.map(d => d.id === docId ? { ...d, uploadState: 'uploading' } : d))
        dropError(`doc:${phaseId}:${activityId}:${docId}:templateFile`)
        void uploadDocFilesRef.current(phaseId, activityId, docId, files)
      },
      dragStart: (kind, parentKey, id) => { dragRef.current = { kind, parentKey, id }; setDragId(id) },
      dragEnd: () => { dragRef.current = null; setDragId(null) },
      dragOver: (event, kind, parentKey, targetId) => {
        const drag = dragRef.current
        // Doar în aceeași listă: același nivel și același părinte.
        if (!drag || drag.kind !== kind || drag.parentKey !== parentKey) return
        event.preventDefault()
        // Evenimentele repetate înainte de randare ar inversa aceeași mutare.
        if (drag.targetId === targetId) return
        drag.targetId = targetId
        if (drag.id === targetId) return
        if (kind === 'phase') setPhases(current => reorderList(current, drag.id, targetId))
        else if (kind === 'activity') {
          setPhases(current => current.map(p => p.id === parentKey ? { ...p, activities: reorderList(p.activities, drag.id, targetId) } : p))
        } else {
          const [phaseId, activityId] = parentKey.split(':')
          patchDocs(phaseId, activityId, docs => reorderList(docs, drag.id, targetId))
        }
      },
    }
  }, [patchActivity, dropError, confirm, showToast])

  const clearValidationError = (key: string) => {
    setValidationErrors(prev => {
      if (!prev.has(key)) return prev
      const next = new Set(prev)
      next.delete(key)
      return next
    })
    setFormError(null)
  }

  const hasValidationError = (key: string) => validationErrors.has(key)

  /**
   * Validarea de la „Gata” și „Salvează modificările”: regulile sunt în
   * lib/template-validation.ts (fără efecte, folosite și de salvarea
   * automată); aici doar se deschid fazele și activitățile cu erori.
   */
  const validateTemplateForm = (): TemplateValidationResult => {
    const result = validateTemplate({ name: templateName, phases })
    const { errors } = result
    if (errors.size > 0) {
      const docHasError = (phaseId: string, activityId: string, docId: string) =>
        errors.has(`doc:${phaseId}:${activityId}:${docId}:name`) || errors.has(`doc:${phaseId}:${activityId}:${docId}:templateFile`)
      setPhases(current =>
        current.map(phase => {
          const phaseHasErrors =
            errors.has(`phase:${phase.id}:name`) ||
            phase.activities.some(activity =>
              errors.has(`activity:${phase.id}:${activity.id}:name`) ||
              activity.document_requirements.some(doc => docHasError(phase.id, activity.id, doc.id))
            )
          return {
            ...phase,
            expanded: phase.expanded || phaseHasErrors,
            activities: phase.activities.map(activity => ({
              ...activity,
              expanded: activity.expanded || errors.has(`activity:${phase.id}:${activity.id}:name`) ||
                activity.document_requirements.some(doc => docHasError(phase.id, activity.id, doc.id)),
            })),
          }
        })
      )
    }
    return result
  }

  const openCreateForm = useCallback(() => {
    formSnapshotRef.current = { name: '', description: '', deadline_anchor: 'start', phases: [] }
    setDeadlineAnchor('start')
    // Id-ul ciornei se alege acum (D8): cheia copiei locale, apoi id-ul cu
    // care o creează primul POST, oricâte reîncercări ar avea.
    newTemplateIdRef.current = crypto.randomUUID()
    editorSessionRef.current += 1
    editingTemplateRef.current = null
    // Formularul gol e punctul de plecare: o ciornă neatinsă n-are nimic de
    // salvat și nu cere confirmare la plecare. Versiunea lipsește până la POST.
    const empty = buildTemplateSaveBody({ name: '', description: '', deadline_anchor: 'start', phases: [] })
    autosave.start({ body: saveBodyKey(empty), structureKey: saveBodyStructureKey(empty), version: null })
    setFormError(null)
    setFormNotice(null)
    setValidationErrors(new Set())
    // Un șablon nou primește alt id la fiecare deschidere: copia unuia
    // început și necreat se caută după formă.
    const draft = userId
      ? findNewLocalDraft(window.localStorage, userId, new Set(templates.map(template => template.id)))
      : null
    setRestoreOffer(draft ? { draft, stale: false } : null)
    setShowForm(true)
  }, [userId, templates, autosave])

  const editorTemplateId = () => editingTemplate?.id ?? newTemplateIdRef.current

  /** Readuce în editor copia locală: numele, descrierea, fazele, ordinea și consultanții. */
  const restoreLocalDraft = () => {
    if (!restoreOffer) return
    const { draft } = restoreOffer
    if (!editingTemplate) newTemplateIdRef.current = draft.templateId
    setTemplateName(draft.name)
    setTemplateDescription(draft.description)
    setDeadlineAnchor(draft.deadline_anchor)
    setPhases(draft.phases.map(phase => ({
      ...phase,
      expanded: false,
      activities: phase.activities.map(activity => ({
        ...activity,
        expanded: false,
        default_consultant_id: activity.default_consultant_id || '',
        document_requirements: activity.document_requirements.map(doc => ({
          ...doc,
          requirement_type: normalizeRequirementType(doc.requirement_type),
          templateFiles: [],
        })),
      })),
    })))
    setNameError(null)
    setFormError(null)
    setValidationErrors(new Set())
    setRestoreOffer(null)
  }

  const discardLocalDraft = () => {
    if (!restoreOffer) return
    if (userId) removeLocalDraft(window.localStorage, userId, restoreOffer.draft.templateId)
    setRestoreOffer(null)
  }

  /** Închide editorul fără nicio întrebare; „Anulează” trece prin `requestCancel`. */
  const closeEditor = ({ keepLocalDraft = false } = {}) => {
    // Închis după o salvare sau după „Renunță la modificări”: copia locală
    // nu mai are ce păstra. Închis fiindcă nu se mai poate salva: rămâne.
    if (userId && !keepLocalDraft) removeLocalDraft(window.localStorage, userId, editorTemplateId())
    autosave.start(null)
    editorSessionRef.current += 1
    editingTemplateRef.current = null
    setConflict(null)
    setFormNotice(null)
    setRestoreOffer(null)
    setIsDirty(false)
    setNameError(null)
    setTemplateName('')
    setTemplateDescription('')
    setDeadlineAnchor('start')
    setPhases([])
    setEditingTemplate(null)
    setFormError(null)
    setValidationErrors(new Set())
    setShowForm(false)
  }

  // Cât se salvează, editorul nu se închide: salvarea ar continua în spate și
  // propagarea ar apărea peste listă (S-29). Cu modificări nesalvate, întreabă.
  const requestCancel = async () => {
    if (savingRef.current || finishing) return
    // La o ciornă, întâi se salvează ce a rămas; întrebarea vine doar dacă
    // salvarea n-a reușit (D13).
    if (autosave.active() && await flushWithin(3000)) {
      closeEditor()
      return
    }
    const current = { name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases }
    if (templateFormDirty(formSnapshotRef.current, current) && !(await confirm({
      title: 'Renunți la modificări?',
      description: 'Ce ai schimbat de la ultima salvare se pierde.',
      confirmText: 'Renunță la modificări',
    }))) return
    closeEditor()
  }

  // Închiderea sau reîncărcarea tab-ului cere confirmare cât există ceva
  // nesalvat sau o salvare pe drum, și doar atunci: un `beforeunload` lăsat
  // mereu activ scoate pagina din bfcache (#150, 5.2).
  // La ciorne, și cât salvarea automată are ceva de trimis sau pe drum.
  const autosaveUnsettled = !['idle', 'saved'].includes(autosave.state.status)
  useEffect(() => {
    if (!showForm || !(isDirty || saving || autosaveUnsettled)) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [showForm, isDirty, saving, autosaveUnsettled])

  // După fiecare schimbare: „nesalvat” se recalculează la ~400 ms, iar copia
  // locală se scrie la ~1 s. Până la verificare, o gardă temporară întreabă
  // la închiderea tab-ului doar dacă formularul chiar diferă.
  useEffect(() => {
    if (!showForm) return
    const current = { name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases }
    const dirtyNow = () => templateFormDirty(formSnapshotRef.current, current)
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyNow()) return
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    const dirtyTimer = window.setTimeout(() => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      setIsDirty(dirtyNow())
    }, 400)
    const draftTimer = window.setTimeout(() => {
      const templateId = editingTemplate?.id ?? newTemplateIdRef.current
      // Cât e deschisă oferta de restaurare, copia veche nu se atinge: omul
      // n-a ales încă între ea și ce e pe server.
      if (!userId || !templateId || restoreOffer) return
      if (!dirtyNow()) {
        removeLocalDraft(window.localStorage, userId, templateId)
        return
      }
      writeLocalDraft(window.localStorage, userId, buildLocalDraft({
        templateId,
        isNew: !editingTemplate,
        ...current,
        baseVersion: editingTemplate?.tree_version ?? null,
        baseUpdatedAt: editingTemplate?.updated_at ?? null,
      }))
    }, 1000)
    return () => {
      window.clearTimeout(dirtyTimer)
      window.clearTimeout(draftTimer)
      window.removeEventListener('beforeunload', onBeforeUnload)
    }
  }, [showForm, templateName, templateDescription, deadlineAnchor, phases, editingTemplate, userId, restoreOffer])

  /** Salvarea automată, acum, cu limită de timp: o plecare nu așteaptă la nesfârșit. */
  const flushWithin = (ms: number) => Promise.race([
    autosave.flush(),
    new Promise<boolean>(resolve => window.setTimeout(() => resolve(false), ms)),
  ])

  // Linkurile interne (meniul, logo-ul, notificările) trec prin gardă cât e
  // deschis editorul (#150, 5.3). La ciorne, întâi se încearcă salvarea;
  // confirmarea apare doar dacă n-a reușit sau datele nu se pot salva (D13).
  useEffect(() => {
    if (!showForm) return
    setGuard({
      shouldGuard: () => savingRef.current || !autosave.isSettled()
        || templateFormDirty(formSnapshotRef.current, formRef.current),
      beforeLeave: async () => {
        if (autosave.active() && await flushWithin(3000)) return true
        return confirm({
          title: 'Ai modificări nesalvate în șablon',
          description: 'Ce ai schimbat de la ultima salvare se pierde.',
          confirmText: 'Ies fără să salvez',
        })
      },
    })
    return () => setGuard(null)
    // `flushWithin` citește `autosave`, care e stabil; garda nu trebuie refăcută la fiecare randare.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm, setGuard, confirm, autosave.flush])

  useEffect(() => { editingTemplateRef.current = editingTemplate }, [editingTemplate])
  useEffect(() => { autosaveModeRef.current = autosave.active() })

  /** Ce ar trimite salvarea automată acum, din formularul curent. */
  const autosaveInput = (): AutosaveInput<EditorForm> | null => {
    if (!autosave.active()) return null
    const form = formRef.current
    const body = buildTemplateSaveBody(form)
    return {
      body: saveBodyKey(body),
      structureKey: saveBodyStructureKey(body),
      nameKey: form.name.trim(),
      invalidReason: autosaveBlocker(form, !editingTemplateRef.current),
      // O tragere în curs sau un fișier pe drum: se salvează după.
      waiting: dragRef.current !== null || hasPendingUploads(form.phases),
      payload: form,
    }
  }

  // Ciornele se salvează singure (D2): corpul se construiește la ~300 ms după
  // ultima schimbare, ca tastarea să rămână fluidă pe șabloanele mari (S-26);
  // mașina de stări decide dacă și când pleacă. `dragId` e aici fiindcă
  // sfârșitul unei trageri nu schimbă fazele, dar deblochează salvarea.
  useEffect(() => {
    if (!showForm || !autosave.active()) return
    const timer = window.setTimeout(() => {
      const input = autosaveInput()
      if (input) autosave.update(input)
    }, 300)
    return () => window.clearTimeout(timer)
    // `autosaveInput` citește refs actualizate după fiecare randare.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm, templateName, templateDescription, deadlineAnchor, phases, editingTemplate, dragId, autosave.update])

  /** Trimite corpul salvării automate: POST la prima salvare a ciornei noi, apoi PUT cu versiunea. */
  const sendAutosave = async (body: string, { baseVersion, keepalive }: { baseVersion: number | null; keepalive: boolean }): Promise<SendResult> => {
    const session = editorSessionRef.current
    const current = editingTemplateRef.current
    const tree = JSON.parse(body) as { name: string }
    let res: Response
    try {
      res = current
        ? await apiFetch(`/api/admin/templates/${current.id}/tree`, {
            method: 'PUT',
            body: JSON.stringify({ ...tree, base_version: baseVersion }),
            keepalive,
          })
        : await apiFetch('/api/admin/templates', {
            method: 'POST',
            body: JSON.stringify({ ...tree, id: newTemplateIdRef.current, slug: generateSlug(tree.name) }),
            keepalive,
          })
    } catch {
      return { kind: 'network' }
    }
    const data = await res.json().catch(() => ({})) as Record<string, any>
    if (!res.ok) {
      // Un 403 pe o ciornă înseamnă, practic, că a fost publicată între timp
      // (seniorul și adminul primesc conflict, juniorul refuz) (7.8).
      const message = res.status === 403
        ? 'a fost publicat între timp sau nu mai ai drept de editare'
        : typeof data.message === 'string' ? data.message : undefined
      return { kind: 'http', status: res.status, code: data.code, message, data }
    }
    const saved = data.template as Template | undefined
    if (saved) {
      setTemplates(list => list.some(item => item.id === saved.id)
        ? list.map(item => item.id === saved.id ? saved : item)
        : [saved, ...list])
      if (session === editorSessionRef.current) {
        editingTemplateRef.current = saved
        setEditingTemplate(saved)
      }
    }
    return {
      kind: 'ok',
      version: (data.tree_version ?? saved?.tree_version) as number,
      // Ciorna exista deja (o cerere repetată): arborele de pe server poate
      // diferi de ce s-a trimis acum, deci se mai salvează o dată.
      matchesBody: !data.existing,
    }
  }

  /** Salvare automată reușită: ce s-a trimis e acum „salvat”; copia locală nu mai e necesară. */
  const onAutosaved = (payload: EditorForm) => {
    formSnapshotRef.current = payload
    if (!templateFormDirty(payload, formRef.current)) {
      setIsDirty(false)
      if (userId) removeLocalDraft(window.localStorage, userId, editorTemplateId())
    }
  }

  /** „Gata” la o ciornă: salvează ce a rămas și închide; dacă nu merge, editorul rămâne deschis cu motivul (D15). */
  const finishDraft = async () => {
    if (finishing) return
    // O ciornă nouă neatinsă nu are ce salva.
    if (!editingTemplate && !templateFormDirty(formSnapshotRef.current, formRef.current)) {
      closeEditor()
      return
    }
    const validation = validateTemplateForm()
    if (!validation.ok) {
      setValidationErrors(validation.errors)
      setFormError(validation.firstMessage || 'Completează câmpurile obligatorii.')
      return
    }
    setFormError(null)
    setFinishing(true)
    const saved = await autosave.flush()
    setFinishing(false)
    if (saved) {
      closeEditor()
      return
    }
    const input = autosaveInput()
    setFormError(input?.invalidReason
      || (input?.waiting ? 'Așteaptă să se termine încărcarea fișierelor, apoi apasă din nou „Gata”.' : null)
      || 'Nu s-a putut salva. Editorul rămâne deschis; modificările tale sunt păstrate pe acest dispozitiv.')
  }

  const uploadTemplateFile = async (file: File): Promise<string | null> => {
    try {
      const initRes = await apiFetch('/api/admin/templates/documents/attachment/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: file.name, type: file.type, template_id: editingTemplateRef.current?.id })
      })
      if (!initRes.ok) return null
      const initData = await initRes.json()
      const uploadRes = await fetch(initData.signedUploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type, 'Authorization': `Bearer ${initData.token}` },
        body: file
      })
      if (!uploadRes.ok) return null
      return initData.storagePath
    } catch (error) {
      console.error('Upload error:', error)
      return null
    }
  }

  /** `true` dacă s-a deschis dialogul; altfel a spus deja de ce, ca toast. */
  const openTemplatePropagation = async (templateId: string): Promise<boolean> => {
    const previewRes = await apiFetch(`/api/admin/templates/${templateId}/propagation/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    })
    const previewData = await previewRes.json().catch(() => ({}))
    if (!previewRes.ok) {
      showToast('Nu am putut încărca previzualizarea propagării. Reîncearcă.', 'error')
      return false
    }

    const preview = previewData as TemplatePropagationPreview
    const affectedEligible = (preview.eligible ?? []).filter(hasPropagationChanges)
    const ineligible = preview.ineligible ?? []

    // Se stinge și când dialogul se deschide doar ca să arate proiectele încheiate.
    if (previewData.cleared) setTemplates(current => current.map(template =>
      template.id === templateId ? { ...template, unpropagated_changes_at: null } : template))

    if (affectedEligible.length === 0 && ineligible.length === 0) {
      showToast('Nu există proiecte care necesită propagarea modificărilor.', 'info')
      return false
    }

    setPropagationTemplateId(templateId)
    setPropagationPreview(preview)
    setPropagationSelectedProjectIds(affectedEligible.map(project => project.project_id))
    setPropagationError(null)
    return true
  }

  const closeTemplatePropagation = () => {
    if (propagationApplying) return
    setPropagationTemplateId(null)
    setPropagationPreview(null)
    setPropagationSelectedProjectIds([])
    setPropagationError(null)
    // Propagarea deschisă din editor, după salvare: abia acum se iese în listă.
    if (exitAfterPropagationRef.current) {
      exitAfterPropagationRef.current = false
      closeEditor()
    }
  }

  const togglePropagationProject = (projectId: string) => {
    setPropagationSelectedProjectIds((current) =>
      current.includes(projectId)
        ? current.filter(id => id !== projectId)
        : [...current, projectId]
    )
  }

  const applyTemplatePropagation = async () => {
    if (!propagationTemplateId || propagationSelectedProjectIds.length === 0) return

    setPropagationApplying(true)
    setPropagationError(null)

    try {
      const applyRes = await apiFetch(`/api/admin/templates/${propagationTemplateId}/propagation/apply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_ids: propagationSelectedProjectIds })
      })
      const applyData = await applyRes.json().catch(() => ({}))
      if (!applyRes.ok) {
        setPropagationError(applyData?.error || 'Propagarea template-ului a eșuat')
        return
      }

      const failedResults = (applyData.results ?? []).filter((result: any) => result.status === 'failed')
      if (failedResults.length > 0) {
        const projectTitles = new Map([
          ...(propagationPreview?.eligible ?? []).map(project => [project.project_id, project.project_title] as const),
          ...(propagationPreview?.ineligible ?? []).map(project => [project.project_id, project.project_title] as const),
        ])
        setPropagationError(
          failedResults
            .map((result: any) => `${projectTitles.get(result.project_id) || result.project_id}: ${result.error || 'Propagarea a eșuat.'}`)
            .join(' ')
        )
        return
      }

      // Ce a rămas neatins spune aplicarea, nu previzualizarea: cererile închise
      // nu se modifică până la redeschidere (#109, D13), iar proiectele încheiate
      // sunt sărite (D8). Fără mesajul ăsta, adminul ar crede că s-a propagat tot.
      // Redeschiderea nu repropagă nimic, iar eticheta „Modificări neaplicate” se
      // stinge oricum (T05), deci mesajul spune ce are de făcut după.
      const results = (applyData.results ?? []) as any[]
      const closedRequests = results.flatMap(result => (result.warnings ?? [])
        .filter((warning: any) => warning.type === 'closed_request')
        .map((warning: any) => warning.name as string))
      const skippedProjects = results.filter(result => result.status === 'skipped').length
      const notes: string[] = []
      if (closedRequests.length > 0) {
        // Aceeași cerere din șablon poate fi închisă în mai multe proiecte: se
        // numără fiecare, dar numele apare o dată.
        const uniqueNames = [...new Set(closedRequests)]
        const names = uniqueNames.slice(0, 3).map(name => `„${name}”`).join(', ')
        notes.push(`${countLabel(closedRequests.length, 'cerere închisă a rămas neschimbată', 'cereri închise au rămas neschimbate')} (${names}${uniqueNames.length > 3 ? ', …' : ''}); după redeschidere, propagă din nou șablonul`)
      }
      if (skippedProjects > 0) notes.push(countLabel(skippedProjects, 'proiect a fost sărit', 'proiecte au fost sărite'))
      if (notes.length > 0) showToast(`Modificările template-ului au fost propagate. ${notes.join('. ')}.`, 'warning')
      else showToast('Modificările template-ului au fost propagate.', 'success')
      const appliedId = propagationTemplateId
      setTemplates(current => current.map(template =>
        template.id === appliedId ? { ...template, unpropagated_changes_at: applyData.pending ? (template.unpropagated_changes_at || new Date().toISOString()) : null } : template))
      closeTemplatePropagation()
    } catch (error: any) {
      setPropagationError(error?.message || 'Propagarea template-ului a eșuat')
    } finally {
      setPropagationApplying(false)
    }
  }

  /**
   * Salvarea manuală. `overrides` vine doar de la „Păstrează versiunea mea”:
   * arborele cu id-urile refăcute și versiunea actuală de pe server.
   */
  const handleSave = async (overrides?: { phases?: TemplatePhase[]; baseVersion?: number }) => {
    if (savingRef.current) return
    const savePhases = overrides?.phases ?? phases
    const validation = validateTemplateForm()
    if (!validation.ok) {
      setValidationErrors(validation.errors)
      setFormError(validation.firstMessage || 'Completează câmpurile obligatorii înainte de salvare.')
      return
    }

    // Fișierele se urcă la atașare (D9): cât unul e pe drum sau a eșuat,
    // salvarea nu pleacă, ca nicio cerere să nu ajungă fără el.
    const uploadProblem = pendingUploadMessage(savePhases)
    if (uploadProblem) {
      setFormError(uploadProblem)
      return
    }

    setFormError(null)
    setValidationErrors(new Set())
    savingRef.current = true
    setSaving(true)
    try {
      // Tot arborele pleacă într-o singură cerere: serverul compară cu ce are
      // și scrie doar diferențele, într-o singură tranzacție.
      const tree = buildTemplateSaveBody({ name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases: savePhases })

      // Slug-ul șablonului se stabilește doar la creare: e un identificator
      // intern, iar regenerat din nume se lovea de unicitate.
      // Editarea trimite versiunea de la care a pornit (#150): dacă între timp
      // a salvat altcineva, serverul refuză în loc să suprascrie. Crearea
      // trimite id-ul ciornei, ca o cerere repetată să nu dubleze șablonul.
      const res = editingTemplate
        ? await apiFetch(`/api/admin/templates/${editingTemplate.id}/tree`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...tree, base_version: overrides?.baseVersion ?? editingTemplate.tree_version }),
          })
        : await apiFetch('/api/admin/templates', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...tree, id: newTemplateIdRef.current || undefined, slug: generateSlug(tree.name) }),
          })
      if (!res.ok) {
        const data = await res.json().catch(() => ({}))
        const message = typeof data?.message === 'string' && data.message ? data.message : null
        if (res.status === 409 && (data?.code === 'template_version_conflict' || data?.code === 'template_item_gone')) {
          await onVersionConflict(data)
          return
        }
        if (res.status === 409 && data?.code === 'template_name_taken') {
          // Numele e al altui șablon (D10): mesajul stă sub „Nume șablon”.
          setNameError(message || 'Există deja un șablon cu acest nume. Alege alt nume.')
          return
        }
        if (res.status === 428) {
          // Editor vechi într-un tab uitat deschis: copia locală păstrează tot.
          setFormError(message || 'Editorul a fost actualizat. Reîncarcă pagina ca să poți salva.')
          return
        }
        throw new Error(message || `Nu am putut salva șablonul (${res.status})`)
      }
      const saved: Template = (await res.json()).template

      // Arborele salvat vine în răspuns, deci lista nu se mai reîncarcă.
      setTemplates(current => editingTemplate
        ? current.map(template => template.id === saved.id ? saved : template)
        : [saved, ...current])

      if (editingTemplate && editingTemplate.status === 'published') {
        if (isAdmin) {
          // Dialogul de propagare se deschide peste editor; editorul se
          // închide odată cu el (aplicat sau „Mai târziu”).
          if (await openTemplatePropagation(saved.id)) {
            exitAfterPropagationRef.current = true
            formSnapshotRef.current = { name: templateName, description: templateDescription, deadline_anchor: deadlineAnchor, phases }
            return
          }
        } else {
          showToast('Șablonul a fost salvat. Un administrator poate propaga modificările în proiecte.', 'success')
        }
      }

      closeEditor()
    } catch (error: any) {
      showToast(error?.message || 'Nu am putut salva template-ul. Reîncearcă.', 'error')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  /** Formularul de acum intră în copia locală, imediat, nu la următorul pas al temporizatorului. */
  const persistLocalDraftNow = () => {
    if (!userId) return
    writeLocalDraft(window.localStorage, userId, buildLocalDraft({
      templateId: editorTemplateId(),
      isNew: !editingTemplate,
      name: templateName,
      description: templateDescription,
      deadline_anchor: deadlineAnchor,
      phases,
      baseVersion: editingTemplate?.tree_version ?? null,
      baseUpdatedAt: editingTemplate?.updated_at ?? null,
    }))
  }

  // Altcineva a salvat între timp. Modificările de aici intră în copia
  // locală, apoi omul alege (D11).
  const onVersionConflict = async (data: { template?: Template }) => {
    persistLocalDraftNow()
    let template = data.template ?? null
    if (!template && editingTemplate) {
      // Un element șters între timp vine fără arbore: îl cerem.
      const res = await apiFetch(`/api/admin/templates/${editingTemplate.id}`).catch(() => null)
      template = res?.ok ? ((await res.json()).template as Template) : null
    }
    if (!template) {
      setFormError('Șablonul a fost modificat între timp de altcineva. Reîncarcă pagina; modificările tale sunt păstrate pe acest dispozitiv.')
      return
    }
    // O ciornă publicată între timp (7.8): nu mai se salvează singură.
    // Editorul trece pe șablonul publicat, cu „Salvează modificările”, iar
    // modificările de aici rămân de restaurat din copia locală.
    if (editingTemplateRef.current?.status === 'draft' && template.status === 'published') {
      setTemplates(current => current.map(item => item.id === template.id ? template : item))
      if (!canEditTemplate(template)) {
        closeEditor({ keepLocalDraft: true })
        showToast('Șablonul a fost publicat între timp — doar un administrator sau un consultant senior îl mai poate edita. Modificările tale rămân pe acest dispozitiv.', 'warning')
        return
      }
      openTemplateInEditor(template)
      setFormNotice('Șablonul a fost publicat între timp; modificările se salvează acum cu «Salvează modificările».')
      return
    }
    setConflict({ template })
  }

  // „Încarcă versiunea actuală”: editorul trece pe ce e salvat acum, iar
  // copia locală se oferă spre restaurare, cu avertismentul că e depășită.
  const loadCurrentVersion = () => {
    if (!conflict) return
    const { template } = conflict
    setConflict(null)
    setTemplates(current => current.map(item => item.id === template.id ? template : item))
    if (!canEditTemplate(template)) {
      closeEditor({ keepLocalDraft: true })
      showToast('Șablonul a fost publicat între timp — doar un administrator sau un consultant senior îl mai poate edita. Modificările tale rămân pe acest dispozitiv.', 'warning')
      return
    }
    openTemplateInEditor(template)
  }

  // „Păstrează versiunea mea”: încă o confirmare, apoi arborele din editor
  // pleacă peste versiunea actuală. Ce a scos celălalt și există încă aici
  // se recreează sub id-uri noi.
  const keepMyVersion = async () => {
    if (!conflict) return
    if (!(await confirm({
      title: 'Suprascrii ce a salvat celălalt utilizator?',
      description: 'Ce a adăugat sau schimbat celălalt utilizator după ce ai deschis editorul se pierde.',
      confirmText: 'Suprascrie',
    }))) return
    const { template } = conflict
    const remapped = reidentifyRemovedItems(phases, treeIds(template.phases), treeIds(formSnapshotRef.current.phases), generateId)
    setConflict(null)
    setPhases(remapped)
    setEditingTemplate(current => current ? { ...current, tree_version: template.tree_version } : current)
    if (autosave.active()) {
      // Ciorna: salvarea automată pornește de la versiunea actuală; următoarea
      // ei actualizare (cu fazele refăcute) trimite arborele de aici.
      autosave.resume({ body: null, structureKey: null, version: template.tree_version ?? null })
      return
    }
    await handleSave({ phases: remapped, baseVersion: template.tree_version })
  }

  const requestDeleteTemplate = (template: Template) => {
    const phaseCount = template.phases?.length ?? 0
    const activityCount = template.phases?.reduce(
      (sum, phase) => sum + (phase.activities?.length ?? 0),
      0
    ) ?? 0

    setDeleteError(null)
    setDeleteTarget({
      type: 'template',
      templateId: template.id,
      templateName: template.name,
      phaseCount,
      activityCount,
      documentCount: countTemplateDocuments(template),
    })
  }

  const duplicateTemplate = async (template: Template) => {
    if (!canManageTemplates || duplicatingId) return
    // Copierea durează câteva secunde, deci întâi o confirmare (S-23).
    const phaseCount = template.phases?.length ?? 0
    const activityCount = template.phases?.reduce((sum, phase) => sum + (phase.activities?.length ?? 0), 0) ?? 0
    if (!(await confirm({
      title: `Duplici șablonul «${template.name}»?`,
      description: `Se copiază ${countLabel(phaseCount, 'fază', 'faze')}, ${countLabel(activityCount, 'activitate', 'activități')}, ${countLabel(countTemplateDocuments(template), 'cerere', 'cereri')} și fișierele-model. Durează câteva secunde.`,
      confirmText: 'Duplică',
    }))) return
    try {
      setDuplicatingId(template.id)
      const res = await apiFetch(`/api/admin/templates/${template.id}/duplicate`, { method: 'POST' })
      const data = await res.json().catch(() => null)
      if (!res.ok) throw new Error(data?.error || 'Nu am putut duplica șablonul.')
      // Copia vine cu tot arborele dintr-o singură cerere; restul listei rămâne.
      const treeRes = await apiFetch(`/api/admin/templates/${data.template.id}`)
      const treeData = await treeRes.json().catch(() => null)
      if (!treeRes.ok || !treeData?.template) throw new Error(treeData?.error || 'Copia a fost creată, dar nu am putut-o încărca.')
      setTemplates(current => [treeData.template, ...current])
      showToast(`Am creat „${treeData.template.name}”.`, 'success')
    } catch (error: any) {
      showToast(error?.message || 'Nu am putut duplica șablonul.', 'error')
    } finally {
      setDuplicatingId(null)
    }
  }

  const requestPublishTemplate = (template: Template) => {
    if (!isAdmin || template.status === 'published') return
    setPublishError(null)
    setPublishTarget(template)
  }

  const closePublishModal = () => {
    if (publishLoading) return
    setPublishTarget(null)
    setPublishError(null)
  }

  const confirmPublishTemplate = async () => {
    if (!publishTarget || !isAdmin || publishTarget.status === 'published') return

    try {
      setPublishLoading(true)
      setPublishError(null)
      const res = await apiFetch(`/api/admin/templates/${publishTarget.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'published' }),
      })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        throw new Error(data?.error || 'Template-ul nu a putut fi publicat')
      }
      // Se schimbă doar statusul; restul listei rămâne cum e.
      const { template: published } = await res.json()
      setTemplates(current => current.map(template =>
        template.id === published.id ? { ...template, status: published.status } : template))
      setPublishTarget(null)
    } catch (error: any) {
      setPublishError(error?.message || 'Template-ul nu a putut fi publicat')
    } finally {
      setPublishLoading(false)
    }
  }

  const closeDeleteModal = () => {
    if (deleteLoading) return
    setDeleteTarget(null)
    setDeleteError(null)
  }

  const confirmDeleteTarget = async () => {
    if (!deleteTarget) return

    try {
      setDeleteLoading(true)
      setDeleteError(null)
      const res = await apiFetch(`/api/admin/templates/${deleteTarget.templateId}`, { method: 'DELETE' })
      if (!res.ok) {
        const data = await res.json().catch(() => null)
        throw new Error(data?.error || 'Eroare la ștergerea template-ului')
      }
      const deletedId = deleteTarget.templateId
      setTemplates(current => current.filter(template => template.id !== deletedId))
      setDeleteTarget(null)
    } catch (error: any) {
      setDeleteError(error?.message || 'Eroare la ștergere')
    } finally {
      setDeleteLoading(false)
    }
  }

  /** Deschide editorul pe arborele dat, cu oferta de restaurare a copiei locale, dacă e cazul. */
  const openTemplateInEditor = useCallback((template: Template) => {
    editorSessionRef.current += 1
    editingTemplateRef.current = template
    setEditingTemplate(template)
    setFormNotice(null)
    setTemplateName(template.name)
    setTemplateDescription(template.description || '')
    const anchor: DeadlineAnchor = isDeadlineAnchor(template.deadline_anchor) ? template.deadline_anchor : 'start'
    setDeadlineAnchor(anchor)
    setFormError(null)
    setValidationErrors(new Set())
    const editablePhases: TemplatePhase[] = template.phases?.map(p => ({
      id: p.id,
      name: p.name,
      project_status_id: p.project_status_id,
      // Strânse la deschidere (S-24): un șablon mare se citește întâi pe faze.
      // Erorile de validare deschid ce e greșit; o fază nouă se deschide.
      expanded: false,
      activities: p.activities?.map((a: any) => ({
        id: a.id,
        name: a.name,
        expanded: false,
        default_consultant_id: a.default_consultant_id || '',
        deadline_offset_days: typeof a.deadline_offset_days === 'number' ? a.deadline_offset_days : null,
        document_requirements: a.document_requirements?.map((d: any) => ({
          id: d.id,
          name: d.name,
          description: d.description || '',
          is_outgoing: d.is_outgoing === true,
          requirement_type: normalizeRequirementType(d.requirement_type, d.is_mandatory),
          deadline_offset_days: typeof d.deadline_offset_days === 'number' ? d.deadline_offset_days : null,
          templateFiles: [],
          templateAttachments: d.attachments?.length
            ? d.attachments
            : d.attachment_path
            ? [{
                id: `legacy-${d.id}`,
                storage_path: d.attachment_path,
                original_name: d.attachment_original_name || null,
                missing_at: d.attachment_missing_at || null,
              }]
            : [],
          templateFileName: d.attachment_original_name || (d.attachment_path ? d.attachment_path.split('/').pop() || null : null),
          templateFileMissingAt: d.attachment_missing_at || d.attachments?.find((attachment: TemplateAttachment) => attachment.missing_at)?.missing_at || null,
          templateFileRemoved: false,
        })) || []
      })) || []
    })) || []
    setPhases(editablePhases)
    const serverForm = { name: template.name, description: template.description || '', deadline_anchor: anchor, phases: editablePhases }
    formSnapshotRef.current = serverForm
    // Ciornele se salvează singure, pornind de la versiunea deschisă; șabloanele
    // publicate rămân pe „Salvează modificările” (D1).
    if (template.status === 'draft') {
      const body = buildTemplateSaveBody(serverForm)
      autosave.start({ body: saveBodyKey(body), structureKey: saveBodyStructureKey(body), version: template.tree_version ?? null })
    } else {
      autosave.start(null)
    }
    // O copie locală rămasă de la o ieșire forțată se oferă spre restaurare,
    // dacă diferă de ce e pe server; una identică nu mai are rost (D12).
    const draft = userId ? readLocalDraft(window.localStorage, userId, template.id) : null
    if (draft && localDraftDiffers(draft, serverForm)) {
      setRestoreOffer({ draft, stale: localDraftIsStale(draft, template) })
    } else {
      if (draft && userId) removeLocalDraft(window.localStorage, userId, template.id)
      setRestoreOffer(null)
    }
    setShowForm(true)
  }, [userId, autosave])

  // Editorul pornește din arborele proaspăt, nu din lista încărcată la
  // deschiderea paginii: versiunea lui e cea pe care o va trimite la salvare,
  // iar o listă veche ar da conflict de la prima salvare (#150).
  const handleEdit = useCallback(async (template: Template) => {
    if (!(canManageTemplates || template.status === 'draft')) return
    let fresh = template
    try {
      const res = await apiFetch(`/api/admin/templates/${template.id}`)
      if (res.status === 404) {
        setTemplates(current => current.filter(item => item.id !== template.id))
        showToast('Șablonul nu mai există: a fost șters între timp.', 'error')
        return
      }
      if (res.ok) {
        const loaded = (await res.json()).template as Template | undefined
        if (loaded) {
          fresh = loaded
          setTemplates(current => current.map(item => item.id === loaded.id ? loaded : item))
        }
      }
    } catch {
      // Fără rețea: editorul pornește din listă; salvarea va spune dacă e depășită.
    }
    if (!(canManageTemplates || fresh.status === 'draft')) {
      showToast('Șablonul a fost publicat între timp — doar un administrator sau un consultant senior îl mai poate edita.', 'info')
      return
    }
    openTemplateInEditor(fresh)
  }, [apiFetch, canManageTemplates, openTemplateInEditor, showToast])

  // Legătura care lipsea: `/admin` (panoul-director) trimite aici cu
  // ?edit=<id> sau ?new=1 fiindcă lista lui e doar de citit. Fără asta un
  // administrator nu avea cum să ajungă la editarea unui șablon existent.
  useEffect(() => {
    if (loading || deepLinkAppliedRef.current) return
    const editId = searchParams.get('edit')
    const isNew = searchParams.get('new') === '1'
    if (!editId && !isNew) return

    deepLinkAppliedRef.current = true
    if (editId) {
      const target = templates.find(t => t.id === editId)
      if (target && (canManageTemplates || target.status === 'draft')) {
        void handleEdit(target)
      } else if (target) {
        showToast('Acest șablon e publicat — doar un administrator sau un consultant senior îl poate edita.', 'info')
      } else {
        showToast('Șablonul căutat nu a fost găsit.', 'error')
      }
    } else if (isNew) {
      openCreateForm()
    }
    router.replace('/admin/templates')
  }, [loading, templates, searchParams, canManageTemplates, handleEdit, openCreateForm, router, showToast])

  const affectedPropagationProjects = (propagationPreview?.eligible ?? []).filter(hasPropagationChanges)
  const selectedPropagationProjects = affectedPropagationProjects.filter(project =>
    propagationSelectedProjectIds.includes(project.project_id)
  )
  const selectedPropagationTotals = sumPropagationTotals(selectedPropagationProjects)
  const allPropagationProjectsSelected =
    affectedPropagationProjects.length > 0 &&
    affectedPropagationProjects.every(project => propagationSelectedProjectIds.includes(project.project_id))
  const deleteModalText = getDeleteModalText(deleteTarget)

  // Căutarea (#112): numele, descrierea, programul și fazele și activitățile din șablon.
  const templateHits = useMemo(() => searchItems(templates, templateSearch, (t): SearchField[] => [
    { key: 'name', label: 'Nume', value: t.name },
    { key: 'description', label: 'Descriere', value: t.description },
    { key: 'program', label: 'Program', value: programLabel(t.measure), shown: false },
    { key: 'phases', label: 'Faze', value: (t.phases ?? []).map(phase => phase.name).join(', '), shown: false },
    {
      key: 'activities',
      label: 'Activități',
      value: (t.phases ?? []).flatMap(phase => (phase.activities ?? []).map(activity => activity.name)).join(', '),
      shown: false,
    },
  ]), [templates, templateSearch])
  const filteredTemplates = useMemo(() => templateHits.map(hit => hit.item), [templateHits])

  // Ciornele (și șablonul nou) se salvează singure; publicatele, manual (D1).
  const isDraftEditor = showForm && (!editingTemplate || editingTemplate.status === 'draft')

  const formActivityCount = phases.reduce((sum, phase) => sum + phase.activities.length, 0)
  const formSummary = [
    countLabel(phases.length, 'fază', 'faze'),
    countLabel(formActivityCount, 'activitate', 'activități'),
    countLabel(phases.reduce((sum, phase) => sum + countPhaseDocuments(phase), 0), 'cerere de document', 'cereri de documente'),
  ].join(' · ')

  const totalFaze = templates.reduce((sum, template) => sum + template.phases.length, 0)
  const totalActivitati = templates.reduce((sum, template) => sum + template.phases.reduce((count, phase) => count + (phase.activities?.length ?? 0), 0), 0)

  if (authLoading || loading) {
    return (
      <div className="flex h-[60vh] items-center justify-center" role="status" aria-live="polite">
        <Spinner size="md" />
        <span className="sr-only">Se încarcă șabloanele…</span>
      </div>
    )
  }

  return (
    <div>
      {/* Lista e pagină din meniu: antet lipit, cu căutarea și „Șablon nou” la
          vedere la orice derulare (S-33). Editorul e nivelul 2: fâșia
          „Șabloane / <nume>”, cu „Șabloane” ca drum înapoi (S-32). */}
      {showForm && (
        <LocationStrip
          segments={[
            { label: 'Șabloane', onClick: () => { void requestCancel() } },
            { label: editingTemplate ? (editingTemplate.name.trim() || 'Șablon fără nume') : 'Șablon nou' },
          ]}
        />
      )}

      {!showForm && (
        <>
          <PageHeader
            title="Șabloane"
            subtitle={`${countLabel(templates.length, 'șablon', 'șabloane')} · ${countLabel(totalFaze, 'fază', 'faze')} · ${countLabel(totalActivitati, 'activitate', 'activități')}`}
            actions={
              <>
                {templates.length > 0 && (
                  <div className="min-w-0 flex-1 sm:w-72 sm:flex-none">
                    <SearchInput value={templateSearch} onChange={setTemplateSearch} placeholder="Caută după nume sau descriere…" label="Caută șabloane" />
                  </div>
                )}
                <Button data-tooltip="Pornește un șablon nou de faze și activități" variant="primary" onClick={openCreateForm}>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  Șablon nou
                </Button>
              </>
            }
          />

          <div className="pb-10">
            {templates.length === 0 ? (
              <EmptyState
                title="Niciun șablon creat"
                action={
                  <Button data-tooltip="Pornește un șablon nou de faze și activități" variant="primary" onClick={openCreateForm}>
                    <Plus className="h-4 w-4" aria-hidden="true" /> Creează primul șablon
                  </Button>
                }
              >
                Un șablon codifică felul în care lucrezi un tip de finanțare: fazele, activitățile și documentele cerute. Creează-l o dată, refolosește-l la fiecare proiect nou.
              </EmptyState>
            ) : filteredTemplates.length === 0 ? (
              <EmptyState
                title="Niciun șablon nu se potrivește"
                action={<Button data-tooltip="Golește căutarea și arată toate șabloanele" variant="secondary" onClick={() => setTemplateSearch('')}>Șterge căutarea</Button>}
              >
                Încearcă alt termen de căutare.
              </EmptyState>
            ) : (
              <div className="overflow-hidden rounded-[var(--radius-plate)] border border-rule bg-plate">
                <table className="block w-full table-fixed border-collapse text-sm lg:table">
                    <thead className="hidden lg:table-header-group">
                      <tr className="border-b border-rule bg-paper-sunk">
                        {/* Acțiunile au loc rezervat; numele se rupe în lățimea rămasă. */}
                        <th scope="col" className="px-3 py-2 text-left text-[11px] font-normal uppercase tracking-[0.08em] text-ink-soft">Șablon</th>
                        <th scope="col" className="w-40 px-3 py-2 text-left text-[11px] font-normal uppercase tracking-[0.08em] text-ink-soft">Status</th>
                        <th scope="col" className="w-16 px-3 py-2 text-right text-[11px] font-normal uppercase tracking-[0.08em] text-ink-soft">Faze</th>
                        <th scope="col" className="w-24 px-3 py-2 text-right text-[11px] font-normal uppercase tracking-[0.08em] text-ink-soft">Activități</th>
                        <th scope="col" className="w-24 px-3 py-2 text-right text-[11px] font-normal uppercase tracking-[0.08em] text-ink-soft">Documente</th>
                        <th scope="col" className="w-14 px-3 py-2"><span className="sr-only">Acțiuni</span></th>
                      </tr>
                    </thead>
                    <tbody className="block lg:table-row-group">
                      {templateHits.map(({ item: template, matches }) => {
                        const phaseCount = template.phases?.length || 0
                        const activityCount = template.phases?.reduce((sum, p) => sum + (p.activities?.length || 0), 0) || 0
                        const expanded = expandedTemplateIds.has(template.id)
                        const detailsId = `faze-template-${template.id}`
                        const editable = canEditTemplate(template)
                        return (
                          <Fragment key={template.id}>
                            <tr
                              onClick={() => phaseCount > 0 && toggleTemplateExpanded(template.id)}
                              className={`flex flex-wrap items-center border-b border-rule last:border-b-0 transition-colors lg:table-row ${phaseCount > 0 ? 'cursor-pointer hover:bg-paper-sunk' : ''} ${expanded ? 'bg-paper-sunk' : ''}`}
                            >
                              <td className="w-full px-3 pb-1 pt-2.5 lg:w-auto lg:py-2">
                                <div className="flex items-center gap-1.5">
                                  {phaseCount > 0 ? (
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); toggleTemplateExpanded(template.id) }}
                                      aria-expanded={expanded}
                                      aria-controls={expanded ? detailsId : undefined}
                                      aria-label={`${expanded ? 'Ascunde' : 'Arată'} fazele — ${template.name}`}
                                      className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:text-ink"
                                    >
                                      <ChevronRight className={`h-3.5 w-3.5 transition-transform ${expanded ? 'rotate-90' : ''}`} aria-hidden />
                                    </button>
                                  ) : (
                                    <span className="w-6 flex-shrink-0" aria-hidden />
                                  )}
                                  <div className="min-w-0 break-words">
                                    <span className="block font-medium text-ink"><Highlight text={template.name} ranges={rangesOf(matches, 'name')} /></span>
                                    {template.description && (
                                      <span className="mt-0.5 text-xs leading-5 text-ink-soft line-clamp-1" title={template.description}><Highlight text={template.description} ranges={rangesOf(matches, 'description')} /></span>
                                    )}
                                    <FoundIn matches={matches} className="mt-0.5" />
                                    <span className="mt-0.5 block text-xs text-ink-soft lg:hidden">
                                      {countLabel(phaseCount, 'fază', 'faze')} · {countLabel(activityCount, 'activitate', 'activități')} · {countLabel(countTemplateDocuments(template), 'document', 'documente')}
                                    </span>
                                  </div>
                                </div>
                              </td>
                              <td className="max-w-full px-3 pb-2 lg:py-2">
                                <div className="flex flex-col items-start gap-1">
                                  {/* Ce înseamnă statutul la crearea unui proiect (S-22): acolo
                                      apar doar șabloanele publicate și active (TemplateSelector). */}
                                  <span data-tooltip={templateStatusHint(template)} className="inline-flex">
                                    <Signal tone={template.status === 'draft' ? 'draft' : 'ok'}>
                                      {template.status === 'draft' ? 'Ciornă' : 'Publicat'}
                                    </Signal>
                                  </span>
                                  {/* Seniorul poate schimba un șablon publicat, dar numai adminul
                                      aplică schimbarea în proiecte: eticheta e și intrarea spre asta. */}
                                  {isAdmin && template.status === 'published' && template.unpropagated_changes_at && (
                                    <button
                                      type="button"
                                      onClick={(e) => { e.stopPropagation(); void openTemplatePropagation(template.id) }}
                                      title="Deschide aplicarea modificărilor în proiectele existente"
                                      className="max-w-full rounded-[var(--radius-plate)] text-left transition-opacity hover:opacity-80"
                                    >
                                      <Signal tone="warn">Modificări neaplicate în proiecte</Signal>
                                    </button>
                                  )}
                                </div>
                              </td>
                              <td className="hidden px-3 py-2 text-right tabular-nums text-ink-soft lg:table-cell">{phaseCount}</td>
                              <td className="hidden px-3 py-2 text-right tabular-nums text-ink-soft lg:table-cell">{activityCount}</td>
                              <td className="hidden px-3 py-2 text-right tabular-nums text-ink-soft lg:table-cell">{countTemplateDocuments(template)}</td>
                              <td className="ml-auto px-3 pb-2 lg:ml-0 lg:py-2">
                                {/* Toate acțiunile într-un singur „⋯”: patru iconițe una lângă
                                    alta se apăsau din greșeală (S-30). */}
                                <div className="flex items-center justify-end" onClick={(e) => e.stopPropagation()}>
                                  <RowActionsMenu
                                    label={`Acțiuni pentru șablonul ${template.name}`}
                                    tooltip="Acțiuni șablon"
                                    busy={duplicatingId === template.id}
                                    triggerClassName="inline-flex h-11 w-11 items-center justify-center rounded-[var(--radius-plate)] text-ink-faint transition-colors duration-[120ms] hover:bg-paper-sunk hover:text-ink disabled:opacity-60 pointer-fine:h-8 pointer-fine:w-8"
                                    actions={[
                                      { label: 'Editează', icon: <Edit2 className="h-4 w-4" />, hidden: !editable, onSelect: () => { void handleEdit(template) } },
                                      { label: 'Publică', icon: <Check className="h-4 w-4" />, hidden: !(isAdmin && template.status === 'draft'), onSelect: () => requestPublishTemplate(template) },
                                      { label: 'Duplică', icon: <Copy className="h-4 w-4" />, hidden: !canManageTemplates || duplicatingId !== null, onSelect: () => { void duplicateTemplate(template) } },
                                      { label: 'Șterge', icon: <Trash2 className="h-4 w-4" />, danger: true, hidden: !canManageTemplates, onSelect: () => requestDeleteTemplate(template) },
                                    ]}
                                  />
                                </div>
                              </td>
                            </tr>
                            {expanded && phaseCount > 0 && (
                              <tr id={detailsId} className="block border-b border-rule bg-paper-sunk last:border-b-0 lg:table-row">
                                <td colSpan={6} className="block break-words px-3 py-2.5 pl-10 lg:table-cell">
                                  {/* Fazele curg pe coloane, în ordine de sus în jos: nouă faze încap în trei rânduri. */}
                                  <ol className="columns-1 gap-x-10 sm:columns-2 xl:columns-3">
                                    {template.phases.map((phase, index) => (
                                      <li key={phase.id} className="flex break-inside-avoid items-baseline gap-x-2.5 py-0.5 text-sm">
                                        {/* Banda după poziție, aceeași pe care faza o poartă în proiect. */}
                                        <span
                                          aria-hidden="true"
                                          className="mt-1 h-3.5 w-[var(--sg-rail)] shrink-0 self-start rounded-[1px]"
                                          style={{ background: bandVar(bandFor(index)) }}
                                        />
                                        <span className="w-5 shrink-0 tabular-nums text-ink-soft">{index + 1}.</span>
                                        <span className="min-w-0 flex-1 font-medium text-ink"><Highlight text={phase.name} query={templateSearch} /></span>
                                        <span className="shrink-0 text-xs text-ink-soft">
                                          {countLabel(phase.activities?.length || 0, 'activitate', 'activități')}
                                        </span>
                                      </li>
                                    ))}
                                  </ol>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        )
                      })}
                    </tbody>
                </table>
              </div>
            )}
          </div>
        </>
      )}

      {showForm && (
        <>
          <h1 className="text-2xl font-bold tracking-tight text-ink md:text-3xl">
            {editingTemplate ? 'Editează șablonul' : 'Șablon nou'}
          </h1>
          <p className="mt-1 hidden text-sm text-ink-soft sm:block">
            {isDraftEditor
              ? 'Modificările se salvează automat, pe măsură ce lucrezi.'
              : 'Modifică fazele, activitățile și cererile de documente ale acestui șablon.'}
          </p>

          <div className="mt-4 space-y-4">
            {restoreOffer && (
              <FeedbackMessage variant="warning">
                <p>
                  Ai modificări nesalvate din {new Intl.DateTimeFormat('ro-RO', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(restoreOffer.draft.savedAt))}.
                  {restoreOffer.stale && ' Între timp, șablonul a fost modificat de altcineva; restaurarea înlocuiește modificările lui.'}
                </p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <Button size="sm" variant="primary" onClick={restoreLocalDraft} data-tooltip="Readu în editor modificările păstrate pe acest dispozitiv">
                    Restaurează
                  </Button>
                  <Button size="sm" variant="quiet" onClick={discardLocalDraft} data-tooltip="Șterge copia păstrată și rămâi cu șablonul salvat">
                    Renunță
                  </Button>
                </div>
              </FeedbackMessage>
            )}
            {formNotice && <FeedbackMessage variant="info" onDismiss={() => setFormNotice(null)}>{formNotice}</FeedbackMessage>}
            {formError && <FeedbackMessage variant="error">{formError}</FeedbackMessage>}

            <Plate className="p-4">
              <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                <Camp label="Nume șablon" required error={nameError ?? (hasValidationError('template:name') ? 'Numele șablonului este obligatoriu.' : null)}>
                  <input
                    type="text"
                    value={templateName}
                    onChange={(e) => {
                      setTemplateName(e.target.value)
                      setNameError(null)
                      clearValidationError('template:name')
                    }}
                    onBlur={() => autosave.blur()}
                    placeholder="Ex: Proiect Standard"
                    className={hasValidationError('template:name') ? inputErrorClass : inputClass}
                  />
                </Camp>
                {/* Ancora termenelor relative (#152): una pe șablon. */}
                <Camp
                  label="Termenele se socotesc de la"
                  hint={deadlineAnchor === 'start'
                    ? 'La crearea proiectului se poate da data de început; termenele cad la N zile după ea.'
                    : 'La crearea proiectului se poate da data-limită; termenele cad cu N zile înaintea ei.'}
                >
                  <select
                    value={deadlineAnchor}
                    onChange={e => changeDeadlineAnchor(e.target.value as DeadlineAnchor)}
                    className={inputClass}
                    data-testid="ancora-termene"
                  >
                    <option value="start">Începutul proiectului</option>
                    <option value="end">Data-limită (de exemplu, depunerea)</option>
                  </select>
                </Camp>
                {/* Pe toată lățimea, crește cu textul până la 8 rânduri (S-25). */}
                <div className="md:col-span-2">
                  <Camp label="Descriere">
                    <AutoGrowTextarea
                      value={templateDescription}
                      onChange={setTemplateDescription}
                      onBlur={autosave.blur}
                      placeholder="Descriere scurtă…"
                    />
                  </Camp>
                </div>
              </div>
            </Plate>

            <section aria-labelledby="faze-sablon">
              <div className="mb-2 flex min-h-9 items-center justify-between gap-3">
                <h2 id="faze-sablon" className="text-sm font-semibold text-ink">Faze și activități</h2>
                {phases.length > 1 && (
                  <Button data-tooltip={allPhasesExpanded ? 'Închide toate fazele șablonului' : 'Deschide toate fazele șablonului, cu activitățile lor'} variant="quiet" size="sm" onClick={() => setAllPhasesExpanded(!allPhasesExpanded)}>
                    {allPhasesExpanded
                      ? <ChevronsDownUp className="h-3.5 w-3.5" aria-hidden="true" />
                      : <ChevronsUpDown className="h-3.5 w-3.5" aria-hidden="true" />}
                    {allPhasesExpanded ? 'Restrânge toate fazele' : 'Extinde toate fazele'}
                  </Button>
                )}
              </div>

              {phases.length === 0 ? (
                <EmptyState title="Nicio fază încă">
                  Un șablon fără faze nu poate fi salvat. Adaugă prima fază pentru a începe să definești fluxul de lucru.
                </EmptyState>
              ) : (
                <PhaseList
                  phases={phases}
                  anchor={deadlineAnchor}
                  consultants={consultants}
                  errors={validationErrors}
                  dragId={dragId}
                  actions={editorActions}
                />
              )}

              <button data-tooltip="Adaugă o fază nouă la sfârșitul șablonului"
                type="button"
                onClick={() => setNameDialog({ kind: 'new-phase' })}
                className="mt-3 flex min-h-11 w-full items-center justify-center gap-2 rounded-[var(--radius-plate)] border border-dashed border-rule-strong px-4 py-2 text-sm font-semibold text-ink-soft transition-colors duration-[120ms] hover:border-[var(--sg-accent)] hover:bg-[var(--sg-accent-soft)] hover:text-[var(--sg-accent)]"
              >
                <Plus className="h-4 w-4" aria-hidden="true" /> Adaugă fază nouă
              </button>
            </section>
          </div>

          {/* Bara de salvare rămâne la vedere: la un șablon cu zeci de cereri,
              butonul de la capătul paginii era la câteva ecrane distanță. */}
          <div className="sticky bottom-0 z-10 -mx-4 mt-6 border-t border-rule bg-paper px-4 py-3 sm:-mx-6 sm:px-6 lg:-mx-10 lg:px-10">
            <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0 text-sm leading-5">
                <p className="hidden sm:block">
                  <span className="block truncate font-semibold text-ink">
                    {templateName.trim() ? `„${templateName.trim()}”` : 'Șablon fără nume'}
                  </span>
                  <span className="mt-0.5 block truncate text-xs text-ink-soft">{formSummary}</span>
                </p>
                {/* Starea salvării automate stă la vedere și pe telefon (D10). */}
                {isDraftEditor && <AutosaveStatus state={autosave.state} onRetry={autosave.retryNow} />}
              </div>
              {isDraftEditor ? (
                // Ciornele nu au „Anulează”: totul e deja salvat. „Gata” salvează
                // ce a mai rămas și închide; dacă nu merge, editorul rămâne (D15).
                <div className="flex shrink-0 gap-2">
                  <Button
                    data-tooltip="Salvează ce a mai rămas și închide editorul"
                    variant="primary"
                    className="flex-1 sm:flex-none"
                    onClick={() => { void finishDraft() }}
                    disabled={finishing}
                    aria-busy={finishing || undefined}
                  >
                    {finishing ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="h-4 w-4" aria-hidden="true" />}
                    Gata
                  </Button>
                </div>
              ) : (
              <div className="flex shrink-0 gap-2">
                {/* Cât se salvează, „Anulează” nu închide nimic, iar butonul de
                    salvare își păstrează lățimea: doar iconița devine spinner.
                    Înainte, „Se salvează…” îl îngusta, iar al doilea clic cădea
                    pe „Anulează” (S-29). */}
                <Button
                  data-tooltip={saving ? 'Așteaptă să se termine salvarea' : 'Închide editorul fără să salvezi'}
                  variant="quiet"
                  className="flex-1 aria-disabled:cursor-not-allowed aria-disabled:opacity-55 sm:flex-none"
                  aria-disabled={saving || undefined}
                  onClick={() => { void requestCancel() }}
                >
                  Anulează
                </Button>
                <Button data-tooltip={editingTemplate ? 'Salvează modificările șablonului' : 'Creează șablonul'}
                  variant="primary"
                  className="flex-1 sm:flex-none"
                  onClick={() => { void handleSave() }}
                  disabled={saving || !templateName.trim()}
                  aria-busy={saving || undefined}
                >
                  {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="h-4 w-4" aria-hidden="true" />}
                  {editingTemplate ? 'Salvează modificările' : 'Creează template'}
                </Button>
              </div>
              )}
            </div>
          </div>
        </>
      )}

      <ConfirmDeleteModal
        isOpen={!!deleteTarget}
        onClose={closeDeleteModal}
        onConfirm={confirmDeleteTarget}
        title={deleteModalText.title}
        description={deleteModalText.description}
        confirmText={deleteModalText.confirmText}
        confirmWord="sterge"
        loading={deleteLoading}
        error={deleteError}
      >
        {deleteTarget && (
          <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-4 text-sm text-ink space-y-2">
            <p className="font-semibold text-ink">{deleteTarget.templateName}</p>
            <p>
              Conține {deleteTarget.phaseCount} faze, {deleteTarget.activityCount} activități și {deleteTarget.documentCount} cereri de document.
            </p>
            <p className="text-[var(--sg-danger)]">
              Dacă template-ul este folosit de proiecte existente, ștergerea va fi blocată.
            </p>
          </div>
        )}
      </ConfirmDeleteModal>

      <ConfirmDeleteModal
        isOpen={!!publishTarget}
        onClose={closePublishModal}
        onConfirm={confirmPublishTemplate}
        title="Aprobă template-ul"
        description="Template-ul va fi disponibil pentru proiecte noi."
        confirmText="Aprobă"
        confirmWord="aproba"
        confirmReadyText="Poți confirma aprobarea"
        loadingText="Se aprobă..."
        loading={publishLoading}
        error={publishError}
      >
        {publishTarget && (
          <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-4 text-sm text-ink space-y-2">
            <p className="font-semibold text-ink">{publishTarget.name}</p>
            <p>După aprobare, dintre consultanți doar seniorii îl mai pot edita.</p>
            <p className="text-[var(--sg-danger)]">Template-ul nu poate reveni la ciornă.</p>
          </div>
        )}
      </ConfirmDeleteModal>

      {propagationPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <Scrim onClick={closeTemplatePropagation} />
          <FloatingSurface
            role="dialog"
            ariaModal
            ariaLabel="Propagă modificările template-ului"
            className="relative flex w-full max-w-3xl max-h-[90vh] flex-col overflow-hidden rounded-[var(--radius-plate-lg)]"
          >
            <div className="flex items-start gap-4 border-b border-rule bg-paper-sunk px-6 py-5">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--radius-plate)] bg-[var(--sg-accent-soft)]">
                <Layers className="h-5 w-5 text-[var(--sg-accent)]" aria-hidden="true" />
              </div>
              <div className="min-w-0 flex-1 pr-10">
                <h2 id="template-propagation-title" className="text-lg font-bold text-ink">
                  Propagă modificările template-ului
                </h2>
                <p className="mt-1 truncate text-sm text-ink-soft">
                  {propagationPreview.template?.name || 'Template editat'}
                </p>
              </div>
              <IconButton
                label="Închide"
                onClick={closeTemplatePropagation}
                disabled={propagationApplying}
                className="absolute right-4 top-4"
              >
                <X className="h-5 w-5" />
              </IconButton>
            </div>

            <div className="flex-1 space-y-5 overflow-y-auto p-6">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
                <div className="rounded-[var(--radius-plate)] border border-[var(--sg-accent)] bg-[var(--sg-accent-soft)] p-3">
                  <p className="text-xs font-medium text-[var(--sg-accent)]">Proiecte selectate</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-[var(--sg-accent)]">{selectedPropagationProjects.length}</p>
                </div>
                <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-3">
                  <p className="text-xs font-medium text-ink-soft">Faze</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-ink">{selectedPropagationTotals.phases}</p>
                </div>
                <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-3">
                  <p className="text-xs font-medium text-ink-soft">Activități</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-ink">{selectedPropagationTotals.activities}</p>
                </div>
                <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-3">
                  <p className="text-xs font-medium text-ink-soft">Cereri document</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums text-ink">{selectedPropagationTotals.document_requests}</p>
                </div>
              </div>

              {propagationError && <FeedbackMessage variant="error">{propagationError}</FeedbackMessage>}

              <section className="space-y-3">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <h3 className="text-sm font-semibold text-ink">Proiecte eligibile</h3>
                    <p className="text-xs text-ink-soft">{affectedPropagationProjects.length} proiect(e) cu modificări</p>
                  </div>
                  {affectedPropagationProjects.length > 0 && (
                    <label className="inline-flex items-center gap-2 text-sm font-medium text-ink">
                      <input
                        type="checkbox"
                        checked={allPropagationProjectsSelected}
                        onChange={(e) => setPropagationSelectedProjectIds(
                          e.target.checked ? affectedPropagationProjects.map(project => project.project_id) : []
                        )}
                        disabled={propagationApplying}
                        className="h-4 w-4 border-rule-strong text-[var(--sg-accent)]"
                      />
                      Selectează toate
                    </label>
                  )}
                </div>

                <div className="space-y-2">
                  {affectedPropagationProjects.length === 0 && (
                    <div className="rounded-[var(--radius-plate)] border border-rule bg-paper-sunk p-4">
                      <p className="text-sm font-medium text-ink">
                        Nu există proiecte eligibile pentru propagare automată.
                      </p>
                      <p className="mt-1 text-xs text-ink-soft">
                        Verifică proiectele blocate de mai jos pentru motivul exact.
                      </p>
                    </div>
                  )}

                  {affectedPropagationProjects.map((project) => {
                    const checked = propagationSelectedProjectIds.includes(project.project_id)
                    return (
                      <label
                        key={project.project_id}
                        className={`flex cursor-pointer items-start gap-3 rounded-[var(--radius-plate)] border p-4 transition-colors duration-[120ms] ${
                          checked
                            ? 'border-[var(--sg-accent)] bg-[var(--sg-accent-soft)]'
                            : 'border-rule bg-plate hover:bg-paper-sunk'
                        } ${propagationApplying ? 'cursor-not-allowed opacity-70' : ''}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => togglePropagationProject(project.project_id)}
                          disabled={propagationApplying}
                          className="mt-1 h-4 w-4 border-rule-strong text-[var(--sg-accent)]"
                        />
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm font-semibold text-ink">{project.project_title}</p>
                          <div className="mt-2 flex flex-wrap gap-2">
                            <span className="rounded-[var(--radius-plate)] border border-rule bg-plate px-2 py-1 text-xs text-ink-soft">
                              {project.totals.phases} faze
                            </span>
                            <span className="rounded-[var(--radius-plate)] border border-rule bg-plate px-2 py-1 text-xs text-ink-soft">
                              {project.totals.activities} activități
                            </span>
                            <span className="rounded-[var(--radius-plate)] border border-rule bg-plate px-2 py-1 text-xs text-ink-soft">
                              {project.totals.document_requests} cereri
                            </span>
                          </div>
                        </div>
                      </label>
                    )
                  })}
                </div>
              </section>

              {(propagationPreview.ineligible ?? []).length > 0 && (
                <section className="space-y-3">
                  <div>
                    <h3 className="text-sm font-semibold text-ink">Proiecte blocate</h3>
                    <p className="text-xs text-ink-soft">Nu vor fi modificate automat.</p>
                  </div>
                  <div className="space-y-2">
                    {(propagationPreview.ineligible ?? []).map((project) => (
                      <div key={project.project_id} className="rounded-[var(--radius-plate)] border border-[var(--sg-warn)] bg-[var(--sg-warn-soft)] p-4">
                        <p className="break-words text-sm font-semibold text-[var(--sg-warn)]">{project.project_title}</p>
                        <ul className="mt-2 space-y-1 text-xs text-[var(--sg-warn)]">
                          {(project.blocked_reasons && project.blocked_reasons.length > 0
                            ? project.blocked_reasons
                            : ['Mapping incomplet pentru propagare.']
                          ).map((reason) => (
                            <li key={reason}>{reason}</li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </div>

            <div className="flex flex-col-reverse gap-3 border-t border-rule bg-paper-sunk px-6 py-4 sm:flex-row">
              <Button data-tooltip="Nu propaga acum; proiectele existente rămân cum sunt" variant="secondary" className="sm:flex-1" onClick={closeTemplatePropagation} disabled={propagationApplying}>
                Mai târziu
              </Button>
              <Button data-tooltip="Aplică modificările șablonului și în proiectele care îl folosesc"
                variant="primary"
                className="sm:flex-1"
                onClick={applyTemplatePropagation}
                disabled={propagationApplying || propagationSelectedProjectIds.length === 0}
              >
                {propagationApplying ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : <Check className="h-4 w-4" aria-hidden="true" />}
                {propagationApplying ? 'Se propagă…' : `Propagă în ${propagationSelectedProjectIds.length} proiect(e)`}
              </Button>
            </div>
          </FloatingSurface>
        </div>
      )}

      {conflict && (
        <ConflictDialog
          busy={saving}
          onLoadCurrent={loadCurrentVersion}
          onKeepMine={() => { void keepMyVersion() }}
        />
      )}

      {docDialog && (
        <DocDialog
          key={docDialog.doc?.id ?? 'nou'}
          editing={docDialog.doc}
          anchor={deadlineAnchor}
          onSave={saveDocDialog}
          onClose={() => setDocDialog(null)}
        />
      )}

      {nameDialog && (
        <NameDialog
          title={{
            'new-phase': 'Fază nouă',
            'new-activity': 'Activitate nouă',
            'rename-phase': 'Redenumește faza',
            'rename-activity': 'Redenumește activitatea',
          }[nameDialog.kind]}
          label={nameDialog.kind.endsWith('phase') ? 'Numele fazei' : 'Numele activității'}
          initialValue={'name' in nameDialog ? nameDialog.name : ''}
          confirmText={nameDialog.kind.startsWith('new') ? 'Adaugă' : 'Salvează'}
          onConfirm={saveNameDialog}
          onClose={() => setNameDialog(null)}
        />
      )}
    </div>
  )
}

export default function AdminTemplatesPage() {
  return (
    <Suspense
      fallback={
        <div className="flex h-[60vh] items-center justify-center" role="status" aria-live="polite">
          <Spinner size="md" />
        </div>
      }
    >
      <AdminTemplatesContent />
    </Suspense>
  )
}
