/**
 * Compute: the machines jobs run on and the jobs on them, for every project on this machine. One instance collects
 * (whichever holds the state file's lease) and the others read what it wrote; it samples every 5 s while an open panel
 * asks, through one long-lived `bash -s` per machine (over one ssh connection for a remote one), and every 5 minutes
 * otherwise. RunPod's API is asked every minute while watched, every 5 otherwise. Read-only: it starts and stops
 * nothing but its own samplers.
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { mkdir, readdir, readFile, rename, stat, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { defineExtension } from '@earendil-works/pi-durable'
import { ledgerSpend, parseJobs, parseSample, point, Ring } from './parse.ts'
import type { LedgerRecord } from './parse.ts'
import type { Sample } from './parse.ts'
import type { Job, Machine, Point, Snapshot, Spend, Window } from './refs.ts'
import { secret } from './secret.ts'

const KEY = 'RUNPOD_API_KEY'
const SECOND = 1000
const MINUTE = 60 * SECOND
/** Sampling while someone watches, and while nobody does. */
const LIVE = 5 * SECOND
const IDLE = 5 * MINUTE
/** A page that asked within this long still watches. */
const WATCHED = 20 * SECOND
/** A collector that has not written for this long is gone, and another instance takes over. */
const LEASE = 30 * SECOND
/** RunPod while watched, and while not. */
const RUNPOD_LIVE = MINUTE
const RUNPOD_IDLE = 5 * MINUTE
const SANDBOXES_EVERY = 30 * SECOND
const DAY = 24 * 60 * MINUTE

export const secrets = [
  {
    name: KEY,
    description: 'Runpod API key, for pods, their load and the balance in the Compute panel',
    url: 'https://www.runpod.io/console/user/settings',
  },
]

type Host = {
  userHome: string
  home: string
  onOpen(run: (opened: { defer(cleanup: () => unknown): void }) => Promise<void>): void
}

/** One machine to sample: this one without `ssh`, otherwise over ssh (a `Host` in `~/.ssh/config`). */
export type HostConfig = {
  id: string
  name: string
  ssh?: string
  /** The remote command that runs a bash reading stdin (mike-pc's login shell is PowerShell, so it names WSL). */
  command?: string
  /** systemd user units that are jobs, a glob (`pc-job-*`), and the prefix to drop from their names. */
  jobs?: string
  jobPrefix?: string
  /** Keep only units made by `systemd-run`. */
  transientOnly?: boolean
  /** A flock file whose holder is named in the file beside it with `.holder` for `.lock`. */
  lock?: string
  disks?: string[]
}

export type Config = {
  hosts: HostConfig[]
  /** RunPod ledger folders (`scripts/runpod.py`), for job names and booked spend. */
  runpodLedgers: string[]
  /** The spend guard file with the owner's floor and cap. */
  spendGuard?: string
  /** SuperEngineer's sandbox record folders: Modal sandboxes with their rate. */
  sandboxes: string[]
}

const DEFAULT: Config = {
  hosts: [{ id: 'local', name: 'this machine', disks: ['/'] }],
  runpodLedgers: [],
  sandboxes: [],
}

const SAFE = /^[\w./~*+:@][\w./~*+:@-]*$/

/** An expected, harmless failure (a file not there yet, one caught mid-write); anything else reaches the log once. */
const seen = new Set<string>()
function skipped(error: unknown) {
  if ((error as { code?: string } | null)?.code === 'ENOENT' || error instanceof SyntaxError) return
  const message = error instanceof Error ? error.message : String(error)
  if (seen.has(message)) return
  seen.add(message)
  console.warn(`compute: ${message}`)
}

