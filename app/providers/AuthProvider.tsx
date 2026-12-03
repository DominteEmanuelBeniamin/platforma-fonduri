'use client'

import { createContext, Fragment, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { usePathname, useRouter } from 'next/navigation'
import type { AuthSession } from '@supabase/supabase-js'
import { clearStoredSession, supabase } from '@/lib/supabaseClient'
import { userErrorMessage } from '@/lib/user-error'
import { clearUserLocalDrafts } from '@/lib/template-local-draft'

type Profile = {
  id: string
  role: 'admin' | 'consultant' | 'client' | string
  /** Doar pentru consultanți; seniorul are drepturi în plus (issue #104). */
  consultant_level?: 'junior' | 'senior' | null
  email?: string | null
  full_name?: string | null
  telefon?: string | null
  cif?: string | null
  nume_firma?: string | null
  /** Parola e temporară (cont nou sau resetat de admin) până o schimbă omul. */
  must_change_password?: boolean | null
} | null

type AuthCtx = {
  token: string | null
  userId: string | null
  user: unknown | null
  profile: Profile
  profileError: boolean
  loading: boolean
  apiFetch: (input: RequestInfo, init?: RequestInit) => Promise<Response>
  installSession: (session: { access_token: string; refresh_token: string }, expectedUserId: string) => Promise<boolean>
  signOut: () => Promise<void>
  refreshProfile: () => Promise<void>
  /** După „Schimbă parola” din Contul meu: avertizarea de parolă temporară dispare fără reîncărcare. */
  markPasswordChanged: () => void
}

const Ctx = createContext<AuthCtx | null>(null)
export const PUBLIC_PATHS = new Set(['/login', '/forgot-password', '/reset-password'])

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const router = useRouter()
  const pathname = usePathname()
  const isPublicPath = useRef(false)
  useLayoutEffect(() => {
    isPublicPath.current = PUBLIC_PATHS.has(pathname ?? '')
  }, [pathname])


  const [token, setToken] = useState<string | null>(null)
  const [userId, setUserId] = useState<string | null>(null)
  const [user, setUser] = useState<unknown | null>(null)
  const [profile, setProfile] = useState<Profile>(null)
  const [profileError, setProfileError] = useState(false)
  const [loading, setLoading] = useState(true)
  const sessionFailureHandled = useRef(false)
  const activeTokenRef = useRef<string | null>(null)
  const identityRef = useRef<string | null>(null)
  const identityInitializedRef = useRef(false)
  const authStateRevisionRef = useRef(0)
  const [identityRevision, setIdentityRevision] = useState(0)
  const profileRequestRef = useRef(0)

  const applySession = useCallback((session: AuthSession | null, initialHydration = false) => {
    const nextToken = session?.access_token ?? null
    const nextUserId = session?.user?.id ?? null
    authStateRevisionRef.current += 1
    // Focusul și alte file pot retrimite aceeași sesiune în timpul încărcării.
    if (activeTokenRef.current !== nextToken || identityRef.current !== nextUserId) {
      profileRequestRef.current += 1
    }
    activeTokenRef.current = nextToken

    if (identityRef.current !== nextUserId) {
      identityRef.current = nextUserId
      setProfile(null)
      setProfileError(false)
      // Doar canalele de acum, ale identității vechi. removeAllChannels() golea
      // la final lista și închidea socketul, inclusiv canalele pe care providerii
      // remontați le deschideau între timp pentru noua identitate.
      const staleChannels = [...supabase.getChannels()]
      void Promise.all(staleChannels.map((channel) => supabase.removeChannel(channel))).catch(() => undefined)
      if (identityInitializedRef.current) setIdentityRevision((revision) => revision + 1)
    }

    if (nextToken) sessionFailureHandled.current = false
    setToken(nextToken)
    setUserId(nextUserId)
    setUser(session?.user ?? null)
    setLoading(false)
    if (initialHydration) identityInitializedRef.current = true
  }, [])

  const installSession = useCallback(async (
    session: { access_token: string; refresh_token: string },
    expectedUserId: string,
  ): Promise<boolean> => {
    const previousToken = activeTokenRef.current
    const revisionAtStart = authStateRevisionRef.current
    activeTokenRef.current = session.access_token

    const restorePreviousToken = () => {
      if (authStateRevisionRef.current === revisionAtStart && activeTokenRef.current === session.access_token) {
        activeTokenRef.current = previousToken
      }
    }

    try {
      const { data, error } = await supabase.auth.setSession(session)
      const established = data.session
      if (error || !established || established.user.id !== expectedUserId) {
        restorePreviousToken()
        return false
      }

      const { data: current, error: sessionError } = await supabase.auth.getSession()
      const installed = current.session
      if (sessionError || installed?.user?.id !== expectedUserId || installed.access_token !== established.access_token) {
        restorePreviousToken()
        return false
      }

      return true
    } catch {
      restorePreviousToken()
      return false
    }
  }, [])
  const expireSession = useCallback((failedToken: string) => {
    if (activeTokenRef.current !== failedToken) return
    if (sessionFailureHandled.current) return
    sessionFailureHandled.current = true
    applySession(null)
    void supabase.auth.signOut({ scope: 'local' })
      .then(({ error }) => { if (error) clearStoredSession() })
      .catch(clearStoredSession)
    if (!isPublicPath.current) router.replace('/login')
  }, [applySession, router])

  // apiFetch: toate requesturile către API routes cu Bearer token
  const apiFetch = useCallback(async (input: RequestInfo, init?: RequestInit) => {
    if (!token) {
      throw new Error('Missing Authorization Bearer token')
    }

    const headers = new Headers(init?.headers || {})
    headers.set('Authorization', `Bearer ${token}`)

    // Setăm JSON header doar dacă body e string (JSON.stringify(...)).
    // Dacă body e FormData (upload), NU setăm Content-Type manual.
    if (typeof init?.body === 'string' && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json')
    }

    const response = await fetch(input, { ...init, headers })

    if (response.status === 401) expireSession(token)

    if (!response.ok) {
      const readJson = response.json.bind(response)
      Object.defineProperty(response, 'json', {
        value: async () => {
          const body = await readJson().catch(() => ({
            error: userErrorMessage(response.status, 'Nu am putut finaliza acțiunea.'),
          }))
          if (body && typeof body === 'object' && 'error' in body) {
            return { ...body, error: userErrorMessage(response.status, 'Nu am putut finaliza acțiunea.', body.code) }
          }
          return body
        },
      })
    }

    return response
  }, [expireSession, token])

  // Subscribe before getSession so a recovery sign-in cannot be missed during initialization.
  useEffect(() => {
    let mounted = true
    let authRevision = 0

    const { data: sub } = supabase.auth.onAuthStateChange((event, session) => {
      if (!mounted) return
      authRevision += 1
      applySession(session, event === 'INITIAL_SESSION')
      if (!session && event !== 'INITIAL_SESSION' && !isPublicPath.current) {
        router.replace('/login')
      }
    })

    const revisionAtStart = authRevision
    const init = async () => {
      try {
        const { data: { session } } = await supabase.auth.getSession()
        if (!mounted || authRevision !== revisionAtStart) return
        applySession(session, true)
        if (!session && !isPublicPath.current) router.replace('/login')
      } catch {
        if (!mounted || authRevision !== revisionAtStart) return
        applySession(null, true)
        if (!isPublicPath.current) router.replace('/login')
      }
    }

    void init()

    return () => {
      mounted = false
      sub.subscription.unsubscribe()
    }
  }, [applySession, router])

  useEffect(() => {
    if (!loading && !token && !PUBLIC_PATHS.has(pathname ?? '')) router.replace('/login')
  }, [loading, pathname, router, token])

  const refreshProfile = useCallback(async () => {
    const request = ++profileRequestRef.current
    const expectedToken = token
    if (!expectedToken) return
    try {
      const res = await apiFetch('/api/me', { method: 'GET' })
      const json = await res.json().catch(() => null)
      if (request !== profileRequestRef.current || activeTokenRef.current !== expectedToken) return
      setProfile(res.ok ? json?.profile ?? null : null)
      setProfileError(!res.ok || !json?.profile?.role)
    } catch {
      if (request === profileRequestRef.current && activeTokenRef.current === expectedToken) {
        setProfile(null)
        setProfileError(true)
      }
    }
  }, [apiFetch, token])

  useEffect(() => {
    let cancelled = false
    void Promise.resolve().then(() => { if (!cancelled) void refreshProfile() })
    return () => { cancelled = true; profileRequestRef.current += 1 }
  }, [refreshProfile])

  const signOut = useCallback(async () => {
    // Înregistrăm audit log pentru logout ÎNAINTE de a șterge sesiunea
    if (token) {
      try {
        await fetch('/api/auth/audit', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${token}`
          },
          body: JSON.stringify({ action: 'logout' })
        })
      } catch (auditError) {
        // Nu blocăm logout-ul dacă audit-ul eșuează
        console.warn('Audit logging failed:', auditError)
      }
    }

    await supabase.auth.signOut()
    // Copiile locale ale editorului de șabloane nu rămân pe un calculator
    // comun după ieșire (#150). O sesiune expirată (`expireSession`) le păstrează.
    if (userId) clearUserLocalDrafts(window.localStorage, userId)
    applySession(null)
    router.replace('/login')
  }, [applySession, router, token, userId])

  const markPasswordChanged = useCallback(() => {
    setProfile(current => (current ? { ...current, must_change_password: false } : current))
  }, [])

  const value = useMemo(
    () => ({ token, userId, user, profile, profileError, loading, apiFetch, installSession, signOut, markPasswordChanged, refreshProfile }),
    [token, userId, user, profile, profileError, loading, apiFetch, installSession, signOut, markPasswordChanged, refreshProfile]
  )

  return (
    <Ctx.Provider value={value}>
      <Fragment key={identityRevision}>{children}</Fragment>
    </Ctx.Provider>
  )
}

export function useAuth() {
  const v = useContext(Ctx)
  if (!v) throw new Error('useAuth must be used within AuthProvider')
  return v
}
