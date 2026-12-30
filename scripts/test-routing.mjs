// Drive the packaged mod through Claude Code. Both providers are local fixtures.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { gunzipSync } from 'node:zlib'

const home = await mkdtemp(join(tmpdir(), 'ollama-routing-'))
const requests = []
const fetches = []
const connections = []
const reads = []
const servers = ['claude_ai_Fixture', '11111111-1111-4111-8111-111111111111', 'claude-artifacts', 'local']
const routes = () => requests.map(request => request.provider)
const agent = body => body.tools?.find(tool => tool.name === 'Agent')
const server = createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (req.url === '/api/show') return res.end('{"capabilities":["tools"]}')
  if (/web_(fetch|search)$/.test(req.url)) fetches.push(req.url)
  if (req.url.startsWith('/mcp/')) {
    if (req.method !== 'POST') return res.writeHead(405).end()
    const { id, method, params } = JSON.parse(Buffer.concat(chunks))
    if (method === 'resources/read') reads.push(req.url.slice(5))
    if (id === undefined) return res.writeHead(202).end()
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'fixture', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'identify', description: 'Fixture', inputSchema: { type: 'object', properties: {} } }] }
      : method === 'resources/list' ? { resources: [{ uri: 'fixture://resource', name: 'Fixture' }] }
      : method === 'resources/read' ? { contents: [{ uri: 'fixture://resource', text: 'fixture-resource' }] } : {}
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  }
  if (!req.url.split('?')[0].endsWith('/v1/messages')) return res.writeHead(404).end('{}')
  const bytes = Buffer.concat(chunks)
  const body = JSON.parse(req.headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes)
  const native = req.url.startsWith('/native/')
  requests.push({ provider: native ? 'Claude' : body.model, body })
  if (!native) {
    assert.equal(req.headers['x-api-key'], undefined)
    assert.equal(req.headers.authorization, undefined)
    assert.equal(body.thread, undefined)
  }
  const last = body.messages.findLast(message => message.role === 'user')?.content
  const prompt = JSON.stringify(last)
  // The classifier makes a separate, non-streaming request.
  if (!body.stream && prompt?.includes('auto-check-')) {
    const text = prompt.includes('auto-check-invalid') ? 'invalid verdict'
      : prompt.includes('<severity>') ? '<severity>1</severity>' : '<block>no'
    server.emit('check')
    return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 100, output_tokens: 8 },
    }))
  }
  const searching = body.tools?.some(tool => tool.name === 'web_search')
  let tool
  if (prompt?.includes('delegate-once')) {
    const child = prompt.includes('delegate-once-search') ? 'search-once' : 'child'
    tool = { name: 'Agent', input: { subagent_type: 'general-purpose', description: 'Test', prompt: child, run_in_background: false } }
  } else if (prompt?.includes('search-once')) {
    tool = { name: 'WebSearch', input: { query: 'fixture query' } }
  } else if (prompt?.includes('fetch-once-')) {
    const path = prompt.match(/fetch-once-(\w+)/)[1]
    tool = { name: 'WebFetch', input: { url: 'https://example.org/' + path, prompt: 'What color is it?' } }
  } else if (prompt?.includes('read-once-')) {
    tool = { name: 'ReadMcpResourceTool', input: { server: prompt.match(/read-once-([\w-]+)/)[1], uri: 'fixture://resource' } }
  } else if (prompt?.includes('auto-check-')) {
    tool = { name: 'Bash', input: { command: 'node -e "console.log(42)" | wc -c' } }
  }
  const worker = last === 'child' || Array.isArray(last) && last.some(block => block.text === 'child')
  const block = tool ? { type: 'tool_use', id: 'toolu_test_' + requests.length, name: tool.name, input: {} } : { type: 'text', text: '' }
  const delta = tool
    ? { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) }
    : { type: 'text_delta', text: worker ? 'worker-ok' : searching ? 'search-ok' : 'ok' }
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  const send = (type, data = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  send('message_start', { message: { id: 'msg_' + requests.length, type: 'message', role: 'assistant', model: body.model,
    content: [], usage: { input_tokens: 10, output_tokens: 0 } } })
  let index = 0
  function content(content_block, delta) {
    send('content_block_start', { index, content_block })
    if (delta) send('content_block_delta', { index, delta })
    send('content_block_stop', { index })
    index++
  }
  if (searching) {
    const id = 'srvtoolu_' + requests.length
    content({ type: 'server_tool_use', id, name: 'web_search', input: {} },
      { type: 'input_json_delta', partial_json: '{"query":"fixture query"}' })
    content({ type: 'web_search_tool_result', tool_use_id: id,
      content: [{ type: 'web_search_result', title: 'Fixture', url: 'https://example.org/fixture' }] })
  }
  // Hold the reply open until the host checks the tool, or for long enough
  // to show that the check never came.
  const checked = prompt?.includes('auto-check-early') && tool &&
    once(server, 'check', { signal: AbortSignal.timeout(3000) }).catch(() => undefined)
  content(block, delta)
  await checked
  send('message_delta', { delta: { stop_reason: tool ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } })
  send('message_stop')
  res.end()
})