/** The `compute` key of `~/.ultimate/settings.json`; anything that could reach a command line must be plain. */
export function config(userHome: string): Config {
  let raw: Partial<Config> | undefined
  try {
    raw = (
      JSON.parse(readFileSync(join(userHome, '.ultimate/settings.json'), 'utf8')) as {
        compute?: Partial<Config>
      }
    ).compute
  } catch (error) {
    skipped(error)
    return DEFAULT
  }
  if (!raw) return DEFAULT
  const path = (value: string) => (value.startsWith('~/') ? join(userHome, value.slice(2)) : value)
  const strings = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((each): each is string => typeof each === 'string').map(path)
      : []
  const hosts = (Array.isArray(raw.hosts) ? raw.hosts : DEFAULT.hosts).filter(
    (each): each is HostConfig =>
      typeof each?.id === 'string' &&
      SAFE.test(each.id) &&
      typeof each.name === 'string' &&
      [each.ssh, each.jobs, each.jobPrefix, each.lock, ...(each.disks ?? [])].every(
        (value) => value === undefined || SAFE.test(value),
      ) &&
      (each.command === undefined || /^[\w./][\w ./-]*$/.test(each.command)),
  )
  return {
    hosts,
    runpodLedgers: strings(raw.runpodLedgers),
    ...(typeof raw.spendGuard === 'string' ? { spendGuard: path(raw.spendGuard) } : {}),
    sandboxes: strings(raw.sandboxes),
  }
}

function runtimeDir() {
  const dir = process.env.XDG_RUNTIME_DIR
  // /tmp would be a shared, predictable path for a file other users could plant: no collector without a private dir.
  if (!dir) throw new Error('XDG_RUNTIME_DIR is not set: compute keeps its state there')
  return dir
}
/** Rewritten every 5 s while watched: on tmpfs, not the disk. */
const statePath = () => join(runtimeDir(), 'ultimate-compute.json')
/** Touched by every page that watches; its time is all it says. */
const wantPath = () => join(runtimeDir(), 'ultimate-compute.want')
/** The day's minute averages, kept across restarts. */
const historyPath = (userHome: string) => join(userHome, '.ultimate/compute-history.json')

/** What the collector writes: the machines with their rings, the jobs and the spend. */
type State = {
  at: number
  collector: string
  machines: (Omit<Machine, 'points'> & { fine: Point[]; minutes: Point[] })[]
  jobs: Job[]
  spend: Spend
}

async function readState(): Promise<State | undefined> {
  try {
    return JSON.parse(await readFile(statePath(), 'utf8')) as State
  } catch (error) {
    // No collector has written since boot, or a reader raced a rename: nothing known yet.
    skipped(error)
    return undefined
  }
}

async function atomic(path: string, text: string) {
  const temporary = `${path}.${process.pid}.tmp`
  await writeFile(temporary, text, { mode: 0o600 })
  await rename(temporary, path)
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** The variables the sampler reads, as its script's first line. */
export function header(host: HostConfig, interval: number, once: boolean) {
  return `IV=${Math.round(interval / SECOND)} ONCE=${once ? 1 : 0} JOBS=${quote(host.jobs ?? '')} LOCK=${quote(host.lock ?? '')} DISKS=${quote((host.disks ?? ['/']).join(' '))}\n`
}

const script = readFileSync(join(import.meta.dirname, 'sampler.sh'), 'utf8')

function command(host: HostConfig): [string, string[]] {
  if (!host.ssh) return ['bash', ['-s']]
  return [
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ServerAliveInterval=15',
      '-o',
      'ServerAliveCountMax=2',
      host.ssh,
      host.command ?? 'bash -s',
    ],
  ]
}

/** What one machine's sampler said last. */
type Reading = { sample?: Sample; jobs?: Job[]; lock?: string; problem?: string; at?: number }

/**
 * One machine's sampler. `live(true)` keeps one process running that prints a sample every 5 s; `live(false)` ends it,
 * and `once()` runs a short one for a single sample. A process that fails waits before the next try, longer each time
 * (30 s doubling to 5 minutes), so an asleep PC costs one failed connection now and then.
 */
