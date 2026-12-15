/**
 * Salvarea automată a ciornelor de șablon (#150, faza 3), ca mașină de stări
 * pură: ceasul, temporizatoarele și trimiterea vin din afară, deci regulile se
 * testează cu `node --test`, fără React și fără rețea. Hook-ul
 * (components/template-editor/useTemplateAutosave.ts) o leagă de pagină.
 *
 * Regulile (D2, D3, 7.3):
 * - o singură cerere odată; ce se schimbă cât e una pe drum pleacă după, într-o
 *   singură cerere, cu ultimul corp;
 * - doar numele sau descrierea schimbate: salvare la 2 s după ultima schimbare
 *   (sau imediat la ieșirea din câmp); altfel la ~300 ms;
 * - cât e o tragere în curs, nimic; corp identic cu ultimul salvat, nimic;
 * - rețea căzută sau 5xx: reîncercare după 2, 5, 15, apoi tot la 30 s;
 * - 4xx nu se reîncearcă singur: numele ocupat așteaptă alt nume, conflictul
 *   oprește tot până alege omul, 403/404 opresc definitiv, restul așteaptă
 *   următoarea schimbare.
 */

export type AutosaveStatus =
  | 'idle'
  | 'pending'
  | 'saving'
  | 'saved'
  | 'offline'
  | 'error'
  | 'invalid'
  | 'conflict'
  | 'blocked'

export type AutosaveState = {
  status: AutosaveStatus
  /** Momentul ultimei salvări reușite (ms). */
  lastSavedAt: number | null
  /** La `error`: când pleacă următoarea încercare (ms). */
  retryAt: number | null
  /** La `invalid` și `blocked`: motivul, pentru om. */
  reason: string | null
}

/** Ce a răspuns serverul, tradus de pagină. */
export type SendResult =
  | {
      kind: 'ok'
      version: number
      /**
       * `false` dacă serverul a întors altceva decât ce s-a trimis (un POST
       * repetat care găsește ciorna deja creată): se mai salvează o dată.
       */
      matchesBody?: boolean
    }
  | { kind: 'network' }
  | { kind: 'http'; status: number; code?: string; message?: string; data?: unknown }

export type AutosaveInput<P> = {
  /** Corpul de trimis, ca text (cheile `undefined` lipsesc, ca la trimitere). */
  body: string
  /** Doar fazele, ca text: același ⇒ s-au schimbat doar numele sau descrierea. */
  structureKey: string
  /** Numele, pentru pauza după un nume ocupat. */
  nameKey: string
  /** De ce nu se poate salva acum; `null` = se poate. */
  invalidReason: string | null
  /** O tragere în curs sau un fișier care se urcă: se așteaptă, fără eroare. */
  waiting: boolean
  /** Starea editorului din care s-a făcut corpul; se întoarce la succes. */
  payload: P
}

export type AutosaveDeps<P> = {
  now: () => number
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  isOnline: () => boolean
  send: (body: string, options: { baseVersion: number | null; keepalive: boolean }) => Promise<SendResult>
  onState: (state: AutosaveState) => void
  /** Salvare reușită: `payload` e starea din care s-a făcut corpul trimis. */
  onSaved?: (payload: P, version: number) => void
  onNameTaken?: (message: string) => void
  onConflict?: (result: Extract<SendResult, { kind: 'http' }>) => void
}

export const STRUCTURE_DELAY = 300
export const TEXT_DELAY = 2000
export const RETRY_DELAYS = [2000, 5000, 15000, 30000]
/** Sub limita de 64 KiB pentru toate cererile `keepalive` în zbor. */
export const KEEPALIVE_LIMIT = 60_000

type Pause =
  | { kind: 'none' }
  | { kind: 'name'; nameKey: string }
  | { kind: 'body'; body: string }
  | { kind: 'conflict' }
  | { kind: 'blocked' }

export class TemplateAutosave<P = unknown> {
  private state: AutosaveState = { status: 'idle', lastSavedAt: null, retryAt: null, reason: null }
  private latest: AutosaveInput<P> | null = null
  private savedBody: string | null
  private savedStructure: string | null
  private baseVersion: number | null
  private timer: unknown = null
  private inFlight: Promise<void> | null = null
  private failures = 0
  private pause: Pause = { kind: 'none' }
  private stopped = false

