/**
 * The route's cached model catalog.
 *
 * Reading a model list never waits on the network: the adapter answers from the
 * last fetched `GET {baseURL}/models` reply (or the checked-in catalog before
 * the first fetch), persisted under the harness cache directory. A read starts
 * one background refresh, coalesced with any refresh already in flight; a
 * completed refresh swaps the catalog and publishes `llm/models-updated`, so an
 * open selector reloads the list without a second user action.
 *
 * The listing is authoritative for availability and capacity, while the shipped
 * catalog still supplies the wire switches a listing does not disclose. A failed
 * refresh keeps the previous list; a reply scoped `public` after an authenticated
 * request is treated as a lost credential and also keeps it.
 *
 * @module dsh-neuralwatt-provider/model-cache
 */
import { readFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { LaunchEnvironmentSnapshot } from '@deepseek-ai/dsh-launch-environment'
import type { Catalog, CatalogCompat, CatalogCost, CatalogEffort, CatalogModel } from './catalog.js'
import { requestModelListing } from './discovery.js'
import type { ModelListingRequest } from './discovery.js'
import { parseListingModels } from './listing.js'
import type { ListedModel } from './listing.js'

/** On-disk schema version; a different version is ignored rather than migrated. */
const CACHE_VERSION = 1

/** File name under the harness cache directory. */
const CACHE_FILE = 'models.json'

/** Shortest gap between two automatic refreshes, in milliseconds. */
const MIN_REFRESH_INTERVAL_MS = 10_000

/** Expand a leading tilde against the operating system home. */
function expandHome(path: string): string {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve this plugin's cache file: `$DSH_HOME/cache/neuralwatt/models.json`,
 * with `$DSH_HOME` defaulting to `~/.dsh`. The `cache` category is the harness
 * home's documented home for data that can be rebuilt.
 * @param environment - the launch environment snapshot to read `DSH_HOME` from.
 * @returns the absolute cache file path.
 */
export function modelCacheFile(environment: LaunchEnvironmentSnapshot): string {
  const configured = environment.get('DSH_HOME')?.value.trim()
  const home = configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.dsh')
  return join(resolve(expandHome(home)), 'cache', 'neuralwatt', CACHE_FILE)
}

/** One value as a plain object, or `undefined`. */
function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** One positive integer. */
function positive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** One finite non-negative number. */
function amount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/** DSH modality list, absent when the stored value is not a recognized list. */
function storedInput(value: unknown): Array<'text' | 'image'> | undefined {
  if (!Array.isArray(value)) return undefined
  const modalities: Array<'text' | 'image'> = []
  if (value.includes('text')) modalities.push('text')
  if (value.includes('image')) modalities.push('image')
  return modalities.length > 0 ? modalities : undefined
}

/** Stored reasoning levels, absent when none is valid. */
function storedEfforts(value: unknown): CatalogEffort[] | undefined {
  if (!Array.isArray(value)) return undefined
  const efforts: CatalogEffort[] = []
  for (const entry of value) {
    const level = record(entry)
    if (level === undefined || typeof level.id !== 'string' || level.id.length === 0) continue
    efforts.push({
      id: level.id,
      ...typeof level.wire === 'string' ? { wire: level.wire } : {},
    })
  }
  return efforts.length > 0 ? efforts : undefined
}

/** Stored wire switches, absent when none is recognized. */
function storedCompat(value: unknown): CatalogCompat | undefined {
  const compat = record(value)
  if (compat === undefined) return undefined
  const stored: CatalogCompat = {}
  if (typeof compat.supportsReasoningEffort === 'boolean') stored.supportsReasoningEffort = compat.supportsReasoningEffort
  if (typeof compat.requiresReasoningContentOnAssistantMessages === 'boolean') {
    stored.requiresReasoningContentOnAssistantMessages = compat.requiresReasoningContentOnAssistantMessages
  }
  if (typeof compat.supportsDeveloperRole === 'boolean') stored.supportsDeveloperRole = compat.supportsDeveloperRole
  if (typeof compat.supportsUsageInStreaming === 'boolean') stored.supportsUsageInStreaming = compat.supportsUsageInStreaming
  if (compat.maxTokensField === 'max_tokens' || compat.maxTokensField === 'max_completion_tokens') {
    stored.maxTokensField = compat.maxTokensField
  }
  if (compat.thinkingFormat === 'chat-template' || compat.thinkingFormat === 'deepseek' || compat.thinkingFormat === 'openai') {
    stored.thinkingFormat = compat.thinkingFormat
  }
  if (typeof compat.requiresThinkingAsText === 'boolean') stored.requiresThinkingAsText = compat.requiresThinkingAsText
  return Object.keys(stored).length > 0 ? stored : undefined
}

/** Stored list prices, absent when incomplete. */
function storedCost(value: unknown): CatalogCost | undefined {
  const cost = record(value)
  if (cost === undefined) return undefined
  const input = amount(cost.input)
  const output = amount(cost.output)
  if (input === undefined || output === undefined) return undefined
  return {
    input,
    output,
    cacheRead: amount(cost.cacheRead) ?? 0,
    cacheWrite: amount(cost.cacheWrite) ?? 0,
  }
}

/** Read one stored catalog entry; a malformed entry discards the whole file. */
function storedModel(value: unknown): CatalogModel | undefined {
  const entry = record(value)
  if (entry === undefined) return undefined
  const id = entry.id
  const name = entry.name
  const contextWindow = positive(entry.contextWindow)
  const maxTokens = positive(entry.maxTokens)
  if (typeof id !== 'string' || id.length === 0 || typeof name !== 'string' || name.length === 0) return undefined
  if (contextWindow === undefined || maxTokens === undefined) return undefined
  const efforts = storedEfforts(entry.efforts)
  const compat = storedCompat(entry.compat)
  const cost = storedCost(entry.cost)
  return {
    id,
    name,
    contextWindow,
    maxTokens,
    input: storedInput(entry.input) ?? ['text'],
    ...efforts === undefined ? {} : { efforts },
    ...compat === undefined ? {} : { compat },
    ...cost === undefined ? {} : { cost },
  }
}

/**
 * Read one persisted payload.
 * @param value - decoded JSON.
 * @param baseURL - the endpoint the payload must describe.
 * @returns the stored entries, or `undefined` when the payload is unusable or belongs to another endpoint.
 */
function storedCatalog(value: unknown, baseURL: string): readonly CatalogModel[] | undefined {
  const payload = record(value)
  if (payload?.version !== CACHE_VERSION || payload.baseURL !== baseURL || !Array.isArray(payload.models)) {
    return undefined
  }
  const models: CatalogModel[] = []
  for (const entry of payload.models.slice(0, 500)) {
    const model = storedModel(entry)
    if (model === undefined) return undefined
    models.push(model)
  }
  return models.length > 0 ? models : undefined
}

/**
 * Merge an endpoint listing over the shipped catalog.
 *
 * The listing decides which models exist and what capacities they currently
 * report. A shipped entry keeps the wire switches a listing does not disclose;
 * a model the shipped catalog does not know still reaches the selector with the
 * facts the endpoint does publish.
 * @param listed - parsed listing entries in endpoint order.
 * @param shipped - the checked-in catalog.
 * @returns the merged entries, sorted by display name.
 */
export function mergeListing(listed: readonly ListedModel[], shipped: readonly CatalogModel[]): readonly CatalogModel[] {
  const known = new Map(shipped.map(model => [model.id, model]))
  const seen = new Set<string>()
  const models: CatalogModel[] = []
  for (const entry of listed) {
    if (!entry.chat || seen.has(entry.id)) continue
    const base = known.get(entry.id)
    const contextWindow = entry.contextWindow ?? base?.contextWindow
    if (contextWindow === undefined) continue
    const efforts = entry.efforts ?? base?.efforts
    const compat = { ...entry.compat, ...base?.compat }
    const cost = entry.cost ?? base?.cost
    seen.add(entry.id)
    models.push({
      id: entry.id,
      name: base?.name ?? entry.name,
      contextWindow,
      maxTokens: entry.maxTokens ?? base?.maxTokens ?? contextWindow,
      input: entry.input ?? base?.input ?? ['text'],
      ...efforts === undefined ? {} : { efforts },
      ...Object.keys(compat).length === 0 ? {} : { compat },
      ...cost === undefined ? {} : { cost },
    })
  }
  return models.sort((left, right) => left.name.localeCompare(right.name))
}

/** Whether two catalogs serialize to the same list. */
function sameCatalog(left: readonly CatalogModel[], right: readonly CatalogModel[]): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

/** Everything the cache needs from the mounted plugin. */
export interface ModelCacheOptions {
  /** Registry whose advertised entries this cache owns. */
  catalog: Catalog
  /** Checked-in entries, which supply metadata the listing does not disclose. */
  shipped: readonly CatalogModel[]
  /** Current endpoint root; read per refresh so a settings write applies eagerly. */
  baseURL: () => string
  /** Credential for the listing call; `undefined` means nothing is configured. */
  apiKey: () => Promise<string | undefined>
  /** Whether a refresh may contact the endpoint at all; read per refresh. */
  enabled?: (() => boolean) | undefined
  /** Cache file, or `undefined` to keep the cache in memory only. */
  cacheFile?: string | undefined
  /** Listing reader, injectable for tests. */
  fetchListing?: (request: ModelListingRequest) => Promise<unknown>
  /** Called after a refresh changes the advertised list. */
  onUpdated?: (() => void) | undefined
  /** Plugin logger. */
  logger?: { debug: (message: string) => void; warn: (message: string) => void } | undefined
  /** Clock, injectable for tests. */
  now?: (() => number) | undefined
}

/**
 * The last fetched model catalog and the refresh that keeps it current.
 *
 * Construction restores the on-disk list synchronously, so the first selector
 * read already sees it. `refresh()` never rejects: a failed or rejected refresh
 * leaves the previous list in place and resolves `false`.
 */
export class ModelCache {
  private readonly options: ModelCacheOptions
  private readonly now: () => number
  private readonly abort = new AbortController()
  private current: readonly CatalogModel[]
  private inFlight: Promise<boolean> | undefined
  private lastAttemptAt = 0

  /**
   * @param options - registry, shipped entries, credential source, and storage.
   */
  constructor(options: ModelCacheOptions) {
    this.options = options
    this.now = options.now ?? Date.now
    this.current = options.shipped
    this.restore()
  }

  /** The entries currently advertised to selectors. */
  entries(): readonly CatalogModel[] {
    return this.current
  }

  /** Stop any refresh in flight; call from the owning effect. */
  dispose(): void {
    this.abort.abort()
  }

  /**
   * Start a background refresh unless one already runs or one just finished.
   *
   * This is what a selector read calls: it never waits, and repeated reads
   * within {@link MIN_REFRESH_INTERVAL_MS} reuse the same fetched list.
   */
  warm(): void {
    if (this.inFlight !== undefined) return
    if (this.now() - this.lastAttemptAt < MIN_REFRESH_INTERVAL_MS) return
    void this.refresh()
  }

  /**
   * Refresh now.
   * @returns whether the advertised list changed.
   */
  refresh(): Promise<boolean> {
    if (this.inFlight !== undefined) return this.inFlight
    const operation = this.run().finally(() => {
      if (this.inFlight === operation) this.inFlight = undefined
    })
    this.inFlight = operation
    return operation
  }

  /** Read the endpoint and adopt its list when it is usable. */
  private async run(): Promise<boolean> {
    try {
      if (this.options.enabled !== undefined && !this.options.enabled()) return false
      const apiKey = await this.options.apiKey()
      if (apiKey === undefined) return false
      // Only a read that actually reaches the endpoint counts as an attempt, so
      // a list read made before the key was configured does not throttle the
      // first read after it is.
      this.lastAttemptAt = this.now()
      const request: ModelListingRequest = {
        baseURL: this.options.baseURL(),
        apiKey,
        signal: this.abort.signal,
      }
      const source = this.options.fetchListing ?? requestModelListing
      const body = await source(request)
      if (this.abort.signal.aborted) return false
      // An authenticated request that still answers with the public catalog has
      // lost its credential; that reply looks exactly like removed models.
      if (record(body)?.scope === 'public') {
        this.options.logger?.warn(
          'llm-neuralwatt: model listing came back public to an authenticated request; keeping the cached list',
        )
        return false
      }
      const merged = mergeListing(parseListingModels(body), this.options.shipped)
      if (merged.length === 0) {
        this.options.logger?.warn('llm-neuralwatt: model listing advertised no chat models; keeping the cached list')
        return false
      }
      if (sameCatalog(merged, this.current)) return false
      this.current = merged
      this.options.catalog.replace(merged)
      this.persist(merged)
      this.options.onUpdated?.()
      return true
    } catch (error) {
      if (this.abort.signal.aborted) return false
      this.options.logger?.debug(
        `llm-neuralwatt: model cache refresh failed: ${error instanceof Error ? error.message : String(error)}`,
      )
      return false
    }
  }

  /** Adopt the persisted list when it describes the current endpoint. */
  private restore(): void {
    const file = this.options.cacheFile
    if (file === undefined) return
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (_absent) {
      return
    }
    let decoded: unknown
    try {
      decoded = JSON.parse(text)
    } catch (_corrupt) {
      return
    }
    const models = storedCatalog(decoded, this.options.baseURL())
    if (models === undefined) return
    this.current = models
    this.options.catalog.replace(models)
  }

  /** Write the list for the next launch; a failure only costs a cold start. */
  private persist(models: readonly CatalogModel[]): void {
    const file = this.options.cacheFile
    if (file === undefined) return
    const payload = JSON.stringify({
      version: CACHE_VERSION,
      baseURL: this.options.baseURL(),
      fetchedAt: new Date().toISOString(),
      models,
    })
    void (async () => {
      try {
        await mkdir(dirname(file), { recursive: true })
        const temporary = `${file}.${process.pid}.tmp`
        await writeFile(temporary, payload, 'utf8')
        await rename(temporary, file)
      } catch (error) {
        this.options.logger?.debug(
          `llm-neuralwatt: could not write the model cache: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })()
  }
}
