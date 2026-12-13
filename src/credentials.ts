/**
 * Credential resolution for the Neuralwatt route.
 *
 * The harness credential seam is authoritative when it is mounted, including
 * its answer "nothing is configured": falling through to another source after
 * a miss would let an unrelated ambient value authenticate a request the
 * deployment meant to authenticate differently. `resolveCredentialRef` states
 * that precedence once for every provider, and configuration never carries the
 * secret itself.
 *
 * @module dsh-neuralwatt-provider/credentials
 */
import type { Context } from '@deepseek-ai/cordis'
import { normalizeApiKey, resolveCredentialRef } from '@deepseek-ai/dsh-credentials'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { PACKAGE } from './options.js'

/** The one remediation message a missing key deserves, naming every fix. */
function missingCredential(ref: CredentialRef): LlmError {
  return new LlmError(
    `${PACKAGE}: no credential for the neuralwatt route; ${ref} is not set. Store ${ref} through the credentials`
    + ` service (the web Models page writes it), or export it in the launching environment.`,
    'MISSING_CREDENTIAL',
  )
}

/**
 * Resolve and validate the API key for one request.
 * @param ctx - plugin context, which may or may not carry a credentials service.
 * @param ref - the credential reference named by configuration.
 * @returns the trimmed, header-safe key.
 * @throws LlmError with `MISSING_CREDENTIAL` when nothing is configured, or
 *   `INVALID_CREDENTIAL` when the value cannot be sent.
 */
export async function resolveApiKey(ctx: Context, ref: CredentialRef): Promise<string> {
  const raw = await resolveCredentialRef(ctx, ref)
  if (raw === undefined) throw missingCredential(ref)
  const checked = normalizeApiKey(raw)
  if (checked.ok) return checked.value
  if (checked.reason === 'empty') throw missingCredential(ref)
  throw new LlmError(
    `${PACKAGE}: the API key resolved from ${ref} contains characters no HTTP header can carry; set ${ref} to the`
    + ' raw key alone (the web Models page writes it)',
    'INVALID_CREDENTIAL',
  )
}
