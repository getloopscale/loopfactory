import { Alert, Badge, Button, Input, Textarea } from '@getloopscale/ui'
import { Building2, FolderGit2, GitBranch, Lock, Settings2, SlidersHorizontal } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { MetaLine } from 'loopzero-ui/meta-line'

import type {
  DoctorReport,
  RepositoriesView,
  RepositoryDelivery,
  RepositoryView,
} from '../../shared/panel'
import { Assist } from '../components/Assist'
import { AgentIcon } from '../components/cockpit/AgentIcon'
import { RecipeCard } from '../components/RecipeCard'
import { ProveChecks, RepositoryDoctor } from '../components/RepositoryDoctor'
import { ReviewPatterns } from '../components/ReviewPatterns'
import {
  PageHeader,
  Quiet,
  READABLE,
  Row,
  RowIcon,
  Rows,
  Surface,
  Pane,
  Workbench,
} from '../components/ui/Surface'
import { put } from '../lib/api'
import type { Proposal } from '../lib/assist'
import { useCopy } from '../lib/copy'
import { useResource } from '../lib/live'
import { useWidth } from '../lib/media'
import {
  leadTimeLimitsProblem,
  MAX_LEAD_TIME_MINUTES,
  MIN_LEAD_TIME_MINUTES,
} from '../../shared/lead-time'
import { MAX_RUN_MINUTES, MIN_RUN_MINUTES, REPOSITORY_DELIVERIES } from '../../shared/panel'
import {
  formatChecks,
  formatDomains,
  formatFixes,
  parseChecks,
  parseDomains,
  parseFixes,
} from '../lib/repo-form'

const selectClass =
  'h-9 w-full rounded-lg border border-border bg-card px-2 text-sm text-foreground'

/**
 * A box of commands, one per line, with the assistant above it: how the checks, the integration checks and
 * the fixes are written.
 */
function CommandsBox({
  repository,
  label,
  value,
  onChange,
  rows,
  placeholder,
  context,
  setupField,
  hint,
  fallbackChecks,
  onUse,
}: {
  repository: string
  label: string
  value: string
  onChange: (text: string) => void
  rows: number
  placeholder: string
  /** What the assistant should know about this box, when it is not the checks. */
  context?: string
  setupField?: 'checks' | 'integration'
  /** A line under the box saying what its commands are for. */
  hint?: string
  fallbackChecks?: string
  /** What taking the assistant's proposal does; filling the box when absent. */
  onUse?: (proposal: Proposal) => void
}) {
  return (
    <>
      <Assist
        kind="setup"
        text={value}
        repository={repository}
        context={context}
        setupField={setupField}
        fallbackChecks={fallbackChecks}
        onUse={onUse ?? ((p) => onChange(p.text))}
      />
      <label className="block">
        <span className="text-foreground">{label}</span>
        <Textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          rows={rows}
          placeholder={placeholder}
          className="mt-1 w-full font-mono"
        />
        {hint ? <span className="text-muted-foreground">{hint}</span> : null}
      </label>
    </>
  )
}

/** The settings form as the owner edits it: text for the boxes, the choices as they are. */
type Form = {
  checks: string
  integration: string
  fixes: string
  riskPatterns: string
  domains: string
  baseBranch: string
  releaseBranch: string
  linearTeam: string
  linearLabel: string
  ask: boolean
  reviewPulls: boolean
  harness: string
  reviewer: string
  release: string
  delivery: RepositoryDelivery
  image: 'default' | 'browser' | 'go'
  runLimit: string
  author: { name: string; email: string }
  atRisk: string
  overdue: string
}

const formOf = (repo: RepositoryView): Form => ({
  checks: formatChecks(repo.checks),
  integration: formatChecks(repo.integrationChecks),
  fixes: formatFixes(repo.fixes),
  riskPatterns: formatFixes(repo.riskPatterns),
  domains: formatDomains(repo.egress),
  baseBranch: repo.baseBranch ?? '',
  releaseBranch: repo.releaseBranch ?? '',
  linearTeam: repo.linearTeamId ?? '',
  linearLabel: repo.linearLabel ?? '',
  ask: repo.askQuestions,
  reviewPulls: repo.reviewExternalPulls,
  harness: repo.harness ?? '',
  reviewer: repo.reviewer ?? '',
  release: repo.releaseMode ?? '',
  delivery: repo.delivery ?? 'integrate',
  image: repo.sandboxImage ?? 'default',
  runLimit: repo.runLimitMinutes?.toString() ?? '',
  author: repo.commitAuthor ?? { name: '', email: '' },
  atRisk: repo.leadTimeAtRiskMinutes?.toString() ?? '',
  overdue: repo.leadTimeOverdueMinutes?.toString() ?? '',
})