class Sampler {
  reading: Reading = {}
  ring: Ring
  private child?: ChildProcess
  private retryAt = 0
  private wait = 30 * SECOND
  private running = false
  /** Set once its collector closes (a reload or unload): it never spawns again. */
  private closed = false

  readonly host: HostConfig

  constructor(host: HostConfig, minutes: Point[], fine: Point[]) {
    this.host = host
    // The saved hour is already in the saved minutes: restore it as is, never push it through again.
    this.ring = Ring.restore(minutes, fine)
  }

  live(on: boolean) {
    if (!on) return this.stop()
    if (this.closed || this.child || Date.now() < this.retryAt) return
    this.child = this.start(false)
  }

  async once() {
    if (this.closed || this.child || this.running || Date.now() < this.retryAt) return
    this.running = true
    try {
      await new Promise<void>((done) => {
        const child = this.start(true)
        this.short = child
        child.once('close', () => {
          if (this.short === child) this.short = undefined
          done()
        })
        setTimeout(() => child.kill(), 30 * SECOND).unref()
      })
    } finally {
      this.running = false
    }
  }

  private short?: ChildProcess

  stop() {
    const child = this.child
    this.child = undefined
    child?.kill()
  }

  close() {
    this.closed = true
    this.stop()
    this.short?.kill()
  }

  private start(once: boolean): ChildProcess {
    const [program, args] = command(this.host)
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let block: string[] | undefined
    let lock: string | undefined
    let errors = ''
    let got = false
    child.stdin!.on('error', () => {})
    child.stdin!.write(header(this.host, LIVE, once) + script)
    if (once) child.stdin!.end()
    child.stderr!.on('data', (chunk: Buffer) => {
      errors = (errors + chunk.toString()).slice(-400)
    })
    createInterface({ input: child.stdout! }).on('line', (raw) => {
      const line = raw.replace(/\r$/, '')
      if (block) {
        if (line === 'JE') {
          this.reading.jobs = parseJobs(
            block,
            {
              host: this.host.id,
              prefix: this.host.jobPrefix,
              transientOnly: this.host.transientOnly,
              holder: lock,
            },
            Date.now(),
          )
          block = undefined
        } else block.push(line)
      } else if (line.startsWith('S ')) {
        const sample = parseSample(line)
        if (sample) {
          got = true
          this.wait = 30 * SECOND
          this.reading = { ...this.reading, sample, at: Date.now(), problem: undefined }
          this.ring.push(point(sample))
        }
      } else if (line.startsWith('L ')) {
        const holder = line.slice(2).trim()
        lock = holder
        this.reading.lock =
          holder === '-' ? undefined : holder.replaceAll('_', ' ').replaceAll(';', ' · ').trim()
      } else if (line === 'JB') block = []
    })
    child.once('close', (code) => {
      // Ended by stop() or close(): nobody watches any more, which is no failure.
      if (!once && this.child !== child) return
      if (this.child === child) this.child = undefined
      if (!got || (!once && code !== null)) {
        this.retryAt = Date.now() + this.wait
        this.wait = Math.min(this.wait * 2, IDLE)
        if (!got) this.reading.problem = exitProblem(code, errors)
      }
    })
    child.once('error', (error) => {
      this.reading.problem = error.message
    })
    return child
  }
}

/** A failed sampler's exit in a few words: ssh says 255 when it cannot reach the host. */
export function exitProblem(code: number | null, stderr: string) {
  const line = stderr
    .split('\n')
    .map((each) => each.trim())
    .find(Boolean)
  if (code === 255 && /refused|timed out|No route|Could not resolve/i.test(stderr))
    return 'unreachable (asleep or offline?)'
  if (code === 255) return `ssh failed${line ? `: ${line.slice(0, 100)}` : ''}`
  return line ? line.slice(0, 120) : `sampler exited ${code ?? 'on a signal'}`
}