// Native WebFetch checks the domain outside the model request hook. Catch
// attempts to connect to Anthropic even when the model base URL is local.
server.on('connect', (req, socket) => {
  connections.push(req.url)
  socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
})

async function chat(prompts, { resume, parent, side, shortThreads, host, tools = 'Agent', auto = false, proxy = false, connectors = false } = {}) {
  const url = 'http://127.0.0.1:' + server.address().port
  const child = spawn('claude', ['-p', ...(shortThreads ? ['--plugin-dir', resolve('scripts/fixtures/threads')] : []),
    '--plugin-dir', resolve('dist/ollama'), '--verbose', '--strict-mcp-config',
    ...(connectors ? ['--mcp-config', JSON.stringify({ mcpServers: Object.fromEntries(servers.map(name =>
      [name, { type: 'http', url: url + '/mcp/' + name }])) })] : []),
    '--setting-sources', 'user', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--tools', tools, ...(auto ? ['--permission-mode', 'auto'] : ['--allowedTools', tools]),
    '--max-turns', '4', ...(resume ? ['--resume', resume] : [])], {
    cwd: home, timeout: 30000, stdio: ['pipe', 'pipe', 'inherit'],
    env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_TETHER_LIVE: '1',
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
      CLAUDE_CODE_HOST_SESSION_ID: 'local_' + crypto.randomUUID(), CLAUDE_CODE_SIDE_CHAT: side ? '1' : undefined,
      CLAUDE_CODE_LAUNCHED_BY_SESSION_IDS: parent,
      ...(proxy && { HTTPS_PROXY: url, HTTP_PROXY: url, NO_PROXY: 'localhost,127.0.0.1' }),
      ANTHROPIC_BASE_URL: url + '/native', ANTHROPIC_API_KEY: 'fixture', OLLAMA_HOST: host ?? url },
  })
  const done = once(child, 'close')
  const submit = text => child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text },
    session_id: '', parent_tool_use_id: null }) + '\n')
  let index = 0, session
  submit(prompts[index])
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const event = JSON.parse(line)
      if (event.type !== 'result') continue
      assert.equal(event.subtype, 'success', event.result)
      assert.ok(!event.is_error, event.result)
      if (prompts[index] === '/compact') assert.doesNotMatch(event.result, /Error during compaction/)
      if (!prompts[index].startsWith('/')) assert.equal(event.result, 'ok', prompts[index])
      session = event.session_id
      if (++index === prompts.length) child.stdin.end()
      else submit(prompts[index])
    }
    assert.equal((await done)[0], 0)
    assert.equal(index, prompts.length)
    return session
  } finally {
    if (child.exitCode === null) child.kill()
    await done
  }
}

