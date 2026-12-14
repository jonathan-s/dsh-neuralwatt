/**
 * Parsing for Neuralwatt's model listing (`GET {baseURL}/models`).
 *
 * The endpoint answers OpenAI's `data` array with a Neuralwatt `metadata` block
 * carrying display names, pricing, capabilities, reasoning levels, and limits.
 * A draft endpoint may answer the older flat shape instead, so every extension
 * field is optional and the standard capacities remain the fallback.
 *
 * @module dsh-neuralwatt-provider/listing
 */
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel, ModelModality } from '@deepseek-ai/dsh-llm'
import type { CatalogCompat, CatalogCost, CatalogEffort } from './catalog.js'

/** First positive integer among the candidates. */
export function capacity(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isInteger(candidate) && candidate > 0) return candidate
  }
  return undefined
}

/** First non-empty string among the candidates. */
export function label(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.length > 0) return candidate
  }
  return undefined
}

/** The strings of one array value, dropping every other element. */
function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : []
}

/** One value as a plain object, or `undefined`. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** One finite price, including a free zero. */
function price(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** One entry of a compatible `GET /models` reply. */
interface ListingEntry {
  id?: unknown
  name?: unknown
  display_name?: unknown
  contextWindow?: unknown
  context_window?: unknown
  context_length?: unknown
  max_model_len?: unknown
  maxTokens?: unknown
  max_tokens?: unknown
  max_output_tokens?: unknown
  limit?: { context?: unknown; output?: unknown } | null
  architecture?: unknown
  metadata?: unknown
}

/** DSH selector levels, least to greatest. */
const LEVEL_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/**
 * Distinct reasoning levels from the listing's `supported_efforts`.
 *
 * `supported_efforts` names what the model can actually do, deepest first;
 * every other accepted value is an alias of one of those. DSH spells thinking
 * off as `off` and the endpoint spells it `none`, so the two vocabularies meet
 * here once.
 * @param reasoning - the listing's `metadata.reasoning` block.
 * @returns selector levels in ascending order, or `undefined` when the model
 *   publishes none.
 */
function effortsOf(reasoning: Record<string, unknown> | undefined): CatalogEffort[] | undefined {
  const supported = new Set(strings(reasoning?.supported_efforts).map(level => level === 'none' ? 'off' : level))
  const efforts = LEVEL_ORDER
    .filter(level => supported.has(level))
    .map(level => ({ id: level, wire: level === 'off' ? 'none' : level }))
  return efforts.length > 0 ? efforts : undefined
}

/**
 * Compat switches the listing discloses.
 * @param capabilities - the listing's `metadata.capabilities` block.
 * @returns the declared switches, or `undefined` when it declares none.
 */
function compatOf(capabilities: Record<string, unknown> | undefined): CatalogCompat | undefined {
  const compat: CatalogCompat = {}
  if (capabilities?.reasoning_effort === true) compat.supportsReasoningEffort = true
  return Object.keys(compat).length > 0 ? compat : undefined
}

/**
 * Listed prices per million tokens.
 * @param pricing - the listing's `metadata.pricing` block.
 * @returns the prices, or `undefined` when the endpoint marks them TBD or omits them.
 */
function costOf(pricing: Record<string, unknown> | undefined): CatalogCost | undefined {
  if (pricing?.pricing_tbd === true) return undefined
  const input = price(pricing?.input_per_million)
  const output = price(pricing?.output_per_million)
  if (input === undefined || output === undefined) return undefined
  return { input, output, cacheRead: price(pricing?.cached_input_per_million) ?? 0, cacheWrite: 0 }
}

/**
 * Request modalities the architecture declares. Only `text` and `image` are part
 * of DSH's modality vocabulary; audio and video are not request content here.
 * @param architecture - the listing's `architecture` block.
 * @returns the request modalities, or `undefined` when the entry omits them.
 */
function inputOf(architecture: Record<string, unknown> | undefined): ModelModality[] | undefined {
  const declared = strings(architecture?.input_modalities)
  if (declared.length === 0) return undefined
  return declared.includes('image') ? ['text', 'image'] : ['text']
}

/** One parsed listing entry, with the fields a cached catalog keeps. */
export interface ListedModel {
  /** Exact model id the endpoint accepts. */
  id: string
  /** Display name, equal to the id when the endpoint supplies none. */
  name: string
  /** Maximum combined request and response context, when disclosed. */
  contextWindow?: number
  /** Maximum output tokens, when disclosed. */
  maxTokens?: number
  /** Accepted request modalities, when disclosed. */
  input?: ModelModality[]
  /** Distinct reasoning levels, least to greatest. */
  efforts?: CatalogEffort[]
  /** Wire-compatibility switches the endpoint discloses. */
  compat?: CatalogCompat
  /** Listed prices per million tokens. */
  cost?: CatalogCost
  /** Whether the entry is a chat model this route can send to. */
  chat: boolean
}

/**
 * Read one listing's model rows.
 * @param body - decoded JSON reply.
 * @returns every entry in endpoint order, including non-chat models.
 * @throws LlmError with `DISCOVERY_FAILED` when the reply carries neither shape.
 */
export function parseListingModels(body: unknown): ListedModel[] {
  const listing = body as { data?: unknown; models?: unknown } | null
  const rows: { key?: string; raw: unknown }[] = []
  if (Array.isArray(listing?.data)) {
    for (const raw of listing.data) rows.push({ raw })
  } else if (listing?.models !== null && typeof listing?.models === 'object' && !Array.isArray(listing.models)) {
    for (const [key, raw] of Object.entries(listing.models as Record<string, unknown>)) {
      if (raw !== null && typeof raw === 'object' && !Array.isArray(raw)) rows.push({ key, raw })
    }
  } else {
    throw new LlmError(
      'the endpoint\'s model listing has neither a "data" array nor a "models" object',
      'DISCOVERY_FAILED',
    )
  }

  const models: ListedModel[] = []
  for (const { key, raw } of rows) {
    const entry = (raw ?? {}) as ListingEntry
    const id = label(key, entry.id)
    if (id === undefined) continue
    const metadata = record(entry.metadata)
    const limits = record(metadata?.limits)
    const architecture = record(entry.architecture)
    const capabilities = record(metadata?.capabilities)
    const contextWindow = capacity(
      limits?.max_context_length,
      entry.max_model_len,
      entry.contextWindow,
      entry.context_window,
      entry.context_length,
      entry.limit?.context,
    )
    const maxTokens = capacity(
      limits?.max_output_tokens,
      entry.maxTokens,
      entry.max_tokens,
      entry.max_output_tokens,
      entry.limit?.output,
    )
    const task = capabilities?.task
    const outputs = strings(architecture?.output_modalities)
    const chat = typeof task !== 'string' && (outputs.length === 0 || outputs.includes('text'))
    const efforts = capabilities?.reasoning_effort === false
      ? undefined
      : effortsOf(record(metadata?.reasoning))
    const compat = compatOf(capabilities)
    const cost = costOf(record(metadata?.pricing))
    const input = inputOf(architecture)
    models.push({
      id,
      name: label(metadata?.display_name, entry.display_name, entry.name, metadata?.name) ?? id,
      ...contextWindow === undefined ? {} : { contextWindow },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...input === undefined ? {} : { input },
      ...efforts === undefined ? {} : { efforts },
      ...compat === undefined ? {} : { compat },
      ...cost === undefined ? {} : { cost },
      chat,
    })
  }
  return models
}

/**
 * Project one listing onto the discovery vocabulary a configuration surface
 * offers for adoption.
 * @param body - decoded JSON reply.
 * @returns the advertised models in endpoint order.
 */
export function parseModelListing(body: unknown): LlmDiscoveredModel[] {
  return parseListingModels(body).map((model) => ({
    id: model.id,
    name: model.name,
    ...model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow },
    ...model.maxTokens === undefined ? {} : { maxTokens: model.maxTokens },
    ...model.input === undefined ? {} : { inputModalities: model.input },
  }))
}
