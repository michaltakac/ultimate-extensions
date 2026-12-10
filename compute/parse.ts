/**
 * Pure parts of the collector: the sampler's lines into readings, the sample ring and its windows. No I/O, so the
 * tests run them on captured output.
 */
import type { Disk, Job, Point, Window } from './refs.ts'

export type Sample = {
  at: number
  cpu: number
  cores: number
  memTotal: number
  memUsed: number
  gpu?: {
    name: string
    util: number
    memUsed: number
    memTotal: number
    temp: number
    power: number
  }
  disks: Disk[]
}

const num = (text: string | undefined) => {
  const value = Number(text)
  return text !== undefined && text.trim() !== '' && Number.isFinite(value) ? value : undefined
}

/** `S <epoch> <cpu‰> <cores> <memTotalKB> <memAvailKB> | <nvidia-smi csv> | <path size avail>;…` */
export function parseSample(line: string): Sample | undefined {
  const [head = '', gpuPart = '', diskPart = ''] = line.slice(2).split('|')
  const [at, cpu, cores, total, available] = head.trim().split(/\s+/).map(num)
  if (
    at === undefined ||
    cpu === undefined ||
    cores === undefined ||
    !total ||
    available === undefined
  )
    return undefined
  const sample: Sample = {
    at: at * 1000,
    cpu: Math.min(100, Math.max(0, cpu / 10)),
    cores,
    memTotal: total * 1024,
    memUsed: (total - available) * 1024,
    disks: [],
  }
  const fields = gpuPart.split(',').map((field) => field.trim())
  const [util, memUsed, memTotal, temp, power] = fields.slice(1).map(num)
  if (fields[0] && util !== undefined && memUsed !== undefined && memTotal) {
    sample.gpu = {
      name: fields[0].replace(/^NVIDIA (GeForce )?/, ''),
      util,
      memUsed: memUsed * 2 ** 20,
      memTotal: memTotal * 2 ** 20,
      temp: temp ?? 0,
      power: power ?? 0,
    }
  }
  for (const entry of diskPart.split(';')) {
    const [path, size, avail] = entry.trim().split(/\s+/)
    const bytes = num(size)
    const free = num(avail)
    if (path && bytes && free !== undefined) sample.disks.push({ path, size: bytes, free })
  }
  return sample
}

/** Words that may carry a credential in a unit's command line; their value never leaves the server. */
const SECRETISH =
  /((?:key|token|secret|password|passwd|auth\w*|bearer|basic)[\w-]*[=: ]+(?:(?:bearer|basic|token)\s+)?)("[^"]*"|'[^']*'|\S+)/gi
/** `scheme://user:password@host`: the password goes. */
const URL_CREDENTIAL = /(:\/\/[^/\s:@]+:)[^/\s]*@/g

export const scrub = (text: string) =>
  text.replace(SECRETISH, '$1…').replace(URL_CREDENTIAL, '$1…@')

const DAY = 86_400_000

/**
 * Whether a job holds the GPU lock, from mike-pc's holder line (`job_NAME_since_TIME_(shared_6.0G)`, one per `;`):
 * the mode when the holder names it ("GPU shared 6.0G", "GPU exclusive"), else just that it holds it.
 */
function gpuMode(holder: string | undefined, name: string): { gpu?: true | string } {
  const line = holder?.split(';').find((each) => each.startsWith(`job_${name}_since_`))
  if (!line) return {}
  const mode = /_\((shared_[\d.]+G|exclusive)\)$/.exec(line)?.[1]
  return { gpu: mode ? `GPU ${mode.replace('_', ' ')}` : true }
}

/**
 * The `systemctl --user show` blocks between `JB` and `JE` as jobs: units that run now, or ended in the last day.
 * `transientOnly` keeps units made by `systemd-run` (the dev server's long jobs), not installed services and timers.
 */
