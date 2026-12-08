import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { check, pods } from '../server.ts'

const HOUR = 3_600_000
const NOW = Date.UTC(2026, 11, 8, 12)

/** A pod as `GET /v2/pods` answers (docs.runpod.io/api-reference-v2/pods/list-pods). */
const listed = {
  pods: [
    {
      id: 'abc123def456',
      name: 'ss-job',
      status: 'RUNNING',
      cost: 0.69,
      gpu: { id: 'NVIDIA GeForce RTX 4090', count: 1 },
      startedAt: '2026-12-08T09:00:00Z',
    },
    { id: 'zzz999yyy888', name: 'parked', status: 'EXITED', cost: 0.44, startedAt: null },
  ],
  pagination: { hasNextPage: false, nextCursor: null },
}

async function machine() {
  const userHome = await mkdtemp(join(tmpdir(), 'runpod-test-'))
  await mkdir(join(userHome, '.ultimate'))
  await writeFile(join(userHome, '.ultimate/secrets.json'), JSON.stringify({ secrets: { RUNPOD_API_KEY: { value: 'k' } } }), {
    mode: 0o600,
  })
  const requests: string[] = []
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    requests.push(`${init.method} ${url}`)
    return new Response(JSON.stringify(listed), { status: 200 })
  }) as typeof fetch
  return { userHome, requests }
}

function instance(userHome: string, projectRoot: string, inputAt: number) {
  const pushed: { title: string; body: string; tag: string }[] = []
  return {
    pushed,
    host: {
      userHome,
      home: join(userHome, '.ultimate/projects', projectRoot.split('/').at(-1)!),
      projectRoot,
      conversations: () => [{ inputAt }],
      want: () => ({ notify: async (push: never) => void pushed.push(push), close: async () => {} }),
      onOpen() {},
      onClose() {},
    },
  }
}

test('pods() reads the v2 pods list into the shape the chip and the compute dashboard use', async () => {
  const { userHome, requests } = await machine()
  const got = await pods(userHome)
  assert.deepEqual(requests, ['GET https://api.runpod.io/v2/pods'])
  assert.deepEqual(got.pods, [
    { id: 'abc123def456', name: 'ss-job', status: 'RUNNING', gpu: 'RTX 4090', costPerHr: 0.69, startedAt: Date.parse('2026-12-08T09:00:00Z') },
    { id: 'zzz999yyy888', name: 'parked', status: 'EXITED', costPerHr: 0.44 },
  ])
  await rm(userHome, { recursive: true })
})

/** The alert was hard-wired to one checkout on Maros's machine, so on Michal's server no instance ever sent it. */
test("supersolve's and superengineer's instances each push for a pod idle an hour, once an hour; others do not", async () => {
  const { userHome } = await machine()
  const solve = instance(userHome, '/mnt/HC_Volume_105181164/supersolve', NOW - 2 * HOUR)
  const engineer = instance(userHome, '/mnt/HC_Volume_105181164/superengineer', NOW - 2 * HOUR)
  const other = instance(userHome, '/home/mike/ultimate', NOW - 2 * HOUR)
  for (const each of [solve, engineer, other]) await check(each.host, NOW)
  assert.deepEqual([solve.pushed.length, engineer.pushed.length, other.pushed.length], [1, 1, 0])
  assert.match(solve.pushed[0]!.title, /no input for 2h/)
  assert.match(solve.pushed[0]!.body, /^ss-job \(RTX 4090\) · \$0\.69\/h · up 3\.0h/)
  assert.equal(solve.pushed[0]!.tag, 'runpod-abc123def456')
  // Within the hour: no second push from either; after it, again.
  for (const each of [solve, engineer]) await check(each.host, NOW + HOUR / 2)
  assert.deepEqual([solve.pushed.length, engineer.pushed.length], [1, 1])
  await check(solve.host, NOW + HOUR)
  assert.equal(solve.pushed.length, 2)
  await rm(userHome, { recursive: true })
})

test('input in any project within the hour holds the alert back', async () => {
  const { userHome } = await machine()
  const solve = instance(userHome, '/mnt/HC_Volume_105181164/supersolve', NOW - 2 * HOUR)
  const busy = instance(userHome, '/home/mike/ultimate', NOW - 10 * 60_000)
  await check(busy.host, NOW)
  await check(solve.host, NOW)
  assert.equal(solve.pushed.length, 0)
  const watch = JSON.parse(await readFile(join(userHome, '.ultimate/runpod-watch.json'), 'utf8'))
  assert.equal(Object.keys(watch.inputs).length, 2)
  await rm(userHome, { recursive: true })
})
