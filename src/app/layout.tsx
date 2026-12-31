import 'loopzero-ui/styles.css'
// The primitives of @getloopscale/ui carry classes Tailwind never scans in node_modules, and loopzero-ui 0.3 no
// longer ships their rules: without this the menu's scroll area grows wider than the menu.
import '@getloopscale/ui/components.css'
import './globals.css'

import { Button } from '@getloopscale/ui'
import { ThemeProvider, loopscale } from 'loopzero-ui'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Link, Navigate, Outlet, useLocation, useNavigate } from 'react-router'

import { openRouterFinding } from '../shared/panel'
import type {
  HealthReport,
  InboxItem,
  PersonRole,
  PulseReport,
  RepositoriesView,
  SetupReport,
} from '../shared/panel'

import { GuidePanel } from './components/guide/GuidePanel'
import { Rail } from './components/shell/Rail'
import { setupAttention } from './components/shell/SetupCount'
import { Palette } from './components/shell/Palette'
import { Sidebar } from './components/shell/Sidebar'
import { readiness, StatusBar } from './components/shell/StatusBar'
import { inWork, TopBar } from './components/shell/TopBar'
import { post } from './lib/api'
import { nextAttention, type Announcement } from './lib/attention'
import { ChatsProvider } from './lib/chats'
import { CopyProvider, useCopy } from './lib/copy'
import { GuideProvider, useGuideState } from './lib/guide-state'
import { guideIdFor } from './lib/guides'
import { useInstall } from './lib/install'
import { changePushIdentity } from './lib/push-identity'
import { useResource, type Resource } from './lib/live'
import { usePageWidth, useWidthClass, WidthContext, type WidthClass } from './lib/media'
import { GO_KEYS } from './lib/commands'
import { splitInbox } from './lib/cockpit'
import { useEscape, useShortcuts } from './lib/keys'

/** The title and the favicon say how many items wait, for a tab the owner is not looking at. */
function useTabSigns(count: number) {
  useEffect(() => {
    document.title = count > 0 ? `(${count}) LoopFactory` : 'LoopFactory'
    let link = document.querySelector<HTMLLinkElement>('link[rel="icon"]')
    if (!link) {
      link = document.createElement('link')
      link.rel = 'icon'
      document.head.appendChild(link)
    }
    link.href = count > 0 ? '/favicon-attention.svg' : '/favicon.svg'
  }, [count])
}
import RequestsBoard from './requests/page'

const HIDDEN_KEY = 'loopfactory.menu.hidden'

/** Whether the owner hid the menu last time, kept in the browser. */
function useMenuHidden(): [boolean, (hidden: boolean) => void] {
  const [hidden, set] = useState(() => {
    try {
      return window.localStorage.getItem(HIDDEN_KEY) === '1'
    } catch {
      return false
    }
  })
  return [
    hidden,
    (next) => {
      set(next)
      try {
        window.localStorage.setItem(HIDDEN_KEY, next ? '1' : '0')
      } catch {
        // A browser that keeps nothing still has a menu that works for this visit.
      }
    },
  ]
}

/** How many items of the setup wait. A report that failed to load, even after one that loaded, shows no count. */
function setupCount(report: Resource<SetupReport>) {
  return report.error || report.signedOut ? undefined : setupAttention(report.data)
}

/**
 * What to say when the inbox gets a new item: a line for a screen reader every time, and a toast when the
 * owner is looking at the panel, or a notification of the system when they are not.
 */
function useAttention(items: InboxItem[] | undefined, signedIn: boolean) {
  const { t } = useCopy()
  const navigate = useNavigate()
  const seen = useRef<InboxItem[] | null>(null)
  const [announcement, setAnnouncement] = useState<Announcement | null>(null)
  const [toast, setToast] = useState<Announcement | null>(null)
  useEffect(() => {
    if (!signedIn) {
      seen.current = null
      setAnnouncement(null)
      setToast(null)
      return
    }
    if (!items) return
    const next = nextAttention(seen.current, items, Date.now())
    seen.current = items
    if (!next) return
    setAnnouncement(next)
    const taskId = next.first.task?.id
    const go = () => void navigate(`/tasks/${taskId}`)
    if (document.hasFocus()) {
      setToast(next)
    } else if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
      try {
        const shown = new Notification(t.attention.notificationTitle, { body: next.first.summary })
        shown.onclick = () => {
          window.focus()
          go()
        }
      } catch {
        setToast(next)
      }
    }
  }, [items, signedIn, navigate, t])
  return { announcement, toast, dismiss: () => setToast(null) }
}

