/**
 * Answering "which models can this route serve?" for the configuration
 * surface's model-discovery action.
 *
 * A route this adapter ships is answered from its own catalog with no network
 * call — the cached catalog carries the context windows and output caps a
 * listing endpoint does not always disclose, and refills itself in the
 * background (see `model-cache`). Only a draft route the adapter does not
 * describe is interrogated over the wire at `GET {baseURL}/models`, the
 * OpenAI-compatible listing Neuralwatt serves; that reply is candidate metadata
 * a surface may offer for adoption.
 *
 * @module dsh-neuralwatt-provider/discovery
 */
import { normalizeApiKey } from '@deepseek-ai/dsh-credentials'
import { LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm'
import type { LlmDiscoveredModel, LlmModelDiscoveryOperation } from '@deepseek-ai/dsh-llm'
import type { Catalog } from './catalog.js'
import { parseModelListing } from './listing.js'
import { ROUTE } from './routes.js'

/** Largest model-listing reply accepted; an endpoint is a caller-supplied URL. */
export const MAX_DISCOVERY_BYTES = 4 * 1024 * 1024

/** One exact-path name for the route this adapter registers. */
export { ROUTE }

/** Requested model-list path, appended to the configured endpoint root. */
const MODELS_PATH = '/models'

/** Re-exported projection for callers that already import this module. */
export { parseModelListing }

/**
 * Read one listing reply, refusing bytes beyond the ceiling.
 * @param response - provider reply.
 * @param url - URL named in diagnostics.
 * @returns the decoded body text.
 */
async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): LlmError =>
    new LlmError(`${url} answered with more than ${MAX_DISCOVERY_BYTES} bytes`, 'DISCOVERY_FAILED')
  const declared = Number(response.headers.get('content-length') ?? Number.NaN)
  if (Number.isFinite(declared) && declared > MAX_DISCOVERY_BYTES) throw oversized()
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_DISCOVERY_BYTES) throw oversized()
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {
      // Cancel after a drained or abandoned read is cleanup; the reply is already decided.
    })
  }
  const body = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new TextDecoder().decode(body)
}

/** One listing read: the endpoint root and the credential to present. */
export interface ModelListingRequest {
  /** Endpoint root without a trailing slash. */
  baseURL: string
  /** One-shot credential, already resolved from configuration. */
  apiKey?: string | undefined
  /** Cancels the read. */
  signal?: AbortSignal | undefined
}

/**
 * Read and decode one `GET {baseURL}/models` reply.
 * @param request - the endpoint root and credential to use.
 * @returns the decoded JSON body.
 */
export async function requestModelListing(request: ModelListingRequest): Promise<unknown> {
  const baseURL = request.baseURL.replace(/\/+$/, '')
  const url = `${baseURL}${MODELS_PATH}`
  const headers = new Headers({ accept: 'application/json' })
  for (const [name, value] of Object.entries(attributionHeaders())) headers.set(name, value)
  if (request.apiKey !== undefined && request.apiKey.length > 0) {
    const checked = normalizeApiKey(request.apiKey)
    if (!checked.ok) {
      throw new LlmError(
        checked.reason === 'empty'
          ? `${ROUTE}: the discovery API key is blank`
          : `${ROUTE}: the discovery API key contains characters no HTTP header can carry`,
        'INVALID_CREDENTIAL',
      )
    }
    headers.set('authorization', `Bearer ${checked.value}`)
  }
  let response: Response
  try {
    response = await fetch(url, {
      method: 'GET',
      headers,
      ...request.signal === undefined ? {} : { signal: request.signal },
    })
  } catch (error) {
    if (request.signal?.aborted === true) throw new LlmError(`${ROUTE}: model discovery aborted`, 'ABORTED', { cause: error })
    throw new LlmError(`${ROUTE}: could not reach ${url}`, 'DISCOVERY_FAILED', { cause: error })
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new LlmError(
      `${url} answered ${response.status}${response.status === 401 || response.status === 403 ? '; check the API key' : ''}`,
      'DISCOVERY_FAILED',
    )
  }
  let text: string
  try {
    text = await readBounded(response, url)
  } catch (error) {
    if (request.signal?.aborted === true) throw new LlmError(`${ROUTE}: model discovery aborted`, 'ABORTED', { cause: error })
    throw error
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch (error) {
    throw new LlmError(`${url} did not answer with JSON`, 'DISCOVERY_FAILED', { cause: error })
  }
  return body
}

/**
 * Interrogate one draft endpoint, or answer from the cached catalog.
 * @param request - the endpoint, protocol, and one-shot credential to use.
 * @param catalog - the route's own model registry.
 * @returns advertised models in endpoint order.
 */
export async function discoverModels(
  request: LlmModelDiscoveryOperation,
  catalog: Catalog,
): Promise<readonly LlmDiscoveredModel[]> {
  if (request.provider === ROUTE) return catalog.discover(ROUTE)
  const baseURL = (request.baseURL ?? '').replace(/\/+$/, '')
  if (baseURL.length === 0) {
    throw new LlmError(
      `${ROUTE}: model discovery needs a baseURL for a route the shipped catalog does not describe`,
      'DISCOVERY_FAILED',
    )
  }
  const body = await requestModelListing({
    baseURL,
    ...request.apiKey === undefined ? {} : { apiKey: request.apiKey },
    ...request.signal === undefined ? {} : { signal: request.signal },
  })
  return parseModelListing(body)
}
