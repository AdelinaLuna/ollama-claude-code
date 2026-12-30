import { expect, test } from 'claude-code/testing'
import type { EngineInterface, HttpInit } from 'claude-code'
import { prepareRequest } from '../hooks/ollama'

type Sent = { url: string; init?: HttpInit }
function fixture(options: { capabilities?: string[]; efforts?: (string | boolean)[]; defaultEffort?: string | boolean } = {}) {
  const requests: Sent[] = []
  const engine = {
    http: { fetch: async (url: string, init?: HttpInit) => {
      requests.push({ url, init })
      return { status: 200, ok: true, headers: {}, text: JSON.stringify({ capabilities: options.capabilities ?? ['tools'], thinking: { values: options.efforts ?? [], default: options.defaultEffort } }) }
    } },
  } as unknown as EngineInterface
  return { engine, requests }
}
const local = { base: 'http://localhost:11434' }
const body = { model: 'claude-native', messages: [{ role: 'user', content: 'hello' }], tools: [{ type: 'custom', input_schema: {} }] }
const opus = 'You are powered by the model named Opus 5.5. The exact model ID is claude-opus-5-5. Assistant knowledge cutoff is June 2026.'
const sdk = "You are a Claude agent, built on Anthropic's Claude Agent SDK."
const identity = 'You are Qwen3.5 (4b) (model ID "qwen3.5:4b"), running through Ollama in Claude Code.'

test('system instructions use the current model and quoted text is unchanged', async () => {
  const system = `Keep this. ${sdk} Keep this too.\n${opus}`
  const messages = [{ role: 'user', content: system }, { role: 'assistant', content: opus }]
  const native = { ...body, system, messages }
  for (const model of ['qwen3.5:4b', 'another:7b']) {
    const request = await prepareRequest(fixture().engine, native, model, undefined, local)
    const sent = JSON.parse(String(request.init.body))
    expect(sent.system).toContain(`"${model}"`)
    expect(sent.system).not.toMatch(/Claude agent|Opus|knowledge cutoff/)
    expect(sent.system).toContain('Keep this too.')
    expect(sent.messages).toEqual(messages)
  }
})

test('rewrite the host reminder on the first user row and preserve the original transcript', async () => {
  const text = (text: string) => ({ type: 'text', text })
  const reminder = (value: string) => text(`<system-reminder>\n${value}\n</system-reminder>`)
  const env = reminder('# Environment\nWorking directory: /project')
  const prefix = [env, reminder('Other context')]
  const quote = reminder(opus)
  const messages = [
    { role: 'system', content: [text(opus)] },
    { role: 'user', content: [...prefix, quote, text('Explain this'), quote] },
    { role: 'assistant', content: opus },
    { role: 'user', content: [env, quote, { type: 'tool_result', content: [text(opus)] }] },
  ]
  const native = { ...body, system: [text(sdk)], messages }
  const original = structuredClone(native)
  const request = await prepareRequest(fixture().engine, native, 'qwen3.5:4b', undefined, local)
  const sent = JSON.parse(String(request.init.body))
  expect(sent.system).toEqual([text(identity)])
  expect(sent.messages[0].content).toEqual([text(identity)])
  expect(sent.messages[1].content).toEqual([...prefix, reminder(identity), text('Explain this'), quote])
  expect(sent.messages.slice(2)).toEqual(messages.slice(2))
  expect(native).toEqual(original)
})

test('non-tool and decision models are rejected before an inference request is prepared', async () => {
  for (const capabilities of [['completion'], ['tools', 'decision']]) {
    const f = fixture({ capabilities })
    await expect(prepareRequest(f.engine, body, 'unsupported-model', undefined, local)).rejects.toThrow()
    expect(f.requests.length).toBe(1)
    expect(f.requests[0]?.url).toBe('http://localhost:11434/api/show')
  }
})

test('named effort and thinking switches replace inherited Claude settings without mutating them', async () => {
  const { engine } = fixture({ efforts: ['medium', true, false] })
  const native = { ...body, thinking: { type: 'disabled' }, output_config: { effort: 'high' } }
  const original = structuredClone(native)
  const named = await prepareRequest(engine, native, 'model', 'medium', local)
  const sent = JSON.parse(String(named.init.body))
  expect(sent.output_config).toEqual({ effort: 'medium' })
  expect(sent.thinking).toBeUndefined()
  const switched = await prepareRequest(engine, native, 'model', 'on', local)
  const enabled = JSON.parse(String(switched.init.body))
  expect(enabled.thinking).toEqual({ type: 'enabled' })
  expect(enabled.output_config).toBeUndefined()
  const disabled = await prepareRequest(engine, enabled, 'model', 'off', local)
  expect(JSON.parse(String(disabled.init.body)).thinking).toEqual({ type: 'disabled' })
  expect(native).toEqual(original)
})

test('unsupported or unset effort leaves the model default in control', async () => {
  const { engine } = fixture({ efforts: ['high', false], defaultEffort: false })
  const native = { ...body, thinking: { type: 'enabled', budget_tokens: 4096 }, output_config: { effort: 'high' } }
  for (const effort of ['max', undefined] as const) {
    const request = await prepareRequest(engine, native, 'model', effort, local)
    const sent = JSON.parse(String(request.init.body))
    expect(sent.thinking).toBeUndefined()
    expect(sent.output_config).toBeUndefined()
  }
})