/** The new item of the inbox, said: the line a screen reader hears and the toast with the way to its task. */
function Attention({
  announcement,
  toast,
  onDismiss,
}: {
  announcement: Announcement | null
  toast: Announcement | null
  onDismiss: () => void
}) {
  const { t } = useCopy()
  const say = (a: Announcement) =>
    a.count > 1 ? t.attention.many(a.count, a.first.summary) : t.attention.one(a.first.summary)
  return (
    <>
      <div aria-live="polite" role="status" className="sr-only" data-testid="attention-live">
        {announcement ? <span key={announcement.at}>{say(announcement)}</span> : null}
      </div>
      {toast ? (
        <div
          role="alert"
          className="fixed bottom-4 right-4 z-50 flex max-w-sm items-center gap-3 rounded-lg border border-border bg-card p-3 text-sm shadow-lg"
        >
          <span>{say(toast)}</span>
          <Link
            to={`/tasks/${toast.first.task?.id}`}
            className="underline underline-offset-2"
            onClick={onDismiss}
          >
            {t.attention.openTask}
          </Link>
          <button type="button" onClick={onDismiss}>
            {t.attention.dismiss}
          </button>
        </div>
      ) : null}
    </>
  )
}

/**
 * The menu that stays beside the page: none on a phone, the rail on a tablet or when the owner hid the
 * menu, the whole menu otherwise.
 */
function Docked({
  width,
  hidden,
  rail,
  menu,
}: {
  width: WidthClass
  hidden: boolean
  rail: ReactNode
  menu: ReactNode
}) {
  if (width === 'compact') return null
  return hidden || width === 'medium' ? rail : menu
}

/** What the page shows: a work page inside its margins, any other page as it is, and a wait before the owner is known. */
function Page({
  signedIn,
  onLogin,
  compact,
  pathname,
}: {
  signedIn: boolean
  onLogin: boolean
  compact: boolean
  pathname: string
}) {
  const { t } = useCopy()
  // Code Mode is an IDE: it takes the whole area, edge to edge, and scrolls inside its own panes.
  if (signedIn && !compact && /^\/code(\/|$)/.test(pathname)) {
    return (
      <div data-bleed="" className="h-full">
        <Outlet />
      </div>
    )
  }
  // The business board keeps the height the frame leaves, and only its columns scroll (#1237).
  if (signedIn && /^\/requests\/?$/.test(pathname)) {
    return (
      <div
        className={`mx-auto flex h-full max-w-[1800px] flex-col pb-10 pt-5 ${compact ? 'px-4' : 'px-6'}`}
      >
        <Outlet />
      </div>
    )
  }
  if (signedIn && inWork(pathname)) {
    return (
      <div className={`mx-auto max-w-[1800px] pb-10 pt-5 ${compact ? 'px-4' : 'px-6'}`}>
        <Outlet />
      </div>
    )
  }
  if (signedIn || onLogin) return <Outlet />
  return <p className="p-6 text-sm text-muted-foreground">{t.layout.loading}</p>
}

/**
 * What a person on the owner's list sees once signed in (#1192): who they are, the way out, and the business board
 * (#1193), whatever the address. Nothing of the owner's panel is shown or asked: the board reads `/api/requests` only.
 */
function PersonSignedIn({ role, onSignOut }: { role: PersonRole; onSignOut: () => void }) {
  const { t } = useCopy()
  return (
    // As wide as the owner's pages and as tall as the window: the board's columns scroll, the page does not (#1237).
    <main
      data-testid="person-shell"
      className="mx-auto flex h-screen max-w-[1800px] flex-col gap-4 overflow-hidden p-6 text-sm text-foreground"
    >
      <div className="flex shrink-0 items-center gap-3">
        <h1 className="text-lg font-medium">{t.layout.personTitle}</h1>
        <p className="text-muted-foreground">{t.layout.personRole(t.setup.people.roles[role])}</p>
        <Button size="sm" variant="secondary" className="ml-auto" onClick={onSignOut}>
          {t.layout.signOut}
        </Button>
      </div>
      <div className="min-h-0 flex-1">
        <RequestsBoard />
      </div>
    </main>
  )
}