  /**
   * @param initial corpul de pe server la deschidere (`null` la o ciornă nouă)
   *   și versiunea lui (`null` cât ciorna nu există pe server)
   */
  private deps: AutosaveDeps<P>

  constructor(
    deps: AutosaveDeps<P>,
    initial: { body: string | null; structureKey: string | null; version: number | null },
  ) {
    this.deps = deps
    this.savedBody = initial.body
    this.savedStructure = initial.structureKey
    this.baseVersion = initial.version
  }

  getState(): AutosaveState {
    return this.state
  }

  /** Nimic nesalvat și nimic pe drum. */
  isSettled(): boolean {
    return !this.inFlight && (this.latest === null || this.latest.body === this.savedBody)
  }

  /** Starea editorului s-a schimbat (după debounce-ul paginii). */
  update(input: AutosaveInput<P>) {
    if (this.stopped) return
    this.latest = input
    if (this.pause.kind === 'conflict' || this.pause.kind === 'blocked') return
    if (this.pause.kind === 'name' && input.nameKey !== this.pause.nameKey) this.pause = { kind: 'none' }
    if (this.pause.kind === 'body' && input.body !== this.pause.body) this.pause = { kind: 'none' }
    this.evaluate(false)
  }

  /** Ieșirea din câmpul de nume sau descriere: fără cele 2 s de așteptare. */
  blur() {
    if (this.stopped || this.timer === null || !this.canSendNow()) return
    this.clear()
    this.start(false)
  }

  /**
   * Trimite acum ce e nesalvat și așteaptă rezultatul. `true` dacă la final
   * totul e salvat; `false` dacă nu se poate (invalid, conflict, eroare).
   */
  async flush({ keepalive = false } = {}): Promise<boolean> {
    if (this.stopped) return this.isSettled()
    for (let round = 0; round < 3; round++) {
      if (this.inFlight) await this.inFlight
      if (this.isSettled()) return true
      if (!this.canSendNow()) return false
      this.clear()
      // O cerere eșuată de rețea se mai încearcă o dată, imediat, la cerere.
      await this.start(keepalive)
      if (this.state.status === 'error' || this.state.status === 'offline') return false
    }
    return this.isSettled()
  }

  /** „Reîncearcă acum” și revenirea rețelei. */
  retryNow() {
    if (this.stopped || this.pause.kind !== 'none') return
    this.failures = 0
    this.clear()
    if (!this.inFlight) this.evaluate(true)
  }

  /** Conflictul s-a rezolvat: editorul pornește de la `version`, cu `body` drept salvat. */
  resume(saved: { body: string | null; structureKey: string | null; version: number | null }) {
    this.pause = { kind: 'none' }
    this.failures = 0
    this.savedBody = saved.body
    this.savedStructure = saved.structureKey
    this.baseVersion = saved.version
    this.setState({ status: 'idle', retryAt: null, reason: null })
    // Nu trimite singură: următorul `update` aduce arborele de trimis (cu
    // id-urile refăcute), nu cel vechi, care ar da din nou conflict.
  }

  stop() {
    this.stopped = true
    this.clear()
  }

  private canSendNow() {
    const input = this.latest
    return !!input && this.pause.kind === 'none' && !input.invalidReason && !input.waiting && input.body !== this.savedBody
  }

  private evaluate(immediate: boolean) {
    const input = this.latest
    if (!input || this.inFlight) {
      if (input && this.inFlight && input.body !== this.savedBody) this.setState({ status: 'saving' })
      return
    }
    if (this.pause.kind !== 'none') return
    if (input.body === this.savedBody) {
      this.clear()
      this.setState({ status: this.state.lastSavedAt ? 'saved' : 'idle', retryAt: null, reason: null })
      return
    }
    if (input.invalidReason) {
      this.clear()
      this.setState({ status: 'invalid', reason: input.invalidReason, retryAt: null })
      return
    }
    if (input.waiting) {
      this.clear()
      this.setState({ status: 'pending', retryAt: null, reason: null })
      return
    }
    // După o eroare de rețea, reîncercarea e deja programată (backoff):
    // schimbările de acum pleacă odată cu ea, nu câte o cerere fiecare.
    if (this.failures > 0 && !immediate && this.timer !== null) return
    this.clear()
    if (immediate) {
      void this.start(false)
      return
    }
    const textOnly = input.structureKey === this.savedStructure
    const delay = textOnly ? TEXT_DELAY : STRUCTURE_DELAY
    if (this.state.status !== 'error' && this.state.status !== 'offline') {
      this.setState({ status: 'pending', retryAt: null, reason: null })
    }
    this.timer = this.deps.setTimer(() => {
      this.timer = null
      void this.start(false)
    }, delay)
  }

