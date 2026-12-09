/** Compute: machines, their load and the jobs on them, for the panel and the chip. Browser-safe. */
import { actionRef } from '@/sdk/solid'

/** A chart point: `[epoch seconds, cpu %, ram %, gpu %, vram %]`; GPU fields are null without a GPU. */
export type Point = [number, number, number, number | null, number | null]

export type Window = '15m' | '1h' | '24h'

export type Disk = { path: string; size: number; free: number }

export type Machine = {
  id: string
  name: string
  kind: 'local' | 'ssh' | 'runpod'
  /** `live`: sampled every 5 s; `idle`: sampled every few minutes while nobody watches; `offline`: unreachable. */
  status: 'live' | 'idle' | 'offline' | 'starting'
  /** Why it is offline, in a few words. */
  problem?: string
  /** When the newest reading was taken (ms). */
  at?: number
  cores?: number
  memTotal?: number
  gpu?: { name: string; memTotal: number; temp: number; power: number }
  disks: Disk[]
  /** Who holds the GPU lock (mike-pc's `.gpu.lock`), when it is held. */
  gpuLock?: string
  /** For the window asked: at most 180 points. */
  points: Point[]
}

export type Job = {
  /** `<host>:<unit or pod id>` */
  id: string
  name: string
  host: string
  state: 'running' | 'starting' | 'stopped' | 'done' | 'failed'
  startedAt: number
  endedAt?: number
  /** What it costs while running; 0 on own hardware. */
  usdPerHour: number
  /** What it cost so far, when the lane books it (RunPod's ledger, SuperEngineer's sandbox records). */
  usd?: number
  /** Its command line or recipe, credentials scrubbed. */
  detail?: string
  /** Holds the machine's GPU lock, or rents a GPU. */
  gpu?: boolean | string
  /** RunPod's protected pods (`frontier-gpu-*`): shown, never touched. */
  protected?: boolean
}

export type Spend = {
  /** RunPod's account balance, from its API. */
  balance?: number
  /** The spend guard's numbers (`infra/runpod/spend-guard.json`). */
  floor?: number
  cap?: number
  /** Booked in the RunPod ledger over its life, and today (local day), running pods' accrual included. */
  booked: number
  today: number
  /** What runs now costs an hour, every lane. */
  perHour: number
  problem?: string
}

export type Snapshot = {
  machines: Machine[]
  jobs: Job[]
  spend: Spend
  /** When the collector last wrote (ms); old means no instance is collecting. */
  at: number
  /** The instance that collects, by its home. */
  collector?: string
}

/**
 * `{ window }` from the open panel: everything, with chart points, and the collector samples every 5 s while it is
 * asked. `null` from the chip: machines and jobs without points, and nobody is marked as watching.
 */
export const SnapshotAction = actionRef<{ window: Window } | null, Snapshot>('compute', 'snapshot')