type Pod = {
  id: string
  name: string
  desiredStatus: string
  costPerHr: number
  lastStartedAt?: string
  machine?: { gpuDisplayName?: string }
  runtime?: {
    uptimeInSeconds?: number
    gpus?: { gpuUtilPercent?: number; memoryUtilPercent?: number }[]
    container?: { cpuPercent?: number; memoryPercent?: number }
  }
}

const PODS =
  '{ myself { clientBalance currentSpendPerHr pods { id name desiredStatus costPerHr lastStartedAt machine { gpuDisplayName } runtime { uptimeInSeconds gpus { gpuUtilPercent memoryUtilPercent } container { cpuPercent memoryPercent } } } } }'

/** The account through RunPod's GraphQL API (api.runpod.io resolves here; rest.runpod.io does not). Reads only. */
async function runpod(
  userHome: string,
): Promise<{ balance: number; perHour: number; pods: Pod[] } | { problem: string } | undefined> {
  const token = await secret(userHome, KEY)
  if (!token) return undefined
  try {
    const response = await fetch('https://api.runpod.io/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ query: PODS }),
      signal: AbortSignal.timeout(15 * SECOND),
    })
    if (!response.ok) return { problem: `Runpod ${response.status}` }
    const body = (await response.json()) as {
      data?: { myself?: { clientBalance: number; currentSpendPerHr: number; pods: Pod[] } }
      errors?: { message: string }[]
    }
    const me = body.data?.myself
    if (!me)
      return { problem: body.errors?.[0]?.message.slice(0, 120) ?? 'Runpod answered without data' }
    return { balance: me.clientBalance, perHour: me.currentSpendPerHr, pods: me.pods }
  } catch (error) {
    return { problem: error instanceof Error ? error.message.slice(0, 120) : String(error) }
  }
}

async function ledger(dirs: string[]): Promise<Map<string, LedgerRecord>> {
  const records = new Map<string, LedgerRecord>()
  for (const dir of dirs) {
    let names: string[]
    try {
      names = await readdir(dir)
    } catch (error) {
      // A configured folder that is not there on this machine.
      skipped(error)
      continue
    }
    for (const name of names.filter((each) => each.endsWith('.json'))) {
      try {
        const record = JSON.parse(await readFile(join(dir, name), 'utf8')) as LedgerRecord & {
          schema?: string
        }
        if (record.schema === 'ss.runpod-ledger/1' && record.pod) records.set(record.pod, record)
      } catch (error) {
        // A record caught mid-write (runpod.py renames atomically, so rare): the next read has it.
        skipped(error)
      }
    }
  }
  return records
}

type SandboxRecord = {
  id: string
  provider: string
  project?: string
  spec?: { template?: string; cpu?: number; memoryGiB?: number; gpu?: string }
  ratePerS: number
  started: number
  stopped?: number
  stopReason?: string
  pending?: string
  tags?: Record<string, string>
}

/** SuperEngineer's sandboxes that ran in the last day, as jobs on their provider (Modal). */
async function sandboxes(dirs: string[], now: number): Promise<Job[]> {
  const jobs: Job[] = []
  for (const dir of dirs) {
    let names: string[]
    try {
      names = (await readdir(dir)).filter((each) => /^sbx-[\w-]+\.json$/.test(each))
    } catch (error) {
      // A configured folder that is not there on this machine.
      skipped(error)
      continue
    }
    for (const name of names) {
      try {
        // A record is rewritten when its sandbox stops, and a sandbox lives at most its lifetime: an old file is done.
        if (now - (await stat(join(dir, name))).mtimeMs > DAY) continue
        const record = JSON.parse(await readFile(join(dir, name), 'utf8')) as SandboxRecord
        const end = record.stopped ?? now
        if (record.stopped && now - record.stopped > DAY) continue
        const spec = record.spec ?? {}
        jobs.push({
          id: `${record.provider}:${record.id}`,
          name: `${spec.template ?? 'sandbox'} ${record.tags?.['se-job-job'] ?? record.id}`,
          host: record.provider,
          state: record.pending ? 'starting' : record.stopped ? 'done' : 'running',
          startedAt: record.started,
          ...(record.stopped ? { endedAt: record.stopped } : {}),
          usdPerHour: record.stopped ? 0 : record.ratePerS * 3600,
          usd: (record.ratePerS * Math.max(0, end - record.started)) / SECOND,
          detail: [
            `${spec.cpu ?? '?'} cores`,
            `${spec.memoryGiB ?? '?'} GiB`,
            spec.gpu,
            record.stopReason,
          ]
            .filter(Boolean)
            .join(' · '),
          ...(spec.gpu ? { gpu: spec.gpu } : {}),
        })
      } catch (error) {
        // A record caught mid-write (runpod.py renames atomically, so rare): the next read has it.
        skipped(error)
      }
    }
  }
  return jobs
}

