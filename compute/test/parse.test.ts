import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ledgerSpend, parseJobs, parseSample, point, Ring, scrub } from '../parse.ts'

/** Captured from mike-pc's sampler (WSL, RTX 3090) on 2026-12-08. */
const MIKE_PC =
  'S 1796772949 292 12 32822008 26710556 | NVIDIA GeForce RTX 3090, 0, 48, 24576, 38, 13.19 | / 1081101176832 584835633152;/mnt/d 923108634624 39696642048;'

test('a sample line becomes percentages, bytes and the GPU', () => {
  const sample = parseSample(MIKE_PC)!
  assert.equal(sample.at, 1796772949_000)
  assert.equal(sample.cpu, 29.2)
  assert.equal(sample.cores, 12)
  assert.equal(sample.memTotal, 32822008 * 1024)
  assert.equal(sample.memUsed, (32822008 - 26710556) * 1024)
  assert.deepEqual(sample.gpu, {
    name: 'RTX 3090',
    util: 0,
    memUsed: 48 * 2 ** 20,
    memTotal: 24576 * 2 ** 20,
    temp: 38,
    power: 13.19,
  })
  assert.deepEqual(sample.disks, [
    { path: '/', size: 1081101176832, free: 584835633152 },
    { path: '/mnt/d', size: 923108634624, free: 39696642048 },
  ])
})

test('a machine without nvidia-smi has no GPU, and a broken line is no sample', () => {
  const sample = parseSample(
    'S 1796772939 621 12 24019884 11491764 |  | / 160970244096 69347934208;',
  )!
  assert.equal(sample.gpu, undefined)
  assert.deepEqual(point(sample).slice(3), [null, null])
  // nvidia-smi prints this when the driver is gone (mike-pc after a crash): the GPU is unknown, not 0%.
  assert.equal(
    parseSample('S 1796772939 621 12 24019884 11491764 | No devices were found | ')!.gpu,
    undefined,
  )
  assert.equal(parseSample('S garbage'), undefined)
})

/** `systemctl --user show --timestamp=unix` blocks as mike-pc printed them, plus an installed service on the dev server. */
const BLOCK = `Id=pc-job-dim1090-w0-ryuchi.service
Description=[systemd-run] /usr/bin/bash /home/mike/paperclip/jobs/dim1090-w0-ryuchi/run.sh
ActiveState=failed
FragmentPath=/run/user/1000/systemd/transient/pc-job-dim1090-w0-ryuchi.service
Result=exit-code
ExecMainStartTimestamp=@1796770382
ExecMainExitTimestamp=@1796770610

Id=pc-job-ryuchi-speed-guard-baseline.service
Description=[systemd-run] /usr/bin/flock -n /home/mike/paperclip/.gpu.lock bash -c "run --api-key=abc123 x"
ActiveState=active
FragmentPath=/run/user/1000/systemd/transient/pc-job-ryuchi-speed-guard-baseline.service
Result=success
ExecMainStartTimestamp=@1796772070
ExecMainExitTimestamp=

Id=dl-gbrain-backup.service
Description=DimensionLab GBrain nightly pg_dump
ActiveState=inactive
FragmentPath=/home/mike/.config/systemd/user/dl-gbrain-backup.service
Result=success
ExecMainStartTimestamp=@1796700601
ExecMainExitTimestamp=@1796700942

Id=pc-job-old.service
ActiveState=inactive
FragmentPath=/run/user/1000/systemd/transient/pc-job-old.service
Result=success
ExecMainStartTimestamp=@1796000000
ExecMainExitTimestamp=@1796000100`.split('\n')

test('units become jobs: running, failed in the last day, the GPU lock holder marked; old ones dropped', () => {
  const now = 1796773000_000
  const jobs = parseJobs(
    BLOCK,
    {
      host: 'mike-pc',
      prefix: 'pc-job-',
      transientOnly: true,
      holder: 'job_ryuchi-speed-guard-baseline_since_2026-12-08T23:21:11Z_',
    },
    now,
  )
  assert.deepEqual(
    jobs.map((job) => [job.name, job.state, job.endedAt, job.gpu]),
    [
      ['dim1090-w0-ryuchi', 'failed', 1796770610_000, undefined],
      ['ryuchi-speed-guard-baseline', 'running', undefined, true],
    ],
  )
  assert.equal(jobs[1].usdPerHour, 0)
  assert.ok(
    !jobs[1].detail!.includes('abc123'),
    'a key on a command line never reaches the browser',
  )
  assert.equal(
    parseJobs(BLOCK, { host: 'dev' }, now).length,
    3,
    'without transientOnly installed services count too',
  )
})