/** The delivery an assistant's answer names (#1550), or nothing when it names neither. */
function deliveryOf(text: string): RepositoryDelivery | undefined {
  const word = text
    .trim()
    .toLowerCase()
    .replace(/[`'".]/g, '')
  return (REPOSITORY_DELIVERIES as readonly string[]).includes(word)
    ? (word as RepositoryDelivery)
    : undefined
}

const minutesOf = (text: string) => (text.trim() ? Number(text) : null)

const orNull = (text: string) => text.trim() || null

/** What each field of the form puts in the request. */
const FIELDS: { [K in keyof Form]: (value: Form[K]) => Record<string, unknown> } = {
  checks: (v) => {
    const parsed = parseChecks(v)
    return { checks: parsed.length > 0 ? parsed : null }
  },
  integration: (v) => ({ integrationChecks: parseChecks(v) }),
  fixes: (v) => ({ fixes: parseFixes(v) }),
  riskPatterns: (v) => ({ riskPatterns: parseFixes(v) }),
  domains: (v) => ({ egress: parseDomains(v) }),
  baseBranch: (v) => ({ baseBranch: orNull(v) }),
  releaseBranch: (v) => ({ releaseBranch: orNull(v) }),
  linearTeam: (v) => ({ linearTeamId: orNull(v) }),
  linearLabel: (v) => ({ linearLabel: orNull(v) }),
  ask: (v) => ({ askQuestions: v }),
  reviewPulls: (v) => ({ reviewExternalPulls: v }),
  harness: (v) => ({ harness: v || null }),
  reviewer: (v) => ({ reviewer: v || null }),
  release: (v) => ({ releaseMode: v || null }),
  delivery: (v) => ({ delivery: v }),
  image: (v) => ({ sandboxImage: v }),
  runLimit: (v) => ({ runLimitMinutes: minutesOf(v) }),
  // Both boxes empty clears it; one filled goes as it is, and the server says what is missing.
  author: (v) => {
    const author = { name: v.name.trim(), email: v.email.trim() }
    return { commitAuthor: author.name || author.email ? author : null }
  },
  atRisk: (v) => ({ leadTimeAtRiskMinutes: minutesOf(v) }),
  overdue: (v) => ({ leadTimeOverdueMinutes: minutesOf(v) }),
}

/** The request for the fields the owner changed, and only those. */
function bodyOf(edits: Partial<Form>): Record<string, unknown> {
  const body: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(edits) as [keyof Form, never][]) {
    if (value !== undefined) Object.assign(body, FIELDS[key](value))
  }
  return body
}

function Settings({
  repo,
  fallbackChecks,
  agents,
  onSaved,
}: {
  repo: RepositoryView
  fallbackChecks?: string
  agents: string[]
  onSaved: (checksChanged: boolean) => void
}) {
  const { t } = useCopy()
  const s = t.repositories.settings
  // What the owner changed, by field. The rest of the form follows `repo`, so a change made elsewhere while the
  // page is open shows here, and a save sends only these fields and never puts back what the form first loaded.
  const [edits, setEdits] = useState<Partial<Form>>({})
  const form: Form = { ...formOf(repo), ...edits }
  const edit =
    <K extends keyof Form>(key: K) =>
    (value: Form[K]) =>
      setEdits((current) => ({ ...current, [key]: value }))
  const {
    checks,
    integration,
    fixes,
    riskPatterns,
    domains,
    baseBranch,
    releaseBranch,
    linearTeam,
    linearLabel,
    ask,
    reviewPulls,
    harness,
    reviewer,
    release,
    delivery,
    image,
    runLimit,
    author,
    atRisk,
    overdue,
  } = form
  const setChecks = edit('checks')
  const setIntegration = edit('integration')
  const setFixes = edit('fixes')
  const setRiskPatterns = edit('riskPatterns')
  const setDomains = edit('domains')
  const setBaseBranch = edit('baseBranch')
  const setReleaseBranch = edit('releaseBranch')
  const setLinearTeam = edit('linearTeam')
  const setLinearLabel = edit('linearLabel')
  const setAsk = edit('ask')
  const setReviewPulls = edit('reviewPulls')
  const setHarness = edit('harness')
  const setReviewer = edit('reviewer')
  const setRelease = edit('release')
  const setDelivery = edit('delivery')
  const setImage = edit('image')
  const setRunLimit = edit('runLimit')
  const setAuthor = edit('author')
  const setAtRisk = edit('atRisk')
  const setOverdue = edit('overdue')
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  async function save() {
    setBusy(true)
    setMessage(undefined)
    const sent = edits
    try {
      const minutes = minutesOf(runLimit)
      if (
        minutes !== null &&
        (!Number.isInteger(minutes) || minutes < MIN_RUN_MINUTES || minutes > MAX_RUN_MINUTES)
      ) {
        setMessage(t.runLimit.invalid(MIN_RUN_MINUTES, MAX_RUN_MINUTES))
        return
      }
      // The two limits are checked as the form shows them, even when only one of them is sent.
      if (
        leadTimeLimitsProblem({
          atRiskMinutes: minutesOf(atRisk),
          overdueMinutes: minutesOf(overdue),
        })
      ) {
        setMessage(t.leadTimeLimits.invalid(MIN_LEAD_TIME_MINUTES, MAX_LEAD_TIME_MINUTES))
        return
      }
      await put(`/api/panel/repositories/${repo.fullName}`, bodyOf(sent))
      // An edit made while the request was on its way is kept for the next save.
      setEdits((current) => {
        const left: Partial<Form> = { ...current }
        for (const key of Object.keys(sent) as (keyof Form)[]) {
          if (left[key] === sent[key]) delete left[key]
        }
        return left
      })
      setMessage(t.repositories.settings.saved)
      onSaved(sent.checks !== undefined)
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className={`space-y-3 text-sm ${READABLE}`}>
      <CommandsBox
        repository={repo.fullName}
        label={s.checks}
        setupField="checks"
        context="Ordinary checks in a clean sandbox, including installation and any extra domains."
        value={checks}
        fallbackChecks={fallbackChecks}
        onChange={setChecks}
        rows={3}
        placeholder={s.checksPlaceholder}
        onUse={(p) => {
          setChecks(p.text)
          if (p.domains) setDomains(formatDomains(p.domains))
        }}
      />
      <CommandsBox
        repository={repo.fullName}
        label={s.integrationChecks}
        setupField="integration"
        value={integration}
        onChange={setIntegration}
        rows={2}
        placeholder={s.integrationChecksPlaceholder}
        context={s.integrationChecksAssistContext}
        hint={s.integrationChecksHelp}
      />
      <CommandsBox
        repository={repo.fullName}
        label={s.fixes}
        value={fixes}
        onChange={setFixes}
        rows={2}
        placeholder={s.fixesPlaceholder}
        context={s.fixesAssistContext}
      />
      <CommandsBox
        repository={repo.fullName}
        label={s.riskPatterns}
        value={riskPatterns}
        onChange={setRiskPatterns}
        rows={3}
        placeholder={s.riskPatternsPlaceholder}
        context={s.riskPatternsAssistContext}
        hint={s.riskPatternsHelp}
      />
      <label className="block">
        <span className="text-foreground">{s.domains}</span>
        <Textarea
          value={domains}
          onChange={(e) => setDomains(e.target.value)}
          rows={2}
          placeholder={s.domainsPlaceholder}
          className="mt-1 w-full font-mono"
        />
      </label>
      <label className="block">
        <span className="text-foreground">{s.baseBranch}</span>
        <Input
          aria-label={s.baseBranch}
          value={baseBranch}
          placeholder={s.defaultPlaceholder}
          onChange={(e) => setBaseBranch(e.target.value)}
          className="mt-1 w-full"
        />
        <span className="text-muted-foreground">
          {s.baseBranchHelp(repo.defaultBranch || s.theDefaultBranch)}
        </span>
      </label>
      <label className="block">
        <span className="text-foreground">{s.releaseBranch}</span>
        <Input
          aria-label={s.releaseBranch}
          value={releaseBranch}
          placeholder={s.releaseBranchDefault(repo.defaultBranch || s.theDefaultBranch)}
          onChange={(e) => setReleaseBranch(e.target.value)}
          className="mt-1 w-full"
        />
        <span className="text-muted-foreground">{s.releaseBranchHelp}</span>
      </label>
      <label className="block">
        <span className="text-foreground">{s.sandboxImage}</span>
        <select
          aria-label={s.sandboxImage}
          value={image}
          onChange={(e) =>
            setImage(
              e.target.value === 'browser' || e.target.value === 'go' ? e.target.value : 'default',
            )
          }
          className={`mt-1 ${selectClass}`}
        >
          <option value="default">{s.imageDefault}</option>
          <option value="browser">{s.imageBrowser}</option>
          <option value="go">{s.imageGo}</option>
        </select>
        <span className="text-muted-foreground">{s.sandboxImageHelp}</span>
      </label>
      <label className="block">
        <span className="text-foreground">{s.linearTeam}</span>
        <Input
          aria-label={s.linearTeam}
          value={linearTeam}
          onChange={(e) => setLinearTeam(e.target.value)}
          className="mt-1 w-full"
        />
        <span className="text-muted-foreground">{s.linearTeamHelp}</span>
      </label>
      <label className="block">
        <span className="text-foreground">{s.linearLabel}</span>
        <Input
          aria-label={s.linearLabel}
          value={linearLabel}
          placeholder={s.linearLabelDefault}
          onChange={(e) => setLinearLabel(e.target.value)}
          className="mt-1 w-full"
        />
      </label>
      <label className="block">
        <span className="text-foreground">{t.runLimit.label}</span>
        <Input
          aria-label={t.runLimit.label}
          type="number"
          value={runLimit}
          placeholder={t.runLimit.placeholder}
          onChange={(e) => setRunLimit(e.target.value)}
          className="mt-1 w-full"
        />
        <span className="text-muted-foreground">{t.runLimit.help}</span>
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="text-foreground">{t.leadTimeLimits.atRisk}</span>
          <Input
            aria-label={t.leadTimeLimits.atRisk}
            type="number"
            value={atRisk}
            placeholder={t.leadTimeLimits.atRiskPlaceholder}
            onChange={(e) => setAtRisk(e.target.value)}
            className="mt-1 w-full"
          />
        </label>
        <label className="block">
          <span className="text-foreground">{t.leadTimeLimits.overdue}</span>
          <Input
            aria-label={t.leadTimeLimits.overdue}
            type="number"
            value={overdue}
            placeholder={t.leadTimeLimits.overduePlaceholder}
            onChange={(e) => setOverdue(e.target.value)}
            className="mt-1 w-full"
          />
        </label>
        <span className="text-muted-foreground sm:col-span-2">{t.leadTimeLimits.help}</span>
      </div>
      <fieldset className="block">
        <legend className="text-foreground">{s.commitAuthor}</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          <Input
            aria-label={s.commitAuthorName}
            value={author.name}
            placeholder={s.commitAuthorNamePlaceholder}
            onChange={(e) => setAuthor({ ...author, name: e.target.value })}
            className="mt-1 w-full"
          />
          <Input
            aria-label={s.commitAuthorEmail}
            type="email"
            value={author.email}
            placeholder={s.commitAuthorEmailPlaceholder}
            onChange={(e) => setAuthor({ ...author, email: e.target.value })}
            className="mt-1 w-full"
          />
        </div>
        <span className="text-muted-foreground">{s.commitAuthorHelp}</span>
      </fieldset>
      <label className="flex items-center gap-2">
        <input type="checkbox" checked={ask} onChange={(e) => setAsk(e.target.checked)} />
        <span className="text-foreground">{s.ask}</span>
      </label>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={reviewPulls}
          onChange={(e) => setReviewPulls(e.target.checked)}
        />
        <span className="text-foreground">{s.reviewPulls}</span>
      </label>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <label className="block">
          <span className="text-foreground">{s.builder}</span>
          <select
            aria-label={s.builder}
            value={harness}
            onChange={(e) => setHarness(e.target.value)}
            className={selectClass}
          >
            <option value="">{s.factoryDefault}</option>
            {agents.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="text-foreground">{s.reviewer}</span>
          <select
            aria-label={s.reviewer}
            value={reviewer}
            onChange={(e) => setReviewer(e.target.value)}
            className={selectClass}
          >
            <option value="">{s.sameAsBuilder}</option>
            {agents.map((a) => (
              <option key={a}>{a}</option>
            ))}
          </select>
        </label>
        <label className="block">
          <span className="text-foreground">{s.release}</span>
          <select
            aria-label={s.release}
            value={release}
            onChange={(e) => setRelease(e.target.value)}
            className={selectClass}
          >
            <option value="">{s.factoryDefault}</option>
            <option value="manual">{s.manual}</option>
            <option value="trial">{s.trial}</option>
            <option value="auto">{s.auto}</option>
          </select>
        </label>
      </div>
      <Assist
        kind="changes"
        context={s.deliveryAssistContext}
        text={delivery}
        repository={repo.fullName}
        onUse={(p) => {
          const chosen = deliveryOf(p.text)
          if (chosen) setDelivery(chosen)
        }}
      />
      <label className="block">
        <span className="text-foreground">{s.delivery}</span>
        <select
          aria-label={s.delivery}
          value={delivery}
          onChange={(e) => setDelivery(e.target.value as RepositoryDelivery)}
          className={selectClass}
        >
          <option value="integrate">{s.integrate}</option>
          <option value="pull_request">{s.pullRequest}</option>
        </select>
      </label>
      <div className="flex items-center gap-3">
        <Button size="sm" disabled={busy} onClick={() => void save()}>
          {s.save}
        </Button>
        {message ? (
          <span role="status" className="text-foreground">
            {message}
          </span>
        ) : null}
      </div>
    </div>
  )
}

/** One repository as a row: what it is, its branches, who builds in it, and the switch that enables it. */
function RepoRow({
  repo,
  onChanged,
  current = false,
  onPick,
}: {
  repo: RepositoryView
  onChanged: () => void
  /** Its settings are the ones in the column beside the list. */
  current?: boolean
  /** Shows its settings beside the list; given only where there is such a column. */
  onPick?: () => void
}) {
  const { t } = useCopy()
  const s = t.repositories.settings
  const [message, setMessage] = useState<string>()
  const [busy, setBusy] = useState(false)

  async function toggle() {
    setBusy(true)
    setMessage(undefined)
    try {
      await put(`/api/panel/repositories/${repo.fullName}`, { enabled: !repo.enabled })
      onChanged()
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }

  const branches = [repo.baseBranch, repo.defaultBranch, repo.releaseBranch].filter(
    (branch, index, all): branch is string => Boolean(branch) && all.indexOf(branch) === index,
  )
  return (
    <Row
      current={current}
      lead={
        <RowIcon
          icon={repo.private ? Lock : FolderGit2}
          tone={!repo.reachable ? 'warning' : repo.enabled ? 'success' : 'neutral'}
        />
      }
      title={
        repo.enabled ? (
          <Link
            to={`/repositories/${repo.fullName}`}
            aria-label={`${t.repositoryDetail.open}: ${repo.fullName}`}
            className="underline underline-offset-2"
          >
            {repo.fullName}
          </Link>
        ) : (
          repo.fullName
        )
      }
      meta={
        branches.length > 0 ? (
          <span className="flex items-center gap-1">
            <GitBranch aria-hidden className="size-3 shrink-0" />
            <MetaLine items={branches} />
          </span>
        ) : null
      }
      trail={
        <>
          {repo.enabled && repo.harness ? <AgentIcon agent={repo.harness} size="sm" /> : null}
          {repo.enabled && repo.releaseMode ? (
            <span className="hidden lg:inline">
              {s.release}: {s[repo.releaseMode]}
            </span>
          ) : null}
          <Badge variant="default">
            {repo.private ? t.repositories.private : t.repositories.public}
          </Badge>
          {!repo.reachable ? <Badge variant="warning">{t.repositories.noAccess}</Badge> : null}
          {repo.enabled ? <Badge variant="success">{t.repositories.enabled}</Badge> : null}
          {repo.enabled && onPick ? (
            <Button
              size="sm"
              variant={current ? 'secondary' : 'ghost'}
              aria-pressed={current}
              aria-label={`${t.repositories.settingsOf} ${repo.fullName}`}
              title={`${t.repositories.settingsOf} ${repo.fullName}`}
              onClick={onPick}
            >
              <SlidersHorizontal aria-hidden className="size-4" />
            </Button>
          ) : null}
          <Button
            size="sm"
            // One per row: a column of buttons in the brand colour would leave the page with no accent.
            variant="secondary"
            disabled={busy}
            onClick={() => void toggle()}
          >
            {repo.enabled ? t.repositories.disable : t.repositories.enable}
          </Button>
        </>
      }
      below={
        message ? (
          <p role="alert" className="text-sm text-destructive">
            {message}
          </p>
        ) : null
      }
    />
  )
}

/** Everything the owner sets in an enabled repository: its health first, then its settings and proofs. */
function RepoSettings({
  repo,
  agents,
  onChanged,
}: {
  repo: RepositoryView
  agents: string[]
  onChanged: () => void
}) {
  const { t } = useCopy()
  const [report, setReport] = useState<DoctorReport>()
  const [healthRound, setHealthRound] = useState(0)
  const refresh = useCallback(
    (checksChanged = true) => {
      onChanged()
      if (checksChanged) setHealthRound((round) => round + 1)
    },
    [onChanged],
  )
  return (
    <>
      <RepositoryDoctor key={healthRound} repo={repo} onReport={setReport} />
      <Surface title={`${t.places.setup}: ${repo.fullName}`} icon={Settings2} padded>
        <Settings
          repo={repo}
          agents={agents}
          onSaved={refresh}
          fallbackChecks={
            report?.suggestedChecks && report.fullName.toLowerCase() === repo.fullName.toLowerCase()
              ? formatChecks(report.suggestedChecks)
              : undefined
          }
        />
        <ProveChecks repo={repo} onFinished={refresh} />
        <ProveChecks repo={repo} kind="integration" />
        <ReviewPatterns repository={repo.fullName} />
        <div className="border-t border-border pt-3">
          <RecipeCard fullName={repo.fullName} />
        </div>
      </Surface>
    </>
  )
}

/** The repositories the GitHub App reaches, and the ones the owner lets the factory work in. */
type Watch = { since: number; accounts: string[]; repositories: number }

/** How long the page keeps asking GitHub after the owner went to install the App. */
const WATCH_MS = 5 * 60_000

/** The button that sends the owner to GitHub to install the App, and the page notices when they are back. */
function InstallButton({ url, onClick }: { url: string; onClick: () => void }) {
  const { t } = useCopy()
  return (
    <Button asChild size="sm" onClick={onClick}>
      <a href={url} target="_blank" rel="noreferrer">
        {t.repositories.installOnGitHub}
      </a>
    </Button>
  )
}

export default function RepositoriesPage() {
  const { t } = useCopy()
  const r = t.repositories
  const [watch, setWatch] = useState<Watch>()
  const [installed, setInstalled] = useState<string>()
  const [params, setParams] = useSearchParams()
  const resource = useResource<RepositoriesView>('/api/panel/repositories', {
    // While the owner is on GitHub installing, the page asks every few seconds instead of every half minute.
    everyMs: watch ? 3_000 : 30_000,
    stream: false,
  })
  const data = resource.data

  // GitHub can send the owner back here with the installation in the address.
  useEffect(() => {
    if (params.get('installation_id')) {
      setInstalled(r.confirmed)
      setParams({}, { replace: true })
      resource.reload()
    }
  }, [params, setParams, resource, r])

  // Once an account or a repository shows up that was not there when the owner left, say so and stop asking.
  useEffect(() => {
    if (!watch || !data) return
    const added = data.installations
      .map((i) => i.account)
      .filter((a) => !watch.accounts.includes(a))
    if (added.length > 0 || data.repositories.length > watch.repositories) {
      setInstalled(
        added.length > 0
          ? r.installedOn(added.join(', '), data.repositories.length)
          : r.inReach(data.repositories.length),
      )
      setWatch(undefined)
    } else if (Date.now() - watch.since > WATCH_MS) {
      setWatch(undefined)
    }
  }, [data, watch, r])

  const startWatching = () => {
    setInstalled(undefined)
    setWatch({
      since: Date.now(),
      accounts: data?.installations.map((i) => i.account) ?? [],
      repositories: data?.repositories.length ?? 0,
    })
  }

  const enabled = data?.repositories.filter((repo) => repo.enabled) ?? []
  // The repositories the factory works in come first: they are the ones the owner comes here for.
  const listed = [...(data?.repositories ?? [])].sort(
    (a, b) => Number(b.enabled) - Number(a.enabled),
  )
  // With a column of its own, the settings show one repository at a time.
  const wide = useWidth() === 'expanded'
  const chosen = enabled.find((repo) => repo.fullName === params.get('repo')) ?? enabled[0]
  const shown = wide && chosen ? [chosen] : enabled
  return (
    <Workbench
      columns={enabled.length > 0 ? 'grid-cols-[minmax(360px,5fr)_minmax(0,7fr)]' : undefined}
      header={
        <PageHeader
          title={r.title}
          actions={
            <>
              {data?.installUrl ? (
                <InstallButton url={data.installUrl} onClick={startWatching} />
              ) : null}
              <Button size="sm" variant="secondary" onClick={resource.reload}>
                {r.refresh}
              </Button>
            </>
          }
        />
      }
    >
      <Pane>
        {watch ? (
          <p role="status" className="text-sm text-muted-foreground">
            {r.waiting}
          </p>
        ) : null}
        {installed ? (
          <Alert intent="success" title={installed} description={r.enableBelow} />
        ) : null}
        {resource.error ? <p className="text-sm text-destructive">{resource.error}</p> : null}
        {data?.error ? (
          <Alert intent="warning" title={r.githubFailed} description={data.error} />
        ) : null}
        {data?.notConfigured === 'github_app' ? (
          <Alert
            intent="warning"
            title={r.notConnectedTitle}
            description={r.notConnectedDescription}
            action={
              <Button asChild size="sm">
                <Link to="/setup">{r.openSetup}</Link>
              </Button>
            }
          />
        ) : null}
        {data && data.installations.length > 0 ? (
          <Surface
            // The list carries the name, so the sheet around it is not a second thing called the same.
            title={<>{r.installationsLabel}</>}
            icon={Building2}
            count={data.installations.length}
          >
            <Rows label={r.installationsLabel}>
              {data.installations.map((i) => (
                <Row
                  key={i.account}
                  lead={<RowIcon icon={Building2} />}
                  title={`${r.installation.installedOn} ${i.account}, ${i.selection === 'all' ? r.installation.every : r.installation.chosen}`}
                  trail={
                    <>
                      <span className="hidden lg:inline">
                        {r.installation.signedInAs(i.account)}
                      </span>
                      <a
                        href={i.url}
                        target="_blank"
                        rel="noreferrer"
                        className="text-foreground underline underline-offset-2"
                      >
                        {r.installation.manage}
                      </a>
                    </>
                  }
                />
              ))}
            </Rows>
          </Surface>
        ) : null}
        {data ? (
          data.notConfigured ? null : data.repositories.length === 0 ? (
            <Alert
              intent="info"
              title={r.noneTitle}
              description={r.noneDescription}
              action={
                data.installUrl ? (
                  <InstallButton url={data.installUrl} onClick={startWatching} />
                ) : undefined
              }
            />
          ) : (
            <Surface label={r.title}>
              <Rows>
                {listed.map((repo) => (
                  <RepoRow
                    key={repo.fullName}
                    repo={repo}
                    onChanged={resource.reload}
                    current={wide && repo.fullName === chosen?.fullName}
                    onPick={
                      wide && enabled.length > 1
                        ? () => setParams({ repo: repo.fullName }, { replace: true })
                        : undefined
                    }
                  />
                ))}
              </Rows>
            </Surface>
          )
        ) : resource.error ? null : (
          // Only while the first read is on its way: one that ended in an error says so above.
          <Surface label={r.title}>
            <Quiet>{r.loading}</Quiet>
          </Surface>
        )}
      </Pane>
      {enabled.length > 0 ? (
        <Pane>
          {shown.map((repo) => (
            <RepoSettings
              key={repo.fullName}
              repo={repo}
              agents={data?.agents ?? []}
              onChanged={resource.reload}
            />
          ))}
        </Pane>
      ) : null}
    </Workbench>
  )
}