  private start(keepalive: boolean): Promise<void> {
    const input = this.latest
    if (!input || this.inFlight || !this.canSendNow()) return this.inFlight ?? Promise.resolve()
    const body = input.body
    const sent = input
    this.setState({ status: 'saving', retryAt: null, reason: null })
    const run = (async () => {
      let result: SendResult
      try {
        result = await this.deps.send(body, {
          baseVersion: this.baseVersion,
          keepalive: keepalive && body.length < KEEPALIVE_LIMIT,
        })
      } catch {
        result = { kind: 'network' }
      }
      this.handle(result, sent)
    })()
    this.inFlight = run.finally(() => {
      this.inFlight = null
      if (!this.stopped && this.pause.kind === 'none' && this.state.status !== 'error' && this.state.status !== 'offline') {
        // Ce s-a schimbat cât era cererea pe drum pleacă acum, într-o singură cerere.
        this.evaluate(this.latest !== null && this.latest.body !== this.savedBody)
      }
    })
    return this.inFlight
  }

  private handle(result: SendResult, sent: AutosaveInput<P>) {
    if (this.stopped) return
    if (result.kind === 'ok') {
      this.failures = 0
      this.baseVersion = result.version
      if (result.matchesBody === false) {
        this.savedBody = null
        this.savedStructure = null
      } else {
        this.savedBody = sent.body
        this.savedStructure = sent.structureKey
      }
      this.setState({ status: 'saved', lastSavedAt: this.deps.now(), retryAt: null, reason: null })
      this.deps.onSaved?.(sent.payload, result.version)
      return
    }
    if (result.kind === 'network' || result.status >= 500) {
      const delay = RETRY_DELAYS[Math.min(this.failures, RETRY_DELAYS.length - 1)]
      this.failures++
      const offline = result.kind === 'network' && !this.deps.isOnline()
      this.clear()
      // Termenul trimite fără să golească numărul de eșecuri, ca pauza să crească.
      this.timer = this.deps.setTimer(() => {
        this.timer = null
        if (!this.stopped && this.pause.kind === 'none' && !this.inFlight) this.evaluate(true)
      }, delay)
      this.setState({ status: offline ? 'offline' : 'error', retryAt: this.deps.now() + delay, reason: null })
      return
    }
    this.failures = 0
    const message = result.message || null
    if (result.status === 409 && (result.code === 'template_version_conflict' || result.code === 'template_item_gone')) {
      this.pause = { kind: 'conflict' }
      this.setState({ status: 'conflict', retryAt: null, reason: null })
      this.deps.onConflict?.(result)
      return
    }
    if (result.status === 409 && result.code === 'template_name_taken') {
      this.pause = { kind: 'name', nameKey: sent.nameKey }
      this.setState({ status: 'invalid', reason: message || 'Există deja un șablon cu acest nume.', retryAt: null })
      this.deps.onNameTaken?.(message || 'Există deja un șablon cu acest nume. Alege alt nume.')
      return
    }
    if (result.status === 401 || result.status === 403 || result.status === 404) {
      this.pause = { kind: 'blocked' }
      const reason = result.status === 404
        ? 'șablonul a fost șters'
        : result.status === 401
          ? 'sesiunea a expirat; modificările tale sunt păstrate pe acest dispozitiv'
          : message || 'nu mai ai drept de editare'
      this.setState({ status: 'blocked', reason, retryAt: null })
      return
    }
    // 400, 428, un consultant dezactivat (409): așteaptă următoarea schimbare.
    this.pause = { kind: 'body', body: sent.body }
    this.setState({ status: 'invalid', reason: message || `Serverul a refuzat salvarea (${result.status}).`, retryAt: null })
  }

  private clear() {
    if (this.timer !== null) {
      this.deps.clearTimer(this.timer)
      this.timer = null
    }
  }

  private setState(patch: Partial<AutosaveState>) {
    const next = { ...this.state, ...patch }
    if (next.status === this.state.status && next.lastSavedAt === this.state.lastSavedAt
      && next.retryAt === this.state.retryAt && next.reason === this.state.reason) return
    this.state = next
    this.deps.onState(next)
  }

}
