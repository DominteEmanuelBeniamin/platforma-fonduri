'use client'

import { useRef, type ComponentPropsWithoutRef, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { IconButton } from '@/components/ui/IconButton'

/**
 * Foaie care urcă de jos, pentru telefon: acțiuni scurte despre un singur
 * lucru (un document, un rând). Peste Radix Dialog, deci focusul, Escape,
 * clicul pe fundal și blocarea derulării vin gata făcute.
 *
 *   <Sheet open={open} onOpenChange={setOpen}>
 *     <SheetTrigger asChild><IconButton label="…">…</IconButton></SheetTrigger>
 *     <SheetContent>
 *       <SheetHeader title="…" description="…" />
 *       <SheetBody>…</SheetBody>
 *     </SheetContent>
 *   </Sheet>
 */
export const Sheet = Dialog.Root
export const SheetTrigger = Dialog.Trigger
export const SheetClose = Dialog.Close

/** Cât trebuie trasă foaia în jos ca să se închidă. */
const DRAG_CLOSE_PX = 80

export function SheetContent({
  children,
  className = '',
  ...rest
}: ComponentPropsWithoutRef<typeof Dialog.Content>) {
  const contentRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const drag = useRef<{ startY: number; dy: number } | null>(null)

  // Trasă în jos de mâner, foaia o urmează; lăsată după 80px se închide,
  // altfel revine. Ca pe telefon, unde așa se închid foile (#152).
  const follow = (dy: number) => {
    if (contentRef.current) contentRef.current.style.transform = dy > 0 ? `translateY(${dy}px)` : ''
  }
  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    drag.current = { startY: event.clientY, dy: 0 }
    event.currentTarget.setPointerCapture(event.pointerId)
  }
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return
    drag.current.dy = Math.max(0, event.clientY - drag.current.startY)
    follow(drag.current.dy)
  }
  const onPointerEnd = () => {
    const dy = drag.current?.dy ?? 0
    drag.current = null
    if (dy > DRAG_CLOSE_PX) closeRef.current?.click()
    else follow(0)
  }

  return (
    <Dialog.Portal>
      <Dialog.Overlay className="sheet-fade-in fixed inset-0 z-[1000000]" style={{ backgroundColor: 'rgb(22 24 28 / 0.45)' }} />
      <Dialog.Content
        {...rest}
        ref={contentRef}
        className={`sheet-slide-up fixed inset-x-0 bottom-0 z-[1000001] flex max-h-[85dvh] flex-col rounded-t-[var(--radius-plate-lg)] border border-b-0 border-rule bg-plate pb-[max(1rem,env(safe-area-inset-bottom))] focus:outline-none ${className}`}
        style={{ boxShadow: 'var(--sg-lift)' }}
      >
        {/* Mânerul arată că e o foaie peste pagină; se închide din X, atingând
            fundalul sau trăgând-o în jos de el. */}
        <div
          aria-hidden="true"
          data-sheet-handle
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerEnd}
          onPointerCancel={onPointerEnd}
          className="flex shrink-0 cursor-grab touch-none justify-center pb-1 pt-2 active:cursor-grabbing"
        >
          <div className="h-1 w-10 rounded-full bg-rule-strong" />
        </div>
        <Dialog.Close ref={closeRef} tabIndex={-1} aria-hidden="true" className="sr-only" />
        {children}
      </Dialog.Content>
    </Dialog.Portal>
  )
}

export function SheetHeader({
  title,
  description,
}: {
  title: ReactNode
  description?: ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-3 border-b border-rule px-5 pb-3 pt-2">
      <div className="min-w-0 pt-2">
        <Dialog.Title className="text-lg font-bold text-ink">{title}</Dialog.Title>
        {description
          ? <Dialog.Description asChild><div className="mt-1 text-sm text-ink-soft">{description}</div></Dialog.Description>
          : <Dialog.Description className="sr-only">{title}</Dialog.Description>}
      </div>
      <Dialog.Close asChild>
        <IconButton label="Închide" className="shrink-0"><X className="h-4 w-4" aria-hidden="true" /></IconButton>
      </Dialog.Close>
    </div>
  )
}

export function SheetBody({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`min-h-0 flex-1 overflow-y-auto px-5 py-5 ${className}`}>{children}</div>
}
