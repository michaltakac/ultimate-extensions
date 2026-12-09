/** @jsxImportSource @solidjs/web */
import { Cpu } from '@lucide/solid'
import { createMemo, For, Show } from 'solid-js'
import { SegmentedControl, SegmentedControlItem } from '@/components/ui/segmented-control.solid.tsx'
import { StatusButton } from '@/components/ui/status-trigger.solid.tsx'
import {
  ROOT,
  cn,
  defineWebExtension,
  formatDuration,
  keepLast,
  openPanel,
  useAction,
  useExtensionUiState,
  useNow,
  usePageVisible,
} from '@/sdk/solid'
import { SnapshotAction } from './refs.ts'
import type { Disk, Job, Machine, Point, Snapshot, Window } from './refs.ts'

const money = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`)
const gib = (bytes: number) => `${Math.round(bytes / 2 ** 30)} GiB`
const pct = (value: number | null | undefined) =>
  value === null || value === undefined ? '–' : `${Math.round(value)}%`
const running = (job: Job) => job.state === 'running' || job.state === 'starting'
/** A disk this full gets amber; the dev volume and mike-pc's D: have run full before. */
const tight = (disk: Disk) => disk.free / disk.size < 0.1 || disk.free < 50 * 2 ** 30

function Sparkline(props: {
  points: Point[]
  field: 1 | 2 | 3 | 4
  span: number
  now: number
  class: string
}) {
  const path = createMemo(() => {
    const from = props.now / 1000 - props.span
    let d = ''
    let gap = true
    for (const each of props.points) {
      const value = each[props.field]
      if (value === null) {
        gap = true
        continue
      }
      const x = Math.max(0, ((each[0] - from) / props.span) * 100)
      d += `${gap ? 'M' : 'L'}${x.toFixed(2)} ${(100 - value).toFixed(1)}`
      gap = false
    }
    return d
  })
  return (
    <svg
      aria-hidden="true"
      class={cn('h-5 min-w-0 flex-1', props.class)}
      preserveAspectRatio="none"
      viewBox="0 0 100 100"
    >
      <line
        class="stroke-border/60"
        stroke-dasharray="2 3"
        vector-effect="non-scaling-stroke"
        x1="0"
        x2="100"
        y1="50"
        y2="50"
      />
      <path
        d={path()}
        fill="none"
        stroke="currentColor"
        stroke-linejoin="round"
        stroke-width="1.25"
        vector-effect="non-scaling-stroke"
      />
    </svg>
  )
}

const SPAN: Record<Window, number> = { '15m': 900, '1h': 3600, '24h': 86_400 }

function Metric(props: {
  label: string
  machine: Machine
  field: 1 | 2 | 3 | 4
  window: Window
  now: number
  class: string
  note?: string
}) {
  const last = () => props.machine.points.at(-1)?.[props.field]
  return (
    <div class="flex items-center gap-2" data-compute-metric={props.label}>
      <span class="w-9 shrink-0 text-muted-foreground">{props.label}</span>
      <Sparkline
        class={props.class}
        field={props.field}
        now={props.now}
        points={props.machine.points}
        span={SPAN[props.window]}
      />
      <span class="w-10 shrink-0 text-right tabular-nums text-foreground/90">{pct(last())}</span>
      <span class="w-16 shrink-0 truncate text-[10.5px] text-muted-foreground/70">
        {props.note}
      </span>
    </div>
  )
}

function MachineCard(props: { machine: Machine; window: Window; now: number; jobs: number }) {
  const m = () => props.machine
  const dot = () =>
    ({
      live: 'bg-success',
      idle: 'bg-muted-foreground/50',
      starting: 'bg-muted-foreground/30',
      offline: 'bg-error/70',
    })[m().status]
  const meta = () =>
    [
      m().cores && `${m().cores} cores`,
      m().memTotal && gib(m().memTotal!),
      m().gpu?.name,
      m().gpu?.temp ? `${Math.round(m().gpu!.temp)}°C` : undefined,
      m().gpu?.power ? `${Math.round(m().gpu!.power)} W` : undefined,
    ]
      .filter(Boolean)
      .join(' · ')
  const hasGpu = () => Boolean(m().gpu) || m().points.some((each) => each[3] !== null)
  return (
    <section
      class="rounded-md border border-border/70 px-2.5 py-2 font-mono text-[11px]"
      data-compute-machine={m().id}
    >
      <div class="flex items-center gap-2">
        <span class={cn('size-1.5 shrink-0 rounded-full', dot())} />
        <span class="text-[12px] text-foreground">{m().name}</span>
        <Show when={props.jobs > 0}>
          <span class="text-muted-foreground">{props.jobs} running</span>
        </Show>
        <span class="ml-auto text-muted-foreground/70">
          {m().status === 'offline'
            ? (m().problem ?? 'offline')
            : m().status === 'idle'
              ? 'every 5 min'
              : m().status === 'starting'
                ? 'connecting…'
                : m().kind === 'runpod'
                  ? 'every 1 min'
                  : 'live'}
        </span>
      </div>
      <Show when={meta()}>
        <p class="mt-0.5 truncate text-muted-foreground/80">{meta()}</p>
      </Show>
      <Show when={m().points.length > 0}>
        <div class="mt-1.5 flex flex-col gap-0.5">
          <Show when={hasGpu()}>
            <Metric
              class="text-brand"
              field={3}
              label="GPU"
              machine={m()}
              now={props.now}
              note={m().gpuLock ? 'locked' : undefined}
              window={props.window}
            />
            <Metric
              class="text-brand/60"
              field={4}
              label="VRAM"
              machine={m()}
              now={props.now}
              note={m().gpu?.memTotal ? gib(m().gpu!.memTotal) : undefined}
              window={props.window}
            />
          </Show>
          <Metric
            class="text-success"
            field={1}
            label="CPU"
            machine={m()}
            now={props.now}
            window={props.window}
          />
          <Metric
            class="text-success/60"
            field={2}
            label="RAM"
            machine={m()}
            now={props.now}
            window={props.window}
          />
        </div>
      </Show>
      <Show when={m().gpuLock}>
        <p class="mt-1 truncate text-muted-foreground/80" title={m().gpuLock}>
          GPU lock · {m().gpuLock}
        </p>
      </Show>
      <Show when={m().disks.length > 0}>
        <div class="mt-1.5 flex flex-col gap-0.5">
          <For each={m().disks} keyed={(disk) => disk.path}>
            {(disk) => (
              <div class="flex items-center gap-2" data-compute-disk={disk().path}>
                <span class="w-9 shrink-0 truncate text-muted-foreground" title={disk().path}>
                  {disk().path === '/' ? 'disk' : (disk().path.split('/').at(-1) ?? disk().path)}
                </span>
                <div class="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
                  <div
                    class={cn(
                      'h-full rounded-full',
                      tight(disk()) ? 'bg-warning' : 'bg-muted-foreground/40',
                    )}
                    style={{ width: `${(100 * (1 - disk().free / disk().size)).toFixed(1)}%` }}
                  />
                </div>
                <span
                  class={cn(
                    'w-[6.5rem] shrink-0 text-right tabular-nums',
                    tight(disk()) ? 'text-warning' : 'text-muted-foreground',
                  )}
                >
                  {gib(disk().free)} free
                </span>
              </div>
            )}
          </For>
        </div>
      </Show>
    </section>
  )
}

const STATE_DOT: Record<Job['state'], string> = {
  running: 'bg-success',
  starting: 'bg-success/50',
  stopped: 'bg-muted-foreground/50',
  done: 'bg-muted-foreground/30',
  failed: 'bg-error/80',
}

/** `lastAt`: when the collector wrote, so a running pod's cost so far keeps counting between its minute readings. */
function JobRow(props: { job: Job; now: number; lastAt: number; hosts: Map<string, string> }) {
  const j = () => props.job
  const elapsed = () => (j().endedAt ?? (running(j()) ? props.now : j().startedAt)) - j().startedAt
  const cost = () => {
    if (running(j()) && j().usdPerHour > 0) {
      const so =
        j().usd !== undefined
          ? j().usd! + (j().usdPerHour * Math.max(0, props.now - props.lastAt)) / 3_600_000
          : undefined
      return `${money(j().usdPerHour)}/h${so === undefined ? '' : ` · ${money(so)}`}`
    }
    return j().usd !== undefined && j().usd! > 0
      ? money(j().usd!)
      : j().usdPerHour === 0 && !j().usd
        ? '$0'
        : ''
  }
  return (
    <li class="rounded px-2 py-1 hover:bg-muted/50" data-compute-job={j().id} title={j().detail}>
      <div class="flex items-center gap-2 text-[12px]">
        <span class={cn('size-1.5 shrink-0 rounded-full', STATE_DOT[j().state])} />
        <span class="min-w-0 truncate text-foreground/90">{j().name}</span>
        <Show when={j().gpu}>
          <span class="shrink-0 rounded-sm border border-border/70 px-1 font-mono text-[10px] text-muted-foreground">
            {typeof j().gpu === 'string'
              ? (j().gpu as string).replace(/^NVIDIA (GeForce )?/, '')
              : 'GPU'}
          </span>
        </Show>
        <Show when={j().protected}>
          <span class="shrink-0 font-mono text-[10px] text-warning">protected</span>
        </Show>
        <span class="ml-auto shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
          {cost()}
        </span>
      </div>
      <div class="flex items-center gap-2 pl-3.5 font-mono text-[10.5px] text-muted-foreground/80">
        <span class="shrink-0">{props.hosts.get(j().host) ?? j().host}</span>
        <span class="shrink-0">
          {j().state === 'failed'
            ? 'failed after '
            : j().state === 'done'
              ? 'ran '
              : j().state === 'stopped'
                ? 'stopped · '
                : ''}
          {formatDuration(Math.max(0, elapsed()))}
        </span>
        <Show when={!running(j()) && j().endedAt}>
          <span class="shrink-0">· {formatDuration(props.now - j().endedAt!)} ago</span>
        </Show>
        <span class="min-w-0 truncate">{j().detail}</span>
      </div>
    </li>
  )
}

function Jobs(props: { snapshot: Snapshot; now: number }) {
  const hosts = createMemo(() => {
    const names = new Map(props.snapshot.machines.map((each) => [each.id, each.name]))
    names.set('runpod', 'RunPod')
    names.set('modal', 'Modal')
    return names
  })
  const sorted = createMemo(() =>
    props.snapshot.jobs.toSorted(
      (a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt) || a.id.localeCompare(b.id),
    ),
  )
  const live = () => sorted().filter(running)
  const recent = () => sorted().filter((job) => !running(job))
  const Row = (row: { job: Job }) => (
    <JobRow hosts={hosts()} job={row.job} lastAt={props.snapshot.at} now={props.now} />
  )
  return (
    <>
      <h3 class="px-3 pt-3 pb-1 font-mono text-[11px] text-muted-foreground">
        Running · {live().length}
      </h3>
      <Show
        when={live().length}
        fallback={<p class="px-3 py-1 text-xs text-muted-foreground/70">Nothing running.</p>}
      >
        <ul class="px-1">
          <For each={live()} keyed={(job) => job.id}>
            {(job) => <Row job={job()} />}
          </For>
        </ul>
      </Show>
      <Show when={recent().length}>
        <h3 class="px-3 pt-3 pb-1 font-mono text-[11px] text-muted-foreground">
          Last 24 hours · {recent().length}
        </h3>
        <ul class="px-1">
          <For each={recent()} keyed={(job) => job.id}>
            {(job) => <Row job={job()} />}
          </For>
        </ul>
      </Show>
    </>
  )
}

function SpendLine(props: { snapshot: Snapshot }) {
  const s = () => props.snapshot.spend
  const left = () => (s().cap === undefined ? undefined : s().cap! - s().booked)
  return (
    <div class="mx-3 mt-1 font-mono text-[11px] text-muted-foreground" data-compute-spend>
      <div class="flex items-center gap-2">
        <span class={cn(s().perHour > 0 ? 'text-foreground' : '')}>{money(s().perHour)}/h now</span>
        <span>· today {money(s().today)}</span>
        <Show when={s().balance !== undefined}>
          <span class="ml-auto">RunPod balance {money(s().balance!)}</span>
        </Show>
      </div>
      <Show when={s().cap !== undefined}>
        <div class="mt-1 flex items-center gap-2">
          <div class="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
            <div
              class={cn('h-full rounded-full', left()! < 20 ? 'bg-warning' : 'bg-brand/70')}
              style={{ width: `${Math.min(100, (100 * s().booked) / s().cap!).toFixed(1)}%` }}
            />
          </div>
          <span class="shrink-0">
            {money(s().booked)} of {money(s().cap!)} cap
          </span>
        </div>
      </Show>
      <Show when={s().problem}>
        <p class="mt-0.5 text-error/85">{s().problem}</p>
      </Show>
    </div>
  )
}

function ComputePanel() {
  const visible = usePageVisible()
  const [stored, setWindow] = useExtensionUiState<string>('window', '1h')
  const window = (): Window =>
    (stored() === '15m' || stored() === '24h' ? stored() : '1h') as Window
  const { data } = useAction(SnapshotAction, () => ({ window: window() }), {
    conversation: ROOT,
    onError: keepLast,
    every: () => (visible() ? 5000 : undefined),
  })
  const now = useNow(5000)
  const machines = () => data()?.machines ?? []
  const runningOn = (id: string) =>
    data()?.jobs.filter(
      (job) => running(job) && (job.host === id || job.id.startsWith(`runpod:${id}`)),
    ).length ?? 0
  return (
    <div class="py-2" data-compute>
      <div class="flex items-center gap-2 px-3 pb-1 section-label">
        Compute
        <SegmentedControl
          aria-label="Chart window"
          bind={[window, setWindow]}
          class="ml-auto rounded border-border/70 p-px"
        >
          <For each={['15m', '1h', '24h'] as Window[]} keyed={(each) => each}>
            {(each) => (
              <SegmentedControlItem class="h-5 rounded-[3px]" value={each()}>
                {each()}
              </SegmentedControlItem>
            )}
          </For>
        </SegmentedControl>
      </div>
      <Show
        when={data()}
        fallback={<p class="px-3 py-6 text-xs text-muted-foreground">Collecting…</p>}
      >
        {(snapshot) => (
          <>
            <Show when={snapshot().at && now() - snapshot().at > 60_000}>
              <p class="px-3 pb-1 font-mono text-[11px] text-warning">
                No collector has written for {formatDuration(now() - snapshot().at)}.
              </p>
            </Show>
            <SpendLine snapshot={snapshot()} />
            <div class="mt-2 flex flex-col gap-2 px-2">
              <For each={machines()} keyed={(machine) => machine.id}>
                {(machine) => (
                  <MachineCard
                    jobs={runningOn(machine().id)}
                    machine={machine()}
                    now={now()}
                    window={window()}
                  />
                )}
              </For>
            </div>
            <Jobs now={now()} snapshot={snapshot()} />
          </>
        )}
      </Show>
    </div>
  )
}

function Chip() {
  const { data } = useAction(SnapshotAction, null, {
    conversation: ROOT,
    onError: keepLast,
    every: 30_000,
  })
  const count = () => data()?.jobs.filter(running).length ?? 0
  const rate = () => data()?.spend.perHour ?? 0
  const offline = () => data()?.machines.some((each) => each.status === 'offline')
  return (
    <Show when={data()?.at}>
      <StatusButton
        aria-label="Open Compute"
        data-compute-chip
        onClick={() => openPanel('compute')}
      >
        <Cpu class={cn('size-3', offline() && 'text-warning')} />
        {count() ? `${count()} job${count() === 1 ? '' : 's'}` : 'no jobs'}
        <Show when={rate() > 0}>{` · ${money(rate())}/h`}</Show>
      </StatusButton>
    </Show>
  )
}

export default defineWebExtension({
  slots: { 'statusline.right': [{ component: Chip, order: -1 }] },
  panels: [{ id: 'compute', title: 'Compute', icon: Cpu, component: ComputePanel, tab: false }],
  commands: [
    {
      id: 'compute.open',
      title: 'Show compute: machines and jobs',
      run: (context) => context.openPanel('compute'),
    },
  ],
})
