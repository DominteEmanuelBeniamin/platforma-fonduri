'use client'

import * as Dialog from '@radix-ui/react-dialog'
import { X, Paperclip, AlertCircle } from 'lucide-react'
import { FeedbackMessage } from '@/components/FeedbackMessage'
import { REQUIREMENT_TYPES, REQUIREMENT_LABELS, type RequirementType } from '@/lib/requirement-type'
import type { TemplateAttachment } from './types'
import { normalizeFileName } from './utils'
import { formatFileSize } from '@/lib/client-upload'
import { DateField } from '@/components/ui/DatePicker'
import { useEffect, useRef, useState } from 'react'
import { AutoGrowTextarea } from '@/components/template-editor/AutoGrowTextarea'

/** „Elimină” din lista de fișiere: pe telefon, o țintă cât degetul. */
const removeButtonClass =
  'inline-flex shrink-0 items-center justify-center text-[var(--sg-danger)] hover:brightness-90 pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:px-2'

/**
 * Formularul de cerere de documente, creare și editare. A stat 163 de linii în
 * `DocumentRequests`; separat, se citește ca ce este — un formular — iar
 * componenta-mamă rămâne despre lista de cereri.
 *
 * Bifa „Document de trimis” îl transformă, ca în șablon (`DocDialog`): un
 * document pe care clientul îl descarcă și la care nu răspunde, deci fără
 * termen și fără tip de cerință, dar cu cel puțin un fișier (#148).
 */