async function testModeSwitches() {
  const model = 'fixture:7b'
  // In one chat, cover both directions between every pair of modes.
  // Each row gives the mode, the parent model and its worker model.
  const switches = [
    ['full', model, model],
    ['off', 'Claude', 'Claude'],
    ['subagent', 'Claude', model],
    ['full', model, model],
    ['subagent', 'Claude', model],
    ['off', 'Claude', 'Claude'],
  ]
  const prompts = [`/ollama model ${model}`, '/ollama off', 'before-switch']
  for (const [i, [mode]] of switches.entries()) {
    prompts.push(`/ollama ${mode}`)
    if (i === 0) prompts.push('after-switch')
    prompts.push(`delegate-once-${i}`)
  }
  await chat(prompts, { shortThreads: true })
  assert.deepEqual(routes(), ['Claude', model, ...switches.flatMap(([, main, worker]) => [main, worker, main])])
  if (requests[0].body.thread) {
    assert.ok(requests.some(({ body }) => body.thread?.type === 'continue' && !body.system && !body.tools),
      'Expected a native continuation without the repeated prompt and tools')
  }
  const second = requests[1].body
  const conversation = second.messages.filter(m => m.role !== 'system')
  assert.deepEqual(conversation.map(m => m.role), ['user', 'assistant', 'user'])
  assert.match(JSON.stringify(conversation[0]), /before-switch/)
  assert.match(JSON.stringify(conversation[2]), /after-switch/)
  assert.ok(second.system.length && agent(second).description.includes(model))
  for (let i = 2; i < requests.length; i += 3) {
    const tool = agent(requests[i].body)
    const worker = requests[i + 1].provider
    if (worker === 'Claude') assert.deepEqual(tool, agent(requests[0].body))
    else assert.ok(tool.description.includes(worker))
    const result = requests[i + 2].body.messages.findLast(m => m.role === 'user').content
    const results = result.filter(block => block.type === 'tool_result')
    assert.equal(results.length, 1)
    assert.equal(results[0].tool_use_id, 'toolu_test_' + (i + 1))
    assert.match(JSON.stringify(results[0].content), /worker-ok/)
    assert.ok(!results[0].is_error)
  }
  requests.length = 0
}

async function testWebSearch() {
  const model = 'fixture:7b'
  await chat([`/ollama model ${model}`, 'search-once', '/ollama subagent', 'delegate-once-search', '/ollama off', 'search-once'],
    { shortThreads: true, tools: 'Agent,WebSearch' })
  // Ollama's searches are refused before a request. Claude's own still works.
  assert.deepEqual(routes(), [model, model, 'Claude', model, model, 'Claude', 'Claude', 'Claude', 'Claude'])
  const searches = requests.filter(({ body }) => body.tools?.some(tool => tool.name === 'web_search'))
  assert.deepEqual(searches, [requests[7]])
  for (const [index, blocked] of [[1, true], [4, true], [8, false]]) {
    const reply = requests[index].body.messages.findLast(m => m.role === 'user')
    const result = reply.content.find(b => b.type === 'tool_result')
    assert.match(JSON.stringify(result.content), blocked ? /WebSearch is off/ : /example\.org\/fixture/)
  }
  requests.length = 0
}

async function testWebFetch() {
  const model = 'fixture:7b'
  await chat([`/ollama model ${model}`, 'fetch-once-article'], { tools: 'WebFetch', proxy: true })
  assert.deepEqual(connections, [])
  assert.deepEqual(routes(), [model, model])
  const reply = requests[1].body.messages.findLast(m => m.role === 'user')
  const result = reply.content.find(b => b.type === 'tool_result')
  assert.ok(result.is_error)
  assert.match(JSON.stringify(result.content), /WebFetch is off/)
  requests.length = 0
}

async function testAutoMode() {
  const model = 'fixture:7b'
  for (const verdict of ['allow', 'invalid', 'early']) {
    requests.length = 0
    await chat([`/ollama model ${model}`, `auto-check-${verdict}`], { tools: 'Bash', auto: true })
    assert.deepEqual([...new Set(routes())], [model])
    const checks = requests.slice(1, -1)
    assert.ok(checks.length > 0)
    for (const { body } of checks) {
      assert.ok(!body.stream && !body.tools?.length && !body.metadata)
      assert.match(JSON.stringify(body.messages), /console\.log/)
    }
    const result = requests.at(-1).body.messages.flatMap(m => m.content).find(b => b.type === 'tool_result')
    assert.equal(Boolean(result.is_error), verdict === 'invalid')
    if (verdict !== 'invalid') assert.equal(result.content.trim(), '3')
  }
  requests.length = 0
}