const PROTECTED = /^frontier-gpu-/

/**
 * The collector: one per machine. Every instance ticks every 5 s; the one holding the lease samples and writes, and
 * the others only check that it still does.
 */
class Collector {
  samplers = new Map<string, Sampler>()
  pods = new Map<string, Ring>()
  podMachines: State['machines'] = []
  podJobs: Job[] = []
  sandboxJobs: Job[] = []
  spend: Spend = { booked: 0, today: 0, perHour: 0 }
  private runpodAt = 0
  private sandboxesAt = 0
  private onceAt = 0
  private historyAt = 0
  private mine = false

  private readonly host: Host

  constructor(host: Host) {
    this.host = host
  }

  async tick() {
    runtimeDir()
    const now = Date.now()
    const state = await readState()
    const free = !state || state.collector === this.host.home || now - state.at > LEASE
    if (!free) {
      if (this.mine) this.release()
      return
    }
    if (this.closed) return
    if (!this.mine) await this.adopt(state)
    this.mine = true
    const settings = config(this.host.userHome)
    let watched = false
    try {
      watched = now - (await stat(wantPath())).mtimeMs < WATCHED
    } catch (error) {
      // No page has asked since boot (the file is on tmpfs).
      skipped(error)
    }
    // A reload or unload closed this collector while it awaited: it must not spawn a sampler nobody would end.
    if (this.closed) return
    for (const id of this.samplers.keys()) {
      if (!settings.hosts.some((each) => each.id === id)) {
        this.samplers.get(id)!.close()
        this.samplers.delete(id)
      }
    }
    for (const each of settings.hosts) {
      let sampler = this.samplers.get(each.id)
      if (!sampler || JSON.stringify(sampler.host) !== JSON.stringify(each)) {
        sampler?.close()
        const saved = state?.machines.find((machine) => machine.id === each.id)
        sampler = new Sampler(
          each,
          saved?.minutes.length ? saved.minutes : (this.history[each.id] ?? []),
          saved?.fine ?? [],
        )
        this.samplers.set(each.id, sampler)
      }
      sampler.live(watched)
    }
    if (!watched && now - this.onceAt >= IDLE) {
      this.onceAt = now
      for (const sampler of this.samplers.values())
        sampler.once().catch((error: unknown) => (sampler.reading.problem = String(error)))
    }
    if (now - this.runpodAt >= (watched ? RUNPOD_LIVE : RUNPOD_IDLE)) {
      this.runpodAt = now
      await this.runpod(settings, now)
    }
    if (now - this.sandboxesAt >= (watched ? SANDBOXES_EVERY : IDLE)) {
      this.sandboxesAt = now
      this.sandboxJobs = await sandboxes(settings.sandboxes, now)
    }
    if (this.closed) return
    await this.write(settings, watched, now)
  }

  /** Takes over: the day's averages from the history file, the pods' rings from the last collector's state. */
  private async adopt(state: State | undefined) {
    try {
      this.history = JSON.parse(await readFile(historyPath(this.host.userHome), 'utf8')) as Record<
        string,
        Point[]
      >
    } catch (error) {
      // First run on this machine: no history yet.
      skipped(error)
    }
    this.podMachines = state?.machines.filter((machine) => machine.kind === 'runpod') ?? []
    for (const machine of this.podMachines) {
      const ring = new Ring(machine.minutes)
      ring.fine = machine.fine
      this.pods.set(machine.id, ring)
    }
    this.podJobs = state?.jobs.filter((job) => job.host === 'runpod') ?? []
  }

