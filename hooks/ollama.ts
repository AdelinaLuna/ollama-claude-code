import type { EngineInterface, HttpInit, HttpResponse } from 'claude-code'
import type { OllamaModel, Thinking } from '../types'
import { connectionAddress, parseShow, textOnlyMessages, toOllamaBody, type Show } from './route'
import { isChatModel, isCloudModel, tagModels } from './catalog'

export type Connection = Readonly<{ base: string }>

export class OllamaRequestError extends Error {
  constructor(message: string, readonly response: HttpResponse) { super(message) }
}

export class OllamaConnectionError extends Error {
  constructor(endpoint: string) {
    const host = new URL(endpoint).host
    super(`Can't reach Ollama at ${host}. Check that Ollama is running and that the address in Settings → Advanced is correct.`)
  }
}

export class LocalOnlyError extends Error {
  constructor() { super('This model runs on Ollama Cloud, and this plugin only allows local models. Choose another one with /ollama model.') }
}

export async function getConnection(_: EngineInterface, endpoint: string): Promise<Connection> {
  if (!endpoint) {
    throw new Error('The saved Ollama address is invalid or is not on this computer. Enter a localhost address in Settings → Advanced.')
  }
  return Object.freeze({ base: connectionAddress(endpoint) })
}

const headers = { 'content-type': 'application/json' }

// Every request with chat content needs this lookup first, so a cloud model
// stops here. The daemon would forward it even from a localhost address.
export async function showModel($: EngineInterface, connection: Connection, name: string): Promise<OllamaModel> {
  if (isCloudModel(name)) throw new LocalOnlyError()
  const response = await $.http.fetch(`${connection.base}/api/show`, {
    method: 'POST', headers, body: JSON.stringify({ model: name }),
  }).catch(() => { throw new OllamaConnectionError(connection.base) })
  if (!response.ok) throw new OllamaRequestError(response.status === 404
    ? 'Ollama could not find this model. Check the name or choose another model.'
    : `Ollama could not load this model (HTTP ${response.status}).`, response)
  let shown: Show
  try { shown = JSON.parse(response.text) }
  catch { throw new Error('Ollama returned invalid model capabilities.') }
  if (shown?.remote_host) throw new LocalOnlyError()
  if (!Array.isArray(shown?.capabilities)) throw new Error('Ollama returned invalid model capabilities.')
  if (!isChatModel(shown.capabilities)) throw new Error('Choose an Ollama chat model that supports tools.')
  const parsed = parseShow(shown)
  return { name, ...parsed, contextLength: parsed.parameterContext ?? 0, maximumContext: parsed.contextLength || undefined, isCloud: false }
}

export type Discovery = { models: OllamaModel[]; complete: boolean; connectionIssue?: string }

// Only a live response from the configured endpoint confirms connectivity.
async function readTags($: EngineInterface, connection: Connection): Promise<
  { models: OllamaModel[] } | { connectionIssue: string }
> {
  const response = await $.http.fetch(`${connection.base}/api/tags`, { headers }).catch(() => undefined)
  try {
    if (response?.ok) return { models: tagModels(response.text) }
  } catch { /* A malformed response cannot confirm a working endpoint. */ }
  const connectionIssue = !response ? new OllamaConnectionError(connection.base).message
    : response.status === 401 || response.status === 403 ? 'Ollama refused access to the model list. Check your Ollama sign-in.'
    : 'Could not read the Ollama model list. Check the address in Settings → Advanced.'
  return { connectionIssue }
}

export async function discoverModels($: EngineInterface, connection: Connection): Promise<Discovery> {
  const tags = await readTags($, connection)
  return 'connectionIssue' in tags ? { models: [], complete: false, ...tags } : { ...tags, complete: true }
}

export async function prepareRequest(
  $: EngineInterface,
  body: Parameters<typeof toOllamaBody>[0],
  model: string,
  effort: Thinking | 'least' | undefined,
  connection: Connection,
  known?: OllamaModel,
): Promise<{ url: string; init: HttpInit; capabilities: OllamaModel }> {
  if (!model.trim()) throw new Error('Choose an Ollama model.')
  const capabilities = known ?? await showModel($, connection, model)
  // Omit an unsupported override so Ollama resolves its own model default.
  // A short background answer has no room for that much thinking. Ollama
  // accepts off for any model and uses the lowest level if it can't stop.
  const supportedEffort = effort === 'least' ? 'off' : effort !== undefined && capabilities.efforts.includes(effort) ? effort : undefined
  // Session titles carry their JSON schema alongside Claude's effort.
  const format = body.output_config?.format
  const named = supportedEffort && !['on', 'off'].includes(supportedEffort) ? supportedEffort : undefined
  // Ollama gives an explicit thinking switch precedence over named effort.
  // Clear Claude's switch in this copy; the original remains intact for native requests.
  // toOllamaBody adds the switch back for on and off.
  const request = {
    ...body,
    // Keep Anthropic account and device IDs, diagnostics and alternative
    // Claude models out of requests to the selected Ollama model.
    metadata: undefined,
    diagnostics: undefined,
    fallbacks: undefined,
    messages: capabilities.vision ? body.messages : textOnlyMessages(body.messages),
    thinking: undefined,
    output_config: format || named ? { format, effort: named } : undefined,
  }
  return {
    url: `${connection.base}/v1/messages`,
    capabilities,
    init: {
      method: 'POST',
      // A redirect would resend the conversation to another server.
      redirect: 'manual',
      headers: { ...headers, 'anthropic-version': '2023-06-01' },
      body: toOllamaBody(request, model, supportedEffort),
    },
  }
}

// Running local allocations, unlike model_info, describe the context actually
// reserved by Ollama. Failure or an unloaded model leaves allocation unknown.
export async function runningContext($: EngineInterface, connection: Connection, name: string): Promise<number | undefined> {
  const response = await $.http.fetch(`${connection.base}/api/ps`, { headers })
  if (!response.ok) return undefined
  const result = JSON.parse(response.text) as { models?: { name?: string; model?: string; context_length?: number }[] }
  const normalized = (value: string) => value.includes(':') ? value : `${value}:latest`
  const model = result.models?.find(model => [model.name, model.model].some(value => value && normalized(value) === normalized(name)))
  const length = model?.context_length
  return Number.isSafeInteger(length) && length! > 0 ? length : undefined
}
