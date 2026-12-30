import type { OllamaModel } from '../types'

const families: Record<string, string> = { clef: 'clef', deepseek: 'DeepSeek', glm: 'GLM', 'gpt-oss': 'GPT-OSS', mimo: 'MiMo', minimax: 'MiniMax' }

export function displayName(model: string): string {
  if (!model) return 'Claude'
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d+))?/.exec(model)
  if (claude) return `${claude[1]![0]!.toUpperCase()}${claude[1]!.slice(1)} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`
  const [base = '', tag = 'latest'] = model.replace(/[:-]cloud$/, '').split(':')
  const family = Object.keys(families).find(name => base === name || base.startsWith(`${name}-`))
  const words = (family ? base.slice(family.length) : base).split('-').filter(Boolean)
    .map(word => /^v\d/.test(word) ? word : word[0]!.toUpperCase() + word.slice(1))
  const name = [...(family ? [families[family]] : []), ...words].join(' ')
  return tag === 'latest' ? name : `${name} (${tag})`
}

export function isChatModel(capabilities: unknown): boolean {
  return Array.isArray(capabilities) && capabilities.includes('tools') && !capabilities.includes('decision')
}

// Ollama trims the tag and ignores its case. A local alias of a cloud model
// has an ordinary name, and only its remote host gives it away.
export function isCloudModel(name: string, remoteHost?: string): boolean {
  return Boolean(remoteHost) || /[:-]\s*cloud\s*$/i.test(name)
}

// Bare names and :latest identify the same Ollama tag. No other suffix is
// removed: versions, sizes, quantizations and local/cloud are distinct models.
export function canonicalModel(name: string): string {
  return name.replace(/:latest$/, '')
}

type Choice = Pick<OllamaModel, 'name' | 'isCloud'>

// A daemon can list the same cloud tag as the public catalog under a
// different spelling, e.g. foo:latest-cloud, foo:cloud or a remote foo.
function pickerName(model: Choice): string {
  return canonicalModel(model.isCloud ? model.name.replace(/[:-]cloud$/, '') : model.name)
}

function pickerKey(model: Choice): string {
  return `${model.isCloud}:${pickerName(model)}`
}

function recommendation(model: Choice): number {
  if (!model.isCloud) return 2
  const name = pickerName(model)
  if (name === 'kimi-k3.1-pro') return 0
  if (name === 'deepseek-v4.1-flash') return 1
  return 2
}

export function modelOptions(models: Choice[], selected?: string, showVersions = true) {
  const choices = new Map<string, Choice>()
  let current = selected ? { name: selected, isCloud: isCloudModel(selected) } : undefined
  for (const model of models) {
    if (model.name === selected) current = model
    const key = pickerKey(model)
    const previous = choices.get(key)
    if (!previous || model.name.length < previous.name.length) choices.set(key, model)
  }
  // Keep the saved spelling even if the daemon lists only an alias on the same source.
  if (current && choices.has(pickerKey(current))) choices.set(pickerKey(current), current)
  const rows = [...choices.values()].sort((a, b) => recommendation(a) - recommendation(b) || a.name.localeCompare(b.name))

  const cloud = new Set(rows.filter(row => row.isCloud).map(pickerName))
  const options = []
  for (const row of rows) {
    const name = pickerName(row)
    // The short list only needs dated cloud releases when selected or when
    // there is no rolling tag for this model.
    if (!showVersions && row.isCloud && row.name !== selected) {
      const dated = /^(.+):(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])$/.exec(name)
      if (dated && cloud.has(dated[1]!)) continue
    }
    const source = row.isCloud ? ' Cloud' : cloud.has(name) ? ' Local' : ''
    options.push({ value: row.name, label: displayName(name) + source })
  }
  return options
}

// The local daemon also lists the cloud models it can forward to.
export function tagModels(text: string): OllamaModel[] {
  type Tag = { name: string; capabilities?: string[]; remote_host?: string }
  const { models } = JSON.parse(text) as { models?: Tag[] }
  if (!Array.isArray(models) || models.some(row => !row || typeof row.name !== 'string' || !row.name.trim() ||
      (row.capabilities !== undefined && !Array.isArray(row.capabilities)))) throw new Error('Ollama returned an invalid model list.')
  return models.filter(row => !isCloudModel(row.name, row.remote_host) && (!row.capabilities || isChatModel(row.capabilities)))
    .map(({ name }) => ({ name, isCloud: false, contextLength: 0, efforts: [] }))
}

export function mergeModels(preferred: OllamaModel[], fallback: OllamaModel[]): OllamaModel[] {
  return [...new Map([...fallback, ...preferred].map(model => [model.name, model])).values()].sort((a, b) => a.name.localeCompare(b.name))
}
