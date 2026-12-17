'use client'

import { AlertTriangle, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/Button'
import { FloatingSurface, Scrim } from '@/components/ui/Surface'

/**
 * Altcineva a salvat șablonul între timp (#150, D11). Două ieșiri, deci nu
 * merge cu `confirm()`, care are un singur buton de confirmare.
 *
 * Nu se închide cu un clic pe fundal sau cu Escape: până nu alege omul,
 * salvarea stă, iar modificările lui sunt în copia locală.
 */
export function ConflictDialog({
  busy,
  onLoadCurrent,
  onKeepMine,
}: {
  busy: boolean
  onLoadCurrent: () => void
  onKeepMine: () => void
}) {
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <Scrim onClick={() => {}} />
      <FloatingSurface
        role="dialog"
        ariaModal
        ariaLabel="Șablonul a fost modificat de altcineva"
        className="relative w-full max-w-md rounded-[var(--radius-plate-lg)] p-6"
      >
        <div className="flex gap-4">
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-[var(--radius-plate)] bg-[var(--sg-warn-soft)] text-[var(--sg-warn)]">
            <AlertTriangle className="h-6 w-6" aria-hidden="true" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-ink">Șablonul a fost modificat de altcineva</h2>
            <p className="mt-1 text-sm text-ink-soft">
              Între timp, altcineva a salvat acest șablon. Modificările tale sunt păstrate în copia locală.
            </p>
          </div>
        </div>
        <div className="mt-6 flex flex-col-reverse gap-3 sm:flex-row sm:justify-end">
          <Button
            variant="secondary"
            onClick={onKeepMine}
            disabled={busy}
            data-tooltip="Salvează versiunea ta peste ce a salvat celălalt utilizator"
          >
            Păstrează versiunea mea
          </Button>
          <Button
            variant="primary"
            autoFocus
            onClick={onLoadCurrent}
            disabled={busy}
            data-tooltip="Deschide șablonul așa cum e acum salvat; modificările tale rămân de restaurat"
          >
            {busy && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
            Încarcă versiunea actuală
          </Button>
        </div>
      </FloatingSurface>
    </div>
  )
}
