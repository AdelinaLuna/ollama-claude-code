import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HttpInit } from 'claude-code'
import { discoverModels, getConnection, prepareRequest } from '../hooks/ollama'
import { connectionAddress, toOllamaBody } from '../hooks/route'
import { initial, route } from '../hooks/settings'

const local = { base: 'http://127.0.0.1:11434' }
const body = { model: 'claude-native', messages: [{ role: 'user', content: 'private code' }] }

function fixture(response: object) {
  const requests: { url: string; init?: HttpInit }[] = []
  const engine = {
    env: { get: async () => 'cloud-key' },
    http: { fetch: async (url: string, init?: HttpInit) => {
      requests.push({ url, init })
      return { status: 200, ok: true, headers: {}, text: JSON.stringify(response) }
    } },
  } as unknown as EngineInterface
  return { engine, requests }
}

test('a new installation is Off and has no model of its own', () => {
  expect(route(initial)).toEqual({ mode: 'off', model: '', main: '', worker: '' })
})

test('a chat saved without a model never gets one, and Full keeps blocking Claude', () => {
  const saved = { enabled: true, model: null }
  expect(route({ ...saved, mode: 'subagent' })).toEqual({ mode: 'off', model: '', main: '', worker: '' })
  expect(route({ ...saved, mode: 'full' })).toEqual({ mode: 'full', model: '', main: '', worker: '' })
})

test('only addresses on this computer are accepted', async () => {
  for (const [value, origin] of [
    ['', 'http://127.0.0.1:11434'], ['localhost', 'http://localhost:11434'], ['0.0.0.0', 'http://127.0.0.1:11434'],
    ['127.0.0.1:9000', 'http://127.0.0.1:9000'], ['http://127.1:11434', 'http://127.0.0.1:11434'],
    ['127.0.0.2', 'http://127.0.0.2:11434'], ['::1', 'http://[::1]:11434'], ['https://localhost:8443/path', 'https://localhost:8443'],
  ] as const) expect(connectionAddress(value)).toBe(origin)

  const { engine, requests } = fixture({})
  for (const value of ['ollama.com', 'https://ollama.com', 'https://ollama.com:443', 'http://192.168.1.20:11434', '10.0.0.5', 'gpu-server:11434',
    'http://localhost.example.org', 'http://127.0.0.1.example.org', 'http://127.example.org', 'http://example.org#localhost', '[::2]']) {
    expect(() => connectionAddress(value)).toThrow('this computer')
    await expect(getConnection(engine, value)).rejects.toThrow('this computer')
  }
  expect(requests).toEqual([])
})

// Ollama trims the tag and ignores its case, so all of these run in the cloud.
test('a cloud model name is rejected before anything is sent', async () => {
  for (const model of ['kimi:cloud', 'kimi:CLOUD', 'kimi:Cloud', 'kimi:cloud ', 'kimi: cloud', 'kimi:7b-cloud', 'kimi:7b-CLOUD', 'kimi:7b:cloud', 'ollama.com/library/kimi:cloud']) {
    const { engine, requests } = fixture({ capabilities: ['tools'] })
    await expect(prepareRequest(engine, body, model, undefined, local)).rejects.toThrow('Ollama Cloud')
    expect(requests).toEqual([])
  }
})

test('a local alias of a cloud model is rejected after its lookup', async () => {
  const { engine, requests } = fixture({ capabilities: ['tools'], remote_host: 'https://ollama.com:443', remote_model: 'kimi' })
  await expect(prepareRequest(engine, body, 'harmless-name', undefined, local)).rejects.toThrow('Ollama Cloud')
  expect(requests.map(request => request.url)).toEqual([`${local.base}/api/show`])
  expect(JSON.stringify(requests)).not.toContain('private code')
})

test('a local model is accepted, without credentials and without following redirects', async () => {
  const { engine } = fixture({ capabilities: ['tools'] })
  for (const model of ['qwen3.5:4b', 'cloudy:latest', 'my-cloud-notes', 'x:mycloud']) {
    const { url, init } = await prepareRequest(engine, body, model, undefined, local)
    expect(url).toBe(`${local.base}/v1/messages`)
    expect(init.redirect).toBe('manual')
    expect(init.headers).toEqual({ 'content-type': 'application/json', 'anthropic-version': '2023-06-01' })
    expect(JSON.parse(String(init.body)).model).toBe(model)
  }
})

test('the picker asks only the local server and lists only local models', async () => {
  const { engine, requests } = fixture({ models: [{ name: 'local' }, { name: 'kimi:cloud' }, { name: 'glm:7b-Cloud' },
    { name: 'alias', remote_host: 'https://ollama.com:443' }, { name: 'embed', capabilities: ['embedding'] }, { name: 'decision', capabilities: ['tools', 'decision'] }] })
  const { models, complete } = await discoverModels(engine, local)
  expect(models.map(model => model.name)).toEqual(['local'])
  expect(complete).toBe(true)
  expect(requests.map(request => request.url)).toEqual([`${local.base}/api/tags`])
})

test('server tools, including web search, never reach Ollama', () => {
  const read = { type: 'custom', name: 'Read', input_schema: {} }
  const tools = [read, { type: 'web_search_20250305', name: 'web_search' }, { type: 'code_execution_20250825', name: 'code_execution' }]
  expect(JSON.parse(toOllamaBody({ ...body, tools }, 'local')).tools).toEqual([read])
})
