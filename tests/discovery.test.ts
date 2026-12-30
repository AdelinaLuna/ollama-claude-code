import { expect, test } from 'claude-code/testing'
import type { EngineInterface } from 'claude-code'
import { cachedModels, loadModels } from '../hooks/discovery'

function fixture(name: string) {
  const base = `http://${name}:11434`
  const requests: string[] = []
  const storage: string[] = []
  const recordAccess = async (key: string) => { storage.push(key) }
  let local = ['old-local']
  let offline = false
  const engine = {
    store: { get: recordAccess, set: recordAccess },
    http: { fetch: async (url: string) => {
      requests.push(url)
      if (offline) throw new Error('offline')
      if (url.endsWith('/api/tags')) return { ok: true, text: JSON.stringify({ models: local.map(name => ({ name })) }) }
      throw new Error('Unexpected request while listing models')
    } },
  } as unknown as EngineInterface
  return {
    engine, requests, storage, connection: { base },
    models: (names: string[]) => { local = names },
    offline: (value: boolean) => { offline = value },
  }
}

test('concurrent opens share a request and the next open finds changes without writing to storage', async () => {
  const f = fixture('memory-only')
  const [first, concurrent] = await Promise.all([loadModels(f.engine, f.connection), loadModels(f.engine, f.connection)])
  expect(concurrent).toEqual(first)
  expect(f.requests).toHaveLength(1)
  expect(cachedModels(f.connection.base)).toEqual(first.models)
  f.models(Array.from({ length: 4 }, (_, n) => `new-${n}`))
  const refreshed = await loadModels(f.engine, f.connection)
  expect(refreshed.models.map(model => model.name)).toEqual(['new-0', 'new-1', 'new-2', 'new-3'])
  expect(cachedModels(f.connection.base)).toEqual(refreshed.models)
  expect(f.requests).toHaveLength(2)
  expect(f.storage).toEqual([])
})

test('an offline server keeps cached rows and the next open retries immediately', async () => {
  const f = fixture('offline-discovery')
  const before = await loadModels(f.engine, f.connection)
  f.offline(true)
  const offline = await loadModels(f.engine, f.connection)
  expect(offline.complete).toBe(false)
  expect(offline.models).toEqual(before.models)
  expect(offline.connectionIssue).toContain('offline-discovery')
  f.offline(false)
  f.models(['new-local'])
  const recovered = await loadModels(f.engine, f.connection)
  expect(recovered.models.map(model => model.name)).toEqual(['new-local'])
  expect(recovered.connectionIssue).toBeUndefined()
})

test('changing the endpoint drops its catalog even when an earlier fetch finishes late', async () => {
  const old = fixture('older')
  const current = fixture('current')
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  const fetch = old.engine.http.fetch
  old.engine.http.fetch = async (url, init) => { await waiting; return fetch(url, init) }
  const loading = loadModels(old.engine, old.connection)
  current.offline(true)
  expect((await loadModels(current.engine, current.connection)).models).toEqual([])
  release()
  expect((await loading).models.length).toBeGreaterThan(0)
  expect(cachedModels(current.connection.base)).toEqual([])
  expect(cachedModels(old.connection.base)).toEqual([])
})