  private history: Record<string, Point[]> = {}

  /** Another instance holds the lease: end the samplers; this one may collect again later. */
  release() {
    this.mine = false
    for (const sampler of this.samplers.values()) sampler.close()
    this.samplers.clear()
  }

  private closed = false

  /** The facet is reloading or unloading: end everything, and never start again (a tick may still be awaiting). */
  close() {
    this.closed = true
    this.release()
  }

  private async runpod(settings: Config, now: number) {
    const [account, records, guard] = await Promise.all([
      runpod(this.host.userHome),
      ledger(settings.runpodLedgers),
      settings.spendGuard
        ? readFile(settings.spendGuard, 'utf8')
            .then(
              (text) =>
                JSON.parse(text) as { balance_floor_usd?: number; lifetime_cap_usd?: number },
            )
            .catch((error: unknown) => {
              skipped(error)
              return undefined
            })
        : undefined,
    ])
    const { booked, today } = ledgerSpend(records.values(), now)
    this.spend = {
      booked,
      today,
      perHour: 0,
      ...(guard?.balance_floor_usd !== undefined ? { floor: guard.balance_floor_usd } : {}),
      ...(guard?.lifetime_cap_usd !== undefined ? { cap: guard.lifetime_cap_usd } : {}),
    }
    if (!account) return
    if ('problem' in account) {
      this.spend.problem = account.problem
      return
    }
    this.spend.balance = account.balance
    this.spend.perHour = account.perHour
    this.podJobs = []
    this.podMachines = []
    for (const pod of account.pods) {
      const running = pod.desiredStatus === 'RUNNING'
      const record = records.get(pod.id)
      const uptime = pod.runtime?.uptimeInSeconds ?? 0
      const started =
        running && uptime
          ? now - uptime * SECOND
          : pod.lastStartedAt
            ? Date.parse(pod.lastStartedAt)
            : now
      const gpu = pod.machine?.gpuDisplayName
      this.podJobs.push({
        id: `runpod:${pod.id}`,
        name: record?.job ?? pod.name,
        host: 'runpod',
        state: running
          ? pod.runtime
            ? 'running'
            : 'starting'
          : pod.desiredStatus === 'EXITED'
            ? 'stopped'
            : 'done',
        startedAt: started,
        usdPerHour: running ? pod.costPerHr : 0,
        usd: running
          ? (pod.costPerHr * (now - started)) / 3600 / SECOND
          : (record?.estimated_usd ?? undefined),
        detail: [pod.name, record?.recipe && `recipe ${record.recipe}`].filter(Boolean).join(' · '),
        ...(gpu ? { gpu } : {}),
        ...(PROTECTED.test(pod.name) ? { protected: true } : {}),
      })
      if (!running || !pod.runtime) continue
      const ring = this.pods.get(pod.id) ?? new Ring()
      this.pods.set(pod.id, ring)
      const gpus = pod.runtime.gpus ?? []
      const mean = (values: (number | undefined)[]) =>
        values.length
          ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) / values.length
          : null
      ring.push([
        Math.round(now / SECOND),
        pod.runtime.container?.cpuPercent ?? 0,
        pod.runtime.container?.memoryPercent ?? 0,
        mean(gpus.map((each) => each.gpuUtilPercent)),
        mean(gpus.map((each) => each.memoryUtilPercent)),
      ])
      this.podMachines.push({
        id: pod.id,
        name: pod.name,
        kind: 'runpod',
        status: 'live',
        at: now,
        disks: [],
        ...(gpu ? { gpu: { name: gpu, memTotal: 0, temp: 0, power: 0 } } : {}),
        fine: ring.fine,
        minutes: ring.minutes,
      })
    }
    for (const id of this.pods.keys())
      if (!this.podMachines.some((each) => each.id === id)) this.pods.delete(id)
  }

  private async write(settings: Config, watched: boolean, now: number) {
    const machines: State['machines'] = settings.hosts.map((each) => {
      const sampler = this.samplers.get(each.id)!
      const { sample, problem, lock, at } = sampler.reading
      const stale = !at || now - at > (watched ? 3 * LIVE : IDLE + MINUTE)
      return {
        id: each.id,
        name: each.name,
        kind: each.ssh ? 'ssh' : 'local',
        status:
          problem && stale ? 'offline' : !at ? 'starting' : watched && !stale ? 'live' : 'idle',
        ...(problem && stale ? { problem } : {}),
        ...(at ? { at } : {}),
        ...(sample
          ? {
              cores: sample.cores,
              memTotal: sample.memTotal,
              ...(sample.gpu
                ? {
                    gpu: {
                      name: sample.gpu.name,
                      memTotal: sample.gpu.memTotal,
                      temp: sample.gpu.temp,
                      power: sample.gpu.power,
                    },
                  }
                : {}),
            }
          : {}),
        disks: sample?.disks ?? [],
        ...(lock ? { gpuLock: lock } : {}),
        fine: sampler.ring.fine,
        minutes: sampler.ring.minutes,
      }
    })
    const hostJobs = [...this.samplers.values()].flatMap((sampler) => sampler.reading.jobs ?? [])
    const jobs = [...hostJobs, ...this.podJobs, ...this.sandboxJobs]
    const perHour =
      this.spend.perHour + this.sandboxJobs.reduce((sum, job) => sum + job.usdPerHour, 0)
    const state: State = {
      at: now,
      collector: this.host.home,
      machines: [...machines, ...this.podMachines],
      jobs,
      spend: { ...this.spend, perHour },
    }
    await atomic(statePath(), JSON.stringify(state))
    if (now - this.historyAt >= IDLE) {
      this.historyAt = now
      await mkdir(join(this.host.userHome, '.ultimate'), { recursive: true })
      await atomic(
        historyPath(this.host.userHome),
        JSON.stringify(Object.fromEntries(machines.map((each) => [each.id, each.minutes]))),
      )
    }
  }
}