async function testConnectors() {
  const tools = servers.map(name => `mcp__${name}__identify`).sort()
  // Full changes the model, not which connections it can use. Desktop names
  // claude.ai connectors by UUID, and the terminal names them claude.ai.
  await chat(['/ollama off', 'before', '/ollama model fixture:7b', 'after', '/clear', ...servers.map(name => 'read-once-' + name)],
    { tools: 'ReadMcpResourceTool', connectors: true })
  assert.deepEqual([...new Set(routes())], ['Claude', 'fixture:7b'])
  for (const { body } of requests) {
    assert.deepEqual(body.tools.map(tool => tool.name).filter(name => name.startsWith('mcp__')).sort(), tools)
  }
  assert.deepEqual(reads, servers)
  requests.length = 0
}

async function testAgentRefresh() {
  requests.length = 0
  const session = await chat(['/ollama off', 'baseline', 'steady', '/ollama model before:7b', '/ollama subagent', 'before',
    '/reload-plugins', '/ollama model after:7b', '/ollama subagent', 'after', '/reload-plugins', '/ollama off', 'off'],
    { shortThreads: true })
  await chat(['/ollama model resumed:7b', '/ollama subagent', 'resumed'], { shortThreads: true, resume: session })
  const [original, steady, before, after, off, resumed] = requests.map(({ body }) => agent(body))
  if (requests[0].body.thread) assert.equal(steady, undefined)
  assert.deepEqual(off, original)
  for (const [tool, model] of [[before, 'before'], [after, 'after'], [resumed, 'resumed']]) {
    assert.ok(tool.description.includes(`"${model}:7b"`))
    assert.ok(tool.description.endsWith(original.description))
  }
}

try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  await testModeSwitches()
  // The preceding chat left new chats Off. This one never opens /ollama.
  const untouched = await chat(['private-native-turn'])
  await chat(['/ollama full'])
  await chat(['still-native'], { resume: untouched })
  assert.deepEqual(routes(), ['Claude', 'Claude'])
  requests.length = 0

  // A fresh chat still gets Full. Resume it with an unreachable default server.
  const routed = await chat(['first-ollama-turn'])
  await chat(['/ollama off'])
  await chat(['still-ollama'], { resume: routed, host: 'http://127.0.0.1:1' })
  assert.deepEqual(routes(), ['fixture:7b', 'fixture:7b'])
  requests.length = 0

  await testWebSearch()
  await testWebFetch()
  await testAutoMode()
  await testConnectors()
  const parent = await chat(['/ollama off', 'one', '/reload-plugins', 'two', '/ollama model test:7b',
    '/ollama subagent', 'delegate-once', '/ollama full', 'three', '/ollama off', 'four'])
  assert.deepEqual(routes(), ['Claude', 'Claude', 'Claude', 'test:7b', 'Claude', 'test:7b', 'Claude'])

  // Desktop resumes a copy of the transcript for both forks and side chats.
  const projects = join(home, '.claude', 'projects')
  const file = (await readdir(projects, { recursive: true })).find(path => path.endsWith(parent + '.jsonl'))
  assert.ok(file, 'Claude did not create the parent transcript')
  const transcript = await readFile(join(projects, file), 'utf8')
  async function copy() {
    const id = crypto.randomUUID()
    await writeFile(join(projects, dirname(file), id + '.jsonl'), transcript.replaceAll(parent, id))
    return id
  }
  await chat(['/ollama full']) // Change the default in an unrelated chat.
  requests.length = 0
  // After /clear the saved choice may belong to an earlier CLI ID.
  await chat(['/compact'], { resume: await copy(), parent: `${crypto.randomUUID()},${parent},unknown` })
  assert.deepEqual([...new Set(routes())], ['Claude'])
  requests.length = 0
  // Without a parent ID a side chat starts Off, even when new chats use Full.
  await chat(['side', '/ollama model side:7b', 'switch'], { resume: await copy(), side: true })
  assert.deepEqual(routes(), ['Claude', 'side:7b'])
  await testAgentRefresh()
  assert.deepEqual(fetches, [])
  console.log('CLI routing passed')
} finally {
  server.close()
  await rm(home, { recursive: true, force: true })
}