test('shared GPU jobs: each holder line marks its job with its mode (mike-pc-gpu-share)', () => {
  const shared = BLOCK.map((line) =>
    line.replace('dim1090-w0-ryuchi', 'tier3-a').replace('ActiveState=failed', 'ActiveState=active'),
  )
  const jobs = parseJobs(
    shared,
    {
      host: 'mike-pc',
      prefix: 'pc-job-',
      transientOnly: true,
      holder:
        'job_tier3-a_since_2026-12-09T18:00:00Z_(shared_6.0G);job_ryuchi-speed-guard-baseline_since_2026-12-09T18:01:00Z_(shared_1.5G)',
    },
    1796773000_000,
  )
  assert.deepEqual(
    jobs.map((job) => [job.name, job.gpu]),
    [
      ['tier3-a', 'GPU shared 6.0G'],
      ['ryuchi-speed-guard-baseline', 'GPU shared 1.5G'],
    ],
  )
})

test('scrub hides values after key, token, secret and password words', () => {
  assert.equal(
    scrub('x --token abc RUNPOD_API_KEY=rp_1 password: hunter2 ok'),
    'x --token … RUNPOD_API_KEY=… password: … ok',
  )
})

test('the ring keeps an hour of samples and a minute average for the day', () => {
  const ring = new Ring()
  const start = 1_800_000_000 - (1_800_000_000 % 60)
  for (let s = 0; s < 2 * 3600; s += 5)
    ring.push([start + s, s % 60 < 30 ? 10 : 30, 50, null, null])
  assert.equal(ring.fine.length, 721, 'one hour of 5 s samples, both ends included')
  assert.equal(ring.minutes.length, 119, 'every finished minute, the current one still filling')
  assert.deepEqual(ring.minutes[0], [start, 20, 50, null, null])
  ring.push([start, 99, 99, null, null])
  assert.equal(ring.fine.at(-1)![1], 30, 'an older sample (a clock step back) is ignored')
})

test('a window is at most 180 points across its span, from the minutes for a day', () => {
  const ring = new Ring()
  const start = 1_800_000_000
  for (let s = 0; s < 3 * 3600; s += 5) ring.push([start + s, 40, 50, 60, 70])
  const now = (start + 3 * 3600) * 1000
  const hour = ring.window('1h', now)
  assert.ok(hour.length <= 180 && hour.length >= 170, `${hour.length} points`)
  assert.deepEqual(hour.at(-1)!.slice(1), [40, 50, 60, 70])
  const day = ring.window('24h', now)
  assert.ok(day.length <= 180 && day.length > 0)
  assert.ok(day[0][0] >= start - 60, 'nothing before the first sample')
})

/** Review 2026-12-09: Bearer tokens and URL passwords reached job details; unit command lines go to the browser. */
test('scrub hides a token after Bearer and a password in a URL', () => {
  assert.equal(
    scrub('curl -H "Authorization: Bearer abc.def" x'),
    'curl -H "Authorization: Bearer … x',
  )
  assert.equal(
    scrub('git clone https://user:hunter2@host/repo'),
    'git clone https://user:…@host/repo',
  )
  assert.equal(
    scrub('postgres://me:s3cr@t@db/x'),
    'postgres://me:…@db/x',
    'a password with @ in it',
  )
})

/**
 * Review 2026-12-09: a sampler rebuilt from saved state (every reload, handover, settings edit) pushed the saved hour
 * through again, adding ~60 duplicate, out-of-order minutes each time.
 */
test('a ring restored from saved state keeps its minutes as they were', () => {
  const ring = new Ring()
  const start = 1_800_000_000 - (1_800_000_000 % 60)
  for (let s = 0; s < 2 * 3600; s += 5) ring.push([start + s, 10, 50, null, null])
  let saved = { minutes: ring.minutes, fine: ring.fine }
  for (let i = 0; i < 24; i++) {
    const restored = Ring.restore(saved.minutes, saved.fine)
    saved = { minutes: restored.minutes, fine: restored.fine }
  }
  assert.deepEqual(saved.minutes, ring.minutes)
  const times = saved.minutes.map((each) => each[0])
  assert.deepEqual(
    times,
    [...new Set(times)].toSorted((a, b) => a - b),
    'distinct and in order',
  )
})

test('ledger spend: closed pods booked, today counts those closed today, an open pod accrues at its rate', () => {
  const now = new Date(2026, 11, 9, 12, 0, 0).getTime()
  const today = new Date(2026, 11, 9, 1, 0, 0).toISOString()
  const yesterday = new Date(2026, 11, 8, 12, 0, 0).toISOString()
  const { booked, today: day } = ledgerSpend(
    [
      { pod: 'a', state: 'closed', estimated_usd: 1.5, closed_utc: yesterday },
      { pod: 'b', state: 'closed', estimated_usd: 0.25, closed_utc: today },
      { pod: 'c', state: 'closed', estimated_usd: null, closed_utc: today },
      // Open for two hours at $0.50/h, created two hours ago.
      { pod: 'd', state: 'open', usd_per_hour: 0.5, created_epoch: now / 1000 - 7200 },
    ],
    now,
  )
  assert.equal(booked.toFixed(4), (1.5 + 0.25 + 1).toFixed(4))
  assert.equal(day.toFixed(4), (0.25 + 1).toFixed(4))
})