const WINDOWS = new Set<Window>(['15m', '1h', '24h'])

export async function snapshot(args: unknown): Promise<Snapshot> {
  const window = (args as { window?: unknown } | null)?.window
  const asked =
    typeof window === 'string' && WINDOWS.has(window as Window) ? (window as Window) : undefined
  if (asked) {
    const now = new Date()
    await utimes(wantPath(), now, now).catch(() => writeFile(wantPath(), '', { mode: 0o600 }))
  }
  const state = await readState()
  if (!state) return { machines: [], jobs: [], spend: { booked: 0, today: 0, perHour: 0 }, at: 0 }
  const now = Date.now()
  return {
    at: state.at,
    collector: state.collector,
    jobs: state.jobs,
    spend: state.spend,
    machines: state.machines.map(({ fine, minutes, ...machine }) => {
      if (!asked) return { ...machine, points: [] }
      const ring = new Ring(minutes)
      ring.fine = fine
      return { ...machine, points: ring.window(asked, now) }
    }),
  }
}

export const actions = { snapshot }

export default function compute(host: Host) {
  host.onOpen(async (opened) => {
    const collector = new Collector(host)
    let busy = false
    const tick = () => {
      if (busy) return
      busy = true
      void collector
        .tick()
        // The state file or a source failed: it is logged once, and the next tick tries again.
        .catch(skipped)
        .finally(() => {
          busy = false
        })
    }
    tick()
    const timer = setInterval(tick, LIVE)
    opened.defer(() => {
      clearInterval(timer)
      collector.close()
    })
  })
  return defineExtension({ name: 'compute' })
}
