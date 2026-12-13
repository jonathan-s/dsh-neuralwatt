/**
 * Route-scoped tool offering.
 *
 * A Neuralwatt-only tool must not appear for a step routed elsewhere, and the
 * tool registry decides visibility per Agent rather than per registration: the
 * tool is registered once in an {@link AgentToolRegistry} included by this
 * plugin's scope, and each Agent's set is replaced whenever that Agent's
 * current route changes. The check is synchronous because the condition is the
 * route name alone — no credential or provider probe is involved.
 *
 * @module dsh-neuralwatt-provider/tools
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'

/** The appends that can change an Agent's current route. */
const ROUTE_EVENTS = new Set(['model/selection', 'request/header'])

/**
 * Register one tool that each Agent sees only while its current route is
 * `route`. Existing Agents are checked at mount, a new Agent is checked when it
 * is created, and a recorded selection or request re-checks the owning Agent.
 * @param ctx - plugin context providing the tool registry and the agent registry.
 * @param tool - the tool definition to offer.
 * @param route - the provider id whose Agents see the tool.
 * @returns the registry holding the tool; `get(tool.name, agent)` reports whether that Agent currently has it.
 */
export function offerWhenRouted(ctx: Context, tool: ToolDefinition, route: string): AgentToolRegistry {
  const registry = new AgentToolRegistry()
  ctx.effect(() => registry.register(tool), `llm-neuralwatt.${tool.name}`)
  ctx.effect(() => ctx.tools.include(registry), `llm-neuralwatt.${tool.name}.include`)
  // The route each Agent was last offered the tool under, so an unrelated
  // append (another model/selection that resolves to the same provider) is free.
  const offered = new WeakMap<Agent, string | undefined>()
  const check = (agent: Agent): void => {
    const provider = agent.model.current()?.provider
    if (offered.get(agent) === provider) return
    offered.set(agent, provider)
    registry.set(agent, provider === route ? [tool.name] : [])
  }
  ctx.on('agent/created', ({ agent }) => {
    check(agent)
    return undefined
  })
  ctx.on('session/event', (session, event) => {
    if (!ROUTE_EVENTS.has(event.type)) return
    const agent = ctx.agents.get(session.id)
    if (agent !== undefined) check(agent)
  })
  for (const agent of ctx.agents.list()) check(agent)
  return registry
}