/** The frame of every page: the menu on the left, the bar on top, and the way to the login. */
export default function RootLayout() {
  return (
    <CopyProvider>
      <Shell />
    </CopyProvider>
  )
}

const NOTHING = () => {}
const NO_KEYS: Record<string, string> = {}

function Shell() {
  const { t, adopt } = useCopy()
  const location = useLocation()
  const navigate = useNavigate()
  const onLogin = location.pathname === '/login'
  // Who is there is read once, and kept fresh only for the owner: the stream and the rest of the panel's API
  // refuse everyone else, so nothing below is asked before a session exists (#1106). The login reloads the page.
  const [owner, setOwner] = useState(false)
  const me = useResource<{
    owner: boolean
    role?: PersonRole
    name?: string
    language?: string
  }>('/api/panel/me', {
    everyMs: owner ? 60_000 : 0,
    stream: false,
  })
  const signedIn = me.data?.owner === true
  // A person on the owner's list (#1192): signed in, but none of the owner's pages or reads are theirs.
  const person = me.data && !me.data.owner && me.data.role ? me.data.role : undefined
  useEffect(() => setOwner(signedIn), [signedIn])
  const inbox = useResource<{ items: InboxItem[]; alerts?: unknown[]; queues?: unknown[] }>(
    '/api/panel/inbox',
    { enabled: signedIn },
  )
  const health = useResource<HealthReport>('/api/panel/health', {
    everyMs: 60_000,
    enabled: signedIn,
  })
  const pulse = useResource<PulseReport>('/api/panel/pulse', { enabled: signedIn })
  const repositories = useResource<RepositoriesView>('/api/panel/repositories', {
    everyMs: 60_000,
    stream: false,
    enabled: signedIn,
  })
  const setupReport = useResource<SetupReport>('/api/panel/setup', {
    everyMs: 30_000,
    stream: false,
    enabled: signedIn,
  })
  const setup = setupCount(setupReport)
  const [menuHidden, setMenuHidden] = useMenuHidden()
  const [searchOnOpen, setSearchOnOpen] = useState(false)
  const width = useWidthClass()
  const compact = width === 'compact'
  // The menu over the page: on a phone, and on a tablet when the rail asks to be opened.
  const [overlay, setOverlay] = useState(false)
  const closeOverlay = useCallback(() => setOverlay(false), [])
  useEscape(closeOverlay)
  // A choice in the menu is a navigation, and a navigation closes it.
  useEffect(() => setOverlay(false), [location.pathname, location.search])
  useEffect(() => {
    if (width === 'expanded') setOverlay(false)
  }, [width])
  const install = useInstall()

  const savedLanguage = me.data?.language
  useEffect(() => adopt(savedLanguage), [savedLanguage, adopt])

  useEffect(() => {
    if (me.data && !me.data.owner && !me.data.role && !onLogin)
      void navigate('/login', { replace: true })
    if (me.data?.role && !me.data.owner && onLogin) void navigate('/', { replace: true })
  }, [me.data, onLogin, navigate])

  const [palette, setPalette] = useState(false)
  const openPalette = useCallback(() => setPalette(true), [])
  const goTo = useCallback((path: string) => void navigate(path), [navigate])
  useShortcuts({
    onPalette: signedIn ? openPalette : NOTHING,
    go: signedIn ? GO_KEYS : NO_KEYS,
    onGo: goTo,
  })

  const items = inbox.data?.items
  // A refused key (#1137) and a queue no worker takes (#1253) wait for the owner like a task does, so they count in
  // the inbox's number.
  const alerts = (inbox.data?.alerts?.length ?? 0) + (inbox.data?.queues?.length ?? 0)
  // Only what the owner must move counts, the set the Cockpit's Attention tab shows: a red default branch and a
  // failure the factory runs again by itself are shown apart and wait for nobody (#1965).
  const decide = useMemo(() => splitInbox(items ?? []).decide.length, [items])
  const waiting = decide + alerts
  const count = signedIn ? waiting : 0
  useTabSigns(count)
  const attention = useAttention(items, signedIn)
  const wrong =
    (health.data?.findings.length ?? 0) +
    (health.data?.assistProviders?.length ?? 0) +
    (openRouterFinding(health.data) ? 1 : 0)
  const name = me.data?.name ?? t.layout.ownerName
  const pulseNow = pulse.data ?? undefined
  const signOut = () =>
    void changePushIdentity(() => post('/api/panel/logout')).then(() => {
      me.reload()
      void navigate('/login')
    })

  if (person) {
    // The requester shell mounts the board directly, bypassing the legacy route outlets.
    const legacy = /^\/plans(?:\/([1-9]\d*))?\/?$/.exec(location.pathname)
    if (legacy)
      return <Navigate replace to={legacy[1] ? '/requests?plan=' + legacy[1] : '/requests'} />
    return (
      <ThemeProvider themes={[loopscale]} defaultTheme={loopscale.name} defaultMode="dark">
        <PersonSignedIn role={person} onSignOut={signOut} />
      </ThemeProvider>
    )
  }

  const menu = (
    <Sidebar
      onToggle={() => {
        setSearchOnOpen(false)
        if (width === 'expanded') setMenuHidden(true)
        else setOverlay(false)
      }}
      startSearching={searchOnOpen}
      showOnboarding={repositories.data?.repositories.some((r) => r.enabled) === false}
      waiting={waiting}
      wrong={wrong}
      name={name}
      plan={t.layout.ownerRole}
      onSignOut={signOut}
      install={install}
      setup={setup}
    />
  )

  return (
    <WidthContext.Provider value={width}>
      <ThemeProvider themes={[loopscale]} defaultTheme={loopscale.name} defaultMode="dark">
        <ChatsProvider enabled={signedIn}>
          <GuideProvider>
            <div
              data-width={width}
              className="flex h-screen overflow-x-hidden bg-background text-foreground"
            >
              {signedIn ? (
                <Docked
                  width={width}
                  hidden={menuHidden}
                  menu={menu}
                  rail={
                    <Rail
                      onExpand={(search = false) => {
                        setSearchOnOpen(search)
                        if (width === 'medium') setOverlay(true)
                        else setMenuHidden(false)
                      }}
                      waiting={waiting}
                      wrong={wrong}
                      name={name}
                      onSignOut={signOut}
                      setup={setup}
                    />
                  }
                />
              ) : null}
              {signedIn && width !== 'expanded' && overlay ? (
                <div className="fixed inset-0 z-50 flex">
                  <div className="relative z-10 h-full w-[min(338px,100vw)] [&>aside]:w-full [&>aside]:max-w-none">
                    {menu}
                  </div>
                  <button
                    type="button"
                    aria-label={t.topBar.closeMenu}
                    onClick={closeOverlay}
                    className="flex-1 bg-background/80"
                  />
                </div>
              ) : null}
              <div className="flex min-w-0 flex-1 flex-col">
                {signedIn ? (
                  <TopBar onMenu={() => setOverlay(true)} onSearch={openPalette} pulse={pulseNow} />
                ) : null}
                <main className="min-h-0 flex-1 overflow-y-auto">
                  <PageWidth pathname={location.pathname}>
                    <Page
                      signedIn={signedIn}
                      onLogin={onLogin}
                      compact={compact}
                      pathname={location.pathname}
                    />
                  </PageWidth>
                </main>
                {signedIn && !compact ? (
                  <StatusBar
                    pulse={pulseNow}
                    waiting={waiting}
                    wrong={wrong}
                    setup={readiness(setupReport)}
                  />
                ) : null}
              </div>
              {signedIn ? <GuidePanel /> : null}
              {signedIn ? <Palette open={palette} onOpenChange={setPalette} /> : null}
            </div>
            <Attention
              announcement={attention.announcement}
              toast={attention.toast}
              onDismiss={attention.dismiss}
            />
          </GuideProvider>
        </ChatsProvider>
      </ThemeProvider>
    </WidthContext.Provider>
  )
}

/**
 * The width a page lays out for. The guide beside the page takes a column of the window, so the page under it
 * reads the room it has left, not the window's; the menu and the guide itself still follow the window.
 */
function PageWidth({ pathname, children }: { pathname: string; children: ReactNode }) {
  const { open } = useGuideState()
  const width = usePageWidth(open && guideIdFor(pathname) !== undefined)
  return <WidthContext.Provider value={width}>{children}</WidthContext.Provider>
}