export default function RequestFormDialog({
  open,
  editing,
  submitting,
  name,
  description,
  outgoing, onOutgoingChange,
  outgoingFixed = false,
  goesToSentGroup = false,
  sentFileNames,
  category, onCategoryChange,
  deadline, onDeadlineChange,
  templateFiles, onTemplateFilesChange, onPickTemplateFiles,
  templateAttachments, onTemplateAttachmentsChange,
  templateFileError,
  attachmentsTouched, onTemplateAttachmentsTouched,
  onClose,
  onSubmit,
}: {
  open: boolean
  /** Cererea în editare, sau `null` la creare. */
  editing: { attachment_missing_at?: string | null } | null
  submitting: boolean
  /** Valorile de pornire; textul scris rămâne în dialog până la trimitere. */
  name: string
  description: string
  /** Document de trimis clientului. Se alege la creare; la editare e al rândului. */
  outgoing: boolean; onOutgoingChange: (v: boolean) => void
  /** Din grupul „Documente trimise clientului”: e mereu document de trimis, deci fără bifă. */
  outgoingFixed?: boolean
  /** Din „Cereri generale”: documentul ajunge în alt grup, deci formularul o spune. */
  goesToSentGroup?: boolean
  /** Numele (normalizate) ale fișierelor deja trimise în alte documente, pentru avertismentul de nume dublu. */
  sentFileNames?: ReadonlySet<string>
  category: RequirementType; onCategoryChange: (v: RequirementType) => void
  deadline: string; onDeadlineChange: (v: string) => void
  templateFiles: File[]
  onTemplateFilesChange: (updater: (current: File[]) => File[]) => void
  onPickTemplateFiles: (e: React.ChangeEvent<HTMLInputElement>) => void
  templateAttachments: TemplateAttachment[]
  onTemplateAttachmentsChange: (updater: (current: TemplateAttachment[]) => TemplateAttachment[]) => void
  templateFileError: string | null
  /** S-a scos ceva din fișierele existente; altfel, la editare, lista nici nu se trimite. */
  attachmentsTouched: boolean; onTemplateAttachmentsTouched: (v: boolean) => void
  onClose: () => void
  /** Numele și descrierea vin aici, la trimitere: în timpul scrisului stau în dialog. */
  onSubmit: (e: React.FormEvent, text: { name: string; description: string }) => void
}) {
  // Textul se ține în dialog, nu în lista de cereri: fiecare literă re-randa
  // toate cererile activității (S-26). Pornește de la valorile primite la
  // fiecare deschidere.
  const [draftName, setDraftName] = useState(name)
  const [draftDescription, setDraftDescription] = useState(description)
  const [wasOpen, setWasOpen] = useState(open)
  // Se deschide pe mijloc, ca restul dialogurilor. Bifa scoate câmpuri, iar un
  // dialog centrat s-ar strânge spre mijloc și ar muta bifa de sub deget: la
  // prima bifare rămâne deci prins unde e și se scurtează doar în jos.
  const [pinnedTop, setPinnedTop] = useState<number | null>(null)
  if (open !== wasOpen) {
    setWasOpen(open)
    setPinnedTop(null)
    if (open) { setDraftName(name); setDraftDescription(description) }
  }
  // Rotit sau redimensionat, ecranul nu mai are mijlocul de la deschidere.
  useEffect(() => {
    if (pinnedTop === null) return
    const unpin = () => setPinnedTop(null)
    window.addEventListener('resize', unpin)
    return () => window.removeEventListener('resize', unpin)
  }, [pinnedTop])
  const contentRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const fileButtonRef = useRef<HTMLButtonElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)

  const hasFiles = templateFiles.length > 0 || templateAttachments.length > 0
  // Un fișier dispărut din storage rămâne în listă, dar clientul n-are ce descărca.
  const missingFiles = outgoing && templateAttachments.some(attachment => attachment.missing_at)
  // Redenumirea nu atinge fișierele, deci merge și la un document rămas fără ele.
  const filesChange = !editing || attachmentsTouched
  const needsFile = outgoing && filesChange && templateFiles.length === 0 && templateAttachments.every(attachment => attachment.missing_at)
  const canSubmit = !submitting && !!draftName.trim() && !needsFile

  const copy = outgoing
    ? editing
      ? {
          title: 'Modifică documentul',
          subtitle: 'Dacă e publicat, clientul vede modificările imediat.',
          submit: 'Salvează modificările', submitting: 'Se salvează...', tooltip: 'Salvează modificările documentului',
        }
      : {
          title: 'Document de trimis clientului',
          subtitle: 'Clientul îl vede după ce îl publici.',
          submit: 'Adaugă documentul', submitting: 'Se adaugă…', tooltip: 'Adaugă documentul în pregătire; clientul îl vede după ce îl publici',
        }
    : editing
      ? {
          title: 'Modifică cererea de document',
          subtitle: 'Actualizează detaliile cererii pentru client.',
          submit: 'Salvează modificările', submitting: 'Se salvează...', tooltip: 'Salvează modificările cererii',
        }
      : {
          title: 'Cerere de document nouă',
          subtitle: 'Completează detaliile cererii pentru client.',
          submit: 'Trimite cerere', submitting: 'Se trimite...', tooltip: 'Creează cererea de document',
        }

  const fileButtonText = outgoing
    ? hasFiles ? 'Adaugă alte fișiere' : 'Alege fișierele pentru client'
    : templateFiles.length > 0
      ? templateFiles.map(file => file.name).join(', ')
      : editing ? 'Adaugă modele (opțional)' : 'Atașează modele (opțional)'

  // Un fișier nou cu numele unuia deja trimis sau deja în listă: se poate, dar
  // probabil e același document de două ori (#148).
  const nameWarning = (file: File, index: number) => {
    if (!outgoing) return null
    const key = normalizeFileName(file.name)
    if (!key) return null
    if (sentFileNames?.has(key)) return 'Există deja un document trimis cu acest nume'
    const inForm = templateAttachments.some(attachment => normalizeFileName(attachment.original_name) === key)
      || templateFiles.some((other, otherIndex) => otherIndex < index && normalizeFileName(other.name) === key)
    return inForm ? 'Ai ales deja un fișier cu acest nume' : null
  }

  // Butonul scos odată cu rândul lui ar lăsa focusul în gol.
  const focusFileButton = () => fileButtonRef.current?.focus()

  return (
    <Dialog.Root open={open} onOpenChange={open => { if (!open) onClose() }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[999999]" style={{ backgroundColor: 'rgb(22 24 28 / 0.45)' }} />
        <Dialog.Content
          ref={contentRef}
          onOpenAutoFocus={() => {
            openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
          }}
          onCloseAutoFocus={event => {
            event.preventDefault()
            if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true })
          }}
          className={`fixed left-1/2 z-[999999] max-h-[90dvh] w-[calc(100%-2rem)] max-w-2xl -translate-x-1/2 overflow-y-auto rounded-[var(--radius-plate-lg)] border border-rule bg-plate focus:outline-none max-[384px]:pointer-coarse:w-[calc(100%-4px)] ${pinnedTop === null ? 'top-1/2 -translate-y-1/2' : ''}`}
          style={pinnedTop === null
            ? { boxShadow: 'var(--sg-lift)' }
            : { boxShadow: 'var(--sg-lift)', top: pinnedTop, maxHeight: `calc(95dvh - ${pinnedTop}px)` }}
        >
          {/* Pe un telefon îngust, calendarul (7 × 44 px) are nevoie de toată
              lățimea; doar el iese din marginea formularului, nu și textul. */}
          <div className="p-5 sm:p-6 max-[384px]:pointer-coarse:px-3">
            <div className="flex items-start justify-between gap-3 mb-4">
              <div>
                <Dialog.Title className="text-sm font-semibold text-ink">{copy.title}</Dialog.Title>
                <Dialog.Description className="text-xs text-ink-soft">{copy.subtitle}</Dialog.Description>
              </div>
              <Dialog.Close asChild>
                <button
                  type="button"
                  className="inline-flex items-center justify-center p-2 rounded-lg text-ink-faint hover:text-ink hover:bg-paper-sunk transition-colors flex-shrink-0 pointer-coarse:h-11 pointer-coarse:w-11"
                  aria-label="Închide"
                >
                  <X className="w-4 h-4" />
                </button>
              </Dialog.Close>
            </div>
            <form
              onSubmit={e => {
                if (!canSubmit) { e.preventDefault(); return }
                onSubmit(e, { name: draftName, description: draftDescription })
              }}
              className="space-y-4"
            >
          {!editing && !outgoingFixed && (
            <label className="flex min-h-11 cursor-pointer items-start gap-2 rounded-[var(--radius-plate)] border border-[var(--sg-accent)] bg-[var(--sg-accent-soft)] px-3 py-2">
              <input
                type="checkbox"
                checked={outgoing}
                onChange={e => {
                  const box = contentRef.current?.getBoundingClientRect()
                  if (box) setPinnedTop(box.top)
                  onOutgoingChange(e.target.checked)
                }}
                className="mt-0.5 h-4 w-4 shrink-0 border-rule-strong text-[var(--sg-accent)]"
              />
              <span>
                <span className="block text-sm font-medium text-ink">Document de trimis (fără răspuns)</span>
                <span className="block text-xs text-ink-soft">Clientul îl poate descărca, fără upload înapoi.</span>
                {goesToSentGroup && <span className="block text-xs text-ink-soft">Apare la „Documente trimise clientului”.</span>}
              </span>
            </label>
          )}

          <div className={outgoing ? '' : 'grid grid-cols-1 sm:grid-cols-2 gap-4'}>
            <div>
              <label htmlFor="request-name" className="mb-1.5 block text-sm font-semibold text-ink">
                Titlu document<span className="ml-0.5 text-[var(--sg-danger)]" aria-hidden="true">*</span>
              </label>
              <input
                id="request-name"
                type="text"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                required
                className="w-full px-4 py-3 rounded-xl border border-rule text-sm focus:border-[var(--sg-accent)] focus:ring-4 focus:ring-[var(--sg-accent)] outline-none transition-all bg-white"
              />
            </div>
            {!outgoing && (
              <div className="max-[384px]:pointer-coarse:-mx-3">
                <label htmlFor="request-deadline" className="mb-1.5 block text-sm font-semibold text-ink max-[384px]:pointer-coarse:mx-3">Termen limită</label>
                <DateField
                  id="request-deadline"
                  value={deadline}
                  onChange={onDeadlineChange}
                  placeholder="Fără termen"
                  className="max-[384px]:pointer-coarse:mx-3 max-[384px]:pointer-coarse:w-[calc(100%-1.5rem)]"
                />
              </div>
            )}
          </div>

          <div>
            <label htmlFor="request-description" className="mb-1.5 block text-sm font-semibold text-ink">Instrucțiuni</label>
            <AutoGrowTextarea id="request-description" value={draftDescription} onChange={setDraftDescription} />
          </div>

          {!outgoing && (
            <fieldset>
              <legend className="mb-1.5 block text-sm font-semibold text-ink">Tip cerință</legend>
              <div className="flex flex-wrap gap-4 pointer-coarse:gap-y-0">
                {REQUIREMENT_TYPES.map((rt: RequirementType) => (
                  <label key={rt} className="flex items-center gap-2 cursor-pointer pointer-coarse:min-h-11">
                    <input
                      type="radio"
                      name="liveDocCategory"
                      value={rt}
                      checked={category === rt}
                      onChange={() => onCategoryChange(rt)}
                      className="w-4 h-4 border-rule-strong text-[var(--sg-accent)] focus:ring-[var(--sg-accent)]"
                    />
                    <span className="text-sm text-ink">{REQUIREMENT_LABELS[rt]}</span>
                  </label>
                ))}
              </div>
            </fieldset>
          )}

          <div role={outgoing ? 'group' : undefined} aria-labelledby={outgoing ? 'request-files-label' : undefined} aria-describedby={outgoing ? 'request-files-hint' : undefined}>
            {outgoing && (
              <>
                <span id="request-files-label" className="block text-sm font-semibold text-ink">
                  Documente atașate<span className="ml-0.5 text-[var(--sg-danger)]" aria-hidden="true">*</span>
                </span>
                <p id="request-files-hint" className="mb-1.5 text-xs text-ink-soft">
                  Poți pune mai multe fișiere în același document: clientul le primește împreună, sub titlul de mai sus.
                </p>
              </>
            )}
            <div className="flex flex-col sm:flex-row items-stretch gap-3">
              <div className="min-w-0 flex-1">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  onClick={(e) => { e.currentTarget.value = '' }}
                  onChange={onPickTemplateFiles}
                  className="sr-only"
                  tabIndex={-1}
                  aria-hidden="true"
                  accept=".pdf,.doc,.docx,.xls,.xlsx,.csv,.jpg,.jpeg,.png,.gif,.webp"
                />
                {/* Buton, nu etichetă: la un `<label>` cu input ascuns nu se
                    ajungea cu Tab, iar aici fișierul poate fi obligatoriu. */}
                <button
                  ref={fileButtonRef}
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  aria-describedby={needsFile ? 'request-files-needed' : undefined}
                  data-tooltip={outgoing ? 'Alege unul sau mai multe fișiere pe care clientul le descarcă' : 'Atașează fișiere-model pe care clientul le descarcă și le completează'}
                  className={`flex min-h-12 w-full items-center justify-center gap-2 rounded-xl border-2 border-dashed px-4 py-3 text-center text-sm transition-all ${
                    templateFiles.length > 0 ? 'border-[var(--sg-accent)] bg-[var(--sg-accent-soft)]' : 'border-rule hover:border-rule-strong hover:bg-paper-sunk'
                  }`}
                >
                  <Paperclip aria-hidden="true" className={`w-4 h-4 shrink-0 ${templateFiles.length > 0 ? 'text-[var(--sg-accent)]' : 'text-ink-faint'}`} />
                  <span className={`min-w-0 [overflow-wrap:anywhere] ${templateFiles.length > 0 ? 'text-[var(--sg-accent)] font-medium' : 'text-ink-soft'}`}>
                    {fileButtonText}
                  </span>
                </button>
                {needsFile && (
                  <p id="request-files-needed" className="mt-1 text-xs text-[var(--sg-danger)]">Documentul de trimis are nevoie de fișier atașat.</p>
                )}
              </div>

              <button data-tooltip={copy.tooltip}
                type="submit"
                disabled={!canSubmit}
                className="min-h-12 self-stretch px-6 py-3 bg-[var(--sg-accent)] text-white rounded-xl text-sm font-semibold hover:bg-[var(--sg-accent-ink)] disabled:opacity-50 disabled:cursor-not-allowed transition-all active:scale-[0.98] sm:self-start"
              >
                {submitting ? copy.submitting : copy.submit}
              </button>
            </div>
          </div>
          {hasFiles && (
            <div className="space-y-2 rounded-xl border border-rule bg-paper-sunk p-3 pointer-coarse:space-y-0 pointer-coarse:py-1">
              {templateAttachments.map(attachment => {
                const label = attachment.original_name || attachment.storage_path.split('/').pop() || 'model atașat'
                return (
                  <div key={attachment.id} className="flex items-center gap-2 text-xs text-ink-soft">
                    <Paperclip className="w-3.5 h-3.5 text-ink-faint flex-shrink-0" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate">{label}</span>
                    {outgoing && attachment.missing_at && <span className="shrink-0 font-semibold text-[var(--sg-warn)]">Indisponibil</span>}
                    <button data-tooltip="Scoate fișierul din listă"
                      type="button"
                      aria-label={`Elimină ${label}`}
                      onClick={() => {
                        onTemplateAttachmentsChange(current => current.filter(item => item.id !== attachment.id))
                        onTemplateAttachmentsTouched(true)
                        focusFileButton()
                      }}
                      className={removeButtonClass}
                    >
                      Elimină
                    </button>
                  </div>
                )
              })}
              {templateFiles.map((file, index) => {
                const warning = nameWarning(file, index)
                return (
                  <div key={`${file.name}-${file.size}-${index}`}>
                    <div className="flex items-center gap-2 text-xs text-[var(--sg-accent)]">
                      <Paperclip className="w-3.5 h-3.5 text-[var(--sg-accent)] flex-shrink-0" aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      <span className="shrink-0 text-[var(--sg-accent)]">{formatFileSize(file.size)}</span>
                      <button data-tooltip="Scoate fișierul din listă"
                        type="button"
                        aria-label={`Elimină ${file.name}`}
                        onClick={() => {
                          onTemplateFilesChange(current => current.filter((_, fileIndex) => fileIndex !== index))
                          focusFileButton()
                        }}
                        className={removeButtonClass}
                      >
                        Elimină
                      </button>
                    </div>
                    {warning && (
                      <p className="mt-0.5 flex items-center gap-1 pl-5 text-xs font-medium text-[var(--sg-warn)]">
                        <AlertCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
                        {warning}
                      </p>
                    )}
                  </div>
                )
              })}
            </div>
          )}
          {templateFileError && <FeedbackMessage variant="error" className="text-xs"><span className="whitespace-pre-line">{templateFileError}</span></FeedbackMessage>}
          {(outgoing ? missingFiles : editing?.attachment_missing_at) && (
            <div className="flex items-center gap-2 text-xs text-[var(--sg-warn)]">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
              <span>{outgoing
                ? 'Fișierul marcat „Indisponibil” nu mai există. Elimină-l și alege altul.'
                : 'Modelul existent este indisponibil. Alege un fișier nou pentru înlocuire.'}</span>
            </div>
          )}
            </form>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