export function parseJobs(
  block: string[],
  where: { host: string; prefix?: string; transientOnly?: boolean; holder?: string },
  now: number,
): Job[] {
  const jobs: Job[] = []
  let unit: Record<string, string> = {}
  const flush = () => {
    const id = unit.Id
    if (id && (!where.transientOnly || unit.FragmentPath?.includes('/transient/'))) {
      const started = num(unit.ExecMainStartTimestamp?.replace('@', ''))
      const ended = num(unit.ExecMainExitTimestamp?.replace('@', ''))
      const running =
        unit.ActiveState === 'active' ||
        unit.ActiveState === 'activating' ||
        unit.ActiveState === 'deactivating'
      const name = id.replace(/\.service$/, '').replace(where.prefix ?? '', '')
      const state: Job['state'] = running
        ? 'running'
        : unit.ActiveState === 'failed' || (unit.Result && unit.Result !== 'success')
          ? 'failed'
          : 'done'
      if (started && (running || (ended && now - ended * 1000 < DAY))) {
        jobs.push({
          id: `${where.host}:${id}`,
          name,
          host: where.host,
          state,
          startedAt: started * 1000,
          ...(running || !ended ? {} : { endedAt: ended * 1000 }),
          usdPerHour: 0,
          detail: scrub((unit.Description ?? '').replace(/^\[systemd-run\] /, '')).slice(0, 300),
          ...gpuMode(where.holder, name),
        })
      }
    }
    unit = {}
  }
  for (const line of block) {
    if (!line.trim()) flush()
    else {
      const at = line.indexOf('=')
      if (at > 0) unit[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  flush()
  return jobs
}

/** A sample as a chart point: percentages, with GPU fields null on a machine without one. */
export function point(sample: Sample): Point {
  return [
    Math.round(sample.at / 1000),
    round(sample.cpu),
    round((100 * sample.memUsed) / sample.memTotal),
    sample.gpu ? round(sample.gpu.util) : null,
    sample.gpu ? round((100 * sample.gpu.memUsed) / sample.gpu.memTotal) : null,
  ]
}

const round = (value: number) => Math.round(value * 10) / 10

/**
 * Samples for the charts: every one of the last hour, and one average a minute for a day. Fixed sizes, so a machine
 * costs the same however long it runs.
 */
export class Ring {
  fine: Point[] = []
  minutes: Point[] = []
  private bucket: Point[] = []

  constructor(minutes: Point[] = []) {
    // Sorted and one per minute: history written before 2026-12-09 had duplicated, out-of-order minutes.
    const byMinute = new Map(minutes.map((each) => [each[0], each]))
    this.minutes = [...byMinute.values()].toSorted((a, b) => a[0] - b[0]).slice(-MINUTES)
  }

  /** A ring as it was saved: its minutes and its hour, neither averaged again. */
  static restore(minutes: Point[], fine: Point[]) {
    const ring = new Ring(minutes)
    ring.fine = fine.slice()
    return ring
  }

  push(next: Point) {
    const last = this.fine.at(-1)
    if (last && next[0] <= last[0]) return
    this.fine.push(next)
    const cutoff = next[0] - 3600
    while (this.fine.length && this.fine[0][0] < cutoff) this.fine.shift()
    const minute = Math.floor(next[0] / 60)
    if (this.bucket.length && Math.floor(this.bucket[0][0] / 60) !== minute) {
      this.minutes.push(average(this.bucket, Math.floor(this.bucket[0][0] / 60) * 60))
      if (this.minutes.length > MINUTES) this.minutes.splice(0, this.minutes.length - MINUTES)
      this.bucket = []
    }
    this.bucket.push(next)
  }

  /** At most `POINTS` points covering the window, averaged into equal steps. */
  window(window: Window, now: number): Point[] {
    const span = SPAN[window]
    const from = Math.floor(now / 1000) - span
    const source =
      window === '24h'
        ? [...this.minutes, ...this.fine.filter((p) => p[0] > (this.minutes.at(-1)?.[0] ?? 0) + 59)]
        : this.fine
    const step = span / POINTS
    const out: Point[] = []
    let group: Point[] = []
    let slot = -1
    for (const each of source) {
      if (each[0] < from) continue
      const index = Math.floor((each[0] - from) / step)
      if (index !== slot && group.length) {
        out.push(average(group))
        group = []
      }
      slot = index
      group.push(each)
    }
    if (group.length) out.push(average(group))
    return out
  }
}

const MINUTES = 24 * 60
export const POINTS = 180
/** Each window's span in seconds; the panel draws with the same. */
export const SPAN: Record<Window, number> = { '15m': 900, '1h': 3600, '24h': 86_400 }

/** The mean of each field, at the mean time (or `at`, a minute's start). */
function average(
  points: Point[],
  at = Math.round(points.reduce((sum, each) => sum + each[0], 0) / points.length),
): Point {
  const field = (index: 1 | 2 | 3 | 4) => {
    const values = points
      .map((each) => each[index])
      .filter((value): value is number => value !== null)
    return values.length
      ? round(values.reduce((sum, value) => sum + value, 0) / values.length)
      : null
  }
  return [at, field(1) ?? 0, field(2) ?? 0, field(3), field(4)]
}

/** One `ss.runpod-ledger/1` record (`scripts/runpod.py`), the fields read here. */
export type LedgerRecord = {
  pod: string
  job?: string
  recipe?: string
  state: string
  estimated_usd?: number | null
  worst_case_usd?: number
  usd_per_hour?: number
  created_epoch?: number
  closed_utc?: string
}

const SECOND = 1000
const startOfDay = (now: number) => new Date(new Date(now).setHours(0, 0, 0, 0)).getTime()

/** Spend from the ledger: booked over its life, and today, with open pods accruing at their rate. */
export function ledgerSpend(records: Iterable<LedgerRecord>, now: number) {
  const today = startOfDay(now)
  let booked = 0
  let day = 0
  for (const record of records) {
    if (record.state === 'closed') {
      booked += record.estimated_usd ?? 0
      if (record.closed_utc && Date.parse(record.closed_utc) >= today)
        day += record.estimated_usd ?? 0
    } else if (record.created_epoch && record.usd_per_hour) {
      const accrued = (record.usd_per_hour * (now / SECOND - record.created_epoch)) / 3600
      booked += accrued
      day +=
        (record.usd_per_hour * (now - Math.max(today, record.created_epoch * SECOND))) /
        3600 /
        SECOND
    }
  }
  return { booked, today: day }
}
