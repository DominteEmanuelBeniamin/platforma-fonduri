'use client'

import Link from "next/link"
import { usePathname, useRouter } from "next/navigation"
import { useEffect, useRef } from "react"
import { LogOut, UserRound } from "lucide-react"
import { PUBLIC_PATHS, useAuth } from "@/app/providers/AuthProvider"
import { usePrivateChatUnread } from "@/hooks/usePrivateChatUnread"
import { useProjectChatUnread } from "@/app/providers/ProjectChatUnreadProvider"
import NotificationsBell from "@/components/NotificationsBell"
import { IconButton } from "@/components/ui/IconButton"
import { Counter } from "@/components/ui/Counter"
import { useLeaveGuard } from "@/app/providers/LeaveGuardProvider"

/**
 * Panoul-director din holul clădirii. Nu pastile plutitoare pe sticlă mată —
 * o fâșie de material prins pe perete, cu o linie sub ea și plăcuțe pentru
 * fiecare etaj. Etajul pe care te afli poartă banda accentului dedesubt.
 */
export default function Navbar() {
  const { loading: authLoading, user, profile, signOut } = useAuth()
  const pathname = usePathname()
  const router = useRouter()
  const pillsRef = useRef<HTMLDivElement>(null)
  const isLoggedIn = !authLoading && !!user
  // Chatul privat, calendarul general și șabloanele sunt suprafețe de echipă:
  // clientul nu are acces la niciuna.
  const isTeamMember = profile?.role === 'admin' || profile?.role === 'consultant'
  const canUsePrivateChat = isTeamMember
  const {
    hasUnread: hasPrivateChatUnread,
    unreadConversationCount,
  } = usePrivateChatUnread(
    isLoggedIn && canUsePrivateChat
  )
  const {
    hasUnread: hasProjectChatUnread,
    unreadProjectCount,
  } = useProjectChatUnread(isLoggedIn)

  const { confirmLeave } = useLeaveGuard()

  const handleLogout = async () => {
    // Ieșirea din cont șterge copiile locale ale șabloanelor: cu lucru
    // nesalvat în editor, întâi garda (#150).
    if (!(await confirmLeave())) return
    await signOut()
    router.replace('/login')
  }

  const linkClass = (path: string) =>
    [
      'relative inline-flex min-h-11 items-center whitespace-nowrap px-3 text-sm font-medium pointer-fine:min-h-10 sm:px-4',
      'border-b-2 transition-colors duration-[120ms]',
      pathname === path
        ? 'border-[var(--sg-accent)] bg-[var(--sg-accent-soft)] font-semibold text-[var(--sg-accent-ink)]'
        : 'border-transparent text-ink-soft hover:border-rule-strong hover:text-ink',
    ].join(' ')

  useEffect(() => {
    pillsRef.current?.querySelector<HTMLElement>('[data-active="true"]')?.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'center' })
  }, [pathname, profile?.role])

  if (PUBLIC_PATHS.has(pathname ?? '')) return null

  return (
    <nav
      aria-label="Navigare principală"
      className="sticky top-0 z-50 flex h-16 w-full min-w-0 items-center justify-between gap-3 border-b border-rule bg-plate px-4 sm:px-6 lg:px-10"
    >
      <div className="flex-shrink-0">
        {/* Pe telefon linkul e doar pătratul de 32px, sub cei 44 promiși
              degetului: ținta crește, pătratul rămâne la mărimea lui. */}
        <Link href="/" data-tooltip="Bonie — înapoi la lista de proiecte" className="group flex min-h-11 min-w-11 items-center justify-center gap-2.5 rounded-[var(--radius-plate)] pointer-fine:min-h-0 pointer-fine:min-w-0 sm:justify-start">
          <span className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-plate)] bg-[var(--sg-accent)] text-sm font-bold text-white">
            B
          </span>
          <span className="hidden text-lg font-bold tracking-tight text-ink sm:block">
            Bonie
          </span>
        </Link>
      </div>

      <div className="flex min-w-0 flex-1 justify-center">
        {isLoggedIn && (
          <div ref={pillsRef} className="no-scrollbar min-w-0 max-w-full overflow-x-auto">
            <div className="flex w-max min-w-full items-stretch justify-center">
              <Link
                href="/"
                data-tooltip="Toate proiectele tale, cu ce arde în fiecare"
                data-active={pathname === '/' ? 'true' : undefined}
                className={linkClass('/')}
              >
                Proiecte
                {hasProjectChatUnread && (
                  <Counter n={unreadProjectCount} label={`${unreadProjectCount} proiecte cu mesaje necitite`} className="ml-2" />
                )}
              </Link>
              {canUsePrivateChat && (
                <Link
                  href="/chat"
                  data-tooltip="Conversațiile tale private cu ceilalți din echipă"
                  data-active={pathname === '/chat' ? 'true' : undefined}
                  className={linkClass('/chat')}
                >
                  Chat
                  {hasPrivateChatUnread && (
                    <Counter n={unreadConversationCount} label={`${unreadConversationCount} conversații necitite`} className="ml-2" />
                  )}
                </Link>
              )}
              {isTeamMember && (
                <Link
                  href="/calendar"
                  data-tooltip="Termenele tale din toate proiectele, pe zile"
                  data-active={pathname === '/calendar' ? 'true' : undefined}
                  className={linkClass('/calendar')}
                >
                  Calendar
                </Link>
              )}
              {isTeamMember && (
                <Link
                  href="/admin/templates"
                  data-tooltip="Șabloanele de faze și activități din care pornesc proiectele"
                  data-active={pathname === '/admin/templates' ? 'true' : undefined}
                  className={linkClass('/admin/templates')}
                >
                  Șabloane
                </Link>
              )}
              {profile?.role === 'admin' && (
                <>
                  <Link
                    href="/admin/proiecte"
                    data-tooltip="Toate proiectele firmei: stadiu, termene, cine răspunde"
                    data-active={pathname === '/admin/proiecte' ? 'true' : undefined}
                    className={linkClass('/admin/proiecte')}
                  >
                    Tablou de bord
                  </Link>
                  <Link
                    href="/admin/users"
                    data-tooltip="Conturile: consultanți, clienți, drepturi"
                    data-active={pathname === '/admin/users' ? 'true' : undefined}
                    className={linkClass('/admin/users')}
                  >
                    Utilizatori
                  </Link>
                  <Link
                    href="/admin/audit"
                    data-tooltip="Jurnalul de audit: cine a făcut ce și când"
                    data-active={pathname === '/admin/audit' ? 'true' : undefined}
                    className={linkClass('/admin/audit')}
                  >
                    Audit
                  </Link>
                </>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="flex min-w-0 flex-shrink-0 items-center justify-end gap-2">
        {user ? (
          <>
            {isLoggedIn && <NotificationsBell />}
            <div className="flex items-center gap-2 border-l border-rule pl-2 sm:gap-3 sm:pl-3">
              {/* Contul meu: pe telefon doar pictograma, de la `lg` și adresa. Punctul
                  portocaliu stă cât timp omul are încă parola temporară. */}
              <Link
                href="/cont"
                aria-label={profile?.must_change_password ? 'Contul meu: alege-ți o parolă a ta' : 'Contul meu'}
                data-tooltip={profile?.must_change_password ? 'Folosești o parolă temporară: alege-ți una a ta' : 'Contul meu: datele tale și parola'}
                data-active={pathname === '/cont' ? 'true' : undefined}
                className={`relative inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-[var(--radius-plate)] px-2 text-xs font-medium transition-colors duration-[120ms] pointer-fine:min-h-9 pointer-fine:min-w-9 ${
                  pathname === '/cont' ? 'bg-[var(--sg-accent-soft)] text-[var(--sg-accent-ink)]' : 'text-ink-soft hover:bg-paper-sunk hover:text-ink'
                }`}
              >
                <UserRound className="h-4 w-4 shrink-0" aria-hidden="true" />
                <span className="hidden max-w-[180px] truncate lg:block">
                  {profile?.email ?? (typeof user === 'object' && user && 'email' in user ? String(user.email) : '')}
                </span>
                {profile?.must_change_password && (
                  <span aria-hidden="true" className="absolute right-1 top-1 h-2.5 w-2.5 rounded-full border-2 border-plate bg-[var(--sg-warn)]" />
                )}
              </Link>
              <IconButton label="Deconectare" data-tooltip="Ieși din cont" tone="danger" onClick={handleLogout}>
                <LogOut className="h-4 w-4" aria-hidden="true" />
              </IconButton>
            </div>
          </>
        ) : (
          <div className="w-8" />
        )}
      </div>
    </nav>
  )
}
