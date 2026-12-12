/** Declarative Agent capability sets, activation and session binding. */
import type { ProjectionHandle } from '@deepseek-ai/dsh-session-projection'
import { Context, Service } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { bindScopeParent, createScope, scopeOf, scopeParentOf, type Scope, type ScopeKey, type ScopeParentBinding } from '@deepseek-ai/dsh-scope'
import { stringifyEntryYaml } from '@deepseek-ai/cordis-plugin-include'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'
// Type-only: the optional `settings` service this registry keeps off the generated pages.
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-tools'
import type { AgentPresetDocument, AgentPresetRoster } from './types.ts'
import { entryListProblem, type PresetDefinition } from './definition.ts'
import type { AgentPreset, Config } from './preset.ts'
import { agentPresetProjectionDefinition, agentPresetSelectableProjectionDefinition } from './session.ts'
import { auditRows, leakedServices, mountPreset, serviceForMount, type PresetMount } from './mount.ts'
import { activeCompositionModules, definitionComposition, type AgentPresetComposition, type AgentPresetInspection } from './composition-inventory.ts'

export { agentPresetProjectionDefinition } from './session.ts'
export { entryListProblem, type PresetDefinition } from './definition.ts'
export { auditRows, leakedServices, type PresetMount, type RowAudit } from './mount.ts'
export type { AgentPresetInspection } from './composition-inventory.ts'
export type { AgentPreset, Config } from './preset.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    agentPresets: AgentPresetRegistry
  }
}

interface Generation {
  scope: Scope
  key: ScopeKey
  mount: PresetMount
  users: number
  record: Definition
  workspace?: ScopeKey
}
interface Definition {
  config: PresetDefinition
  context: Context
  broken?: string
  mounts: Map<ScopeKey | undefined, Promise<Generation>>
}
interface Binding {
  parent: ScopeParentBinding
  generation?: Generation
  placement?: PresetPlacement
}

/** Workspace lease transferred to the preset registry for one Agent. */
export interface PresetPlacement {
  /** Scope identity shared by Agents in this workspace. */
  readonly key: ScopeKey
  /** Workspace context that owns mounted preset plugins. */
  readonly ctx: Context
  /** Release the retained workspace after the Agent composition is torn down. */
  release(): Promise<void>
}

/** Registry of YAML-declared presets and the revisions live Agents retain. */
export class AgentPresetRegistry extends TypertRemoteService {
  static inject = ['loader', 'sessionProjections', 'agents']
  static Config = z.object({
    default: z.string(),
    selectedDefault: z.string().volatile(),
  })
  private agentPresetProjectionHandle!: ProjectionHandle<string | null>
  private selectableProjectionHandle!: ProjectionHandle<'unrecorded' | 'recorded' | 'started'>
  private readonly owner: Context
  private readonly definitions = new Map<string, Definition>()
  private readonly generations = new Map<ScopeKey, Generation>()
  private readonly bindings = new WeakMap<ScopeKey, Binding>()
  private readonly switches = new Map<string, Promise<unknown>>()

  constructor(ctx: Context, public config: Config) {
    super(ctx, 'agentPresets')
    this.owner = ctx
  }

  protected async [Service.init](): Promise<void> {
    const ctx = this.owner
    this.agentPresetProjectionHandle = await ctx.sessionProjections.register(agentPresetProjectionDefinition)
    this.selectableProjectionHandle = await ctx.sessionProjections.register(agentPresetSelectableProjectionDefinition)
    ctx.inject(['settings'], (child) => { child.effect(() => child.settings.configure({ auto: false }, ctx.fiber)) })
    ctx.on('session/event', (session, event) => {
      if (event.type === 'agent-preset/selected') ctx.emit('agent-preset/selected', session.id, event.data.agentPreset)
    })
    // `running` is entered before the driver appends `turn/start`, so the record precedes the turn it covers.
    ctx.on('agent/status', ({ agent, status }) => { if (status === 'running') this.recordComposition(agent) })
  }

  /**
   * Record the preset an Agent is composed under when its Session's log names none, so
   * the turn about to start runs under a logged composition. The agent event dispatch
   * contains a failed append; the driver's own `turn/start` append then reports the Session.
   * @param agent - Agent entering `running`.
   */
  private recordComposition(agent: Agent): void {
    const composed = this.composedPreset(agent.ctx)
    if (composed === undefined || this.agentPresetProjectionHandle.stateOf(agent.session) !== null) return
    agent.session.append('agent-preset/selected', { agentPreset: composed })
  }

  /** Default preset for a subsequently created session; undefined when the deployment configures none. */
  get defaultId(): string | undefined { return this.config.selectedDefault.get() ?? this.config.default }

  /** The requested preset, or the default for a caller that names none. */
  private requested(id: string | undefined): string {
    const wanted = id ?? this.defaultId
    if (wanted === undefined) {
      throw new RemoteError('agent-preset/no-default', 'No default agent preset is configured. Specify a preset or configure `default`.', {
        available: [...this.definitions.keys()],
      })
    }
    return wanted
  }

  /**
   * Read the preset recorded for a Session, including selections no longer in the roster.
   * @param session - Session whose committed preset selection is read.
   * @returns the recorded preset, or null when none was selected.
   */
  presetForSession(session: Session): string | null {
    return this.agentPresetProjectionHandle.stateOf(session)
  }

  /** Register a declaration; mount it on first Agent or cold inspection use.
   * @param definition - preset identity, metadata and child plugin declarations.
   * @returns an asynchronous disposer that unregisters the declaration and collects unused mounts.
   */
  register(definition: PresetDefinition): Promise<() => Promise<void>> {
    if (!definition.id.trim()) return Promise.reject(new Error('Preset id must not be empty'))
    if (this.definitions.has(definition.id)) return Promise.reject(new Error(`Duplicate agent preset: ${definition.id}`))
    const record: Definition = { config: definition, context: this.ctx, mounts: new Map() }
    const broken = entryListProblem(definition.plugins)
    if (broken !== undefined) record.broken = broken
    this.definitions.set(definition.id, record)
    return Promise.resolve(async () => {
      if (this.definitions.get(definition.id) !== record) return
      this.definitions.delete(definition.id)
      for (const generation of this.generations.values()) {
        if (generation.record === record) await this.collect(generation)
      }
    })
  }

  private forget(generation: Generation): boolean {
    if (!this.generations.delete(generation.key)) return false
    generation.record.mounts.delete(generation.workspace)
    return true
  }

  private async collect(generation: Generation): Promise<void> {
    if (generation.users !== 0 || !this.forget(generation)) return
    await generation.scope.dispose()
  }

  private async retain(id?: string, placement?: PresetPlacement): Promise<Generation> {
    const wanted = this.requested(id)
    for (;;) {
      const record = this.definitions.get(wanted)
      if (record === undefined) throw new RemoteError('agent-preset/not-found', `Unknown agent preset: ${wanted}`,
        { agentPreset: wanted, available: [...this.definitions.keys()] })
      if (record.broken !== undefined) throw new RemoteError('agent-preset/invalid', record.broken,
        { agentPreset: wanted, reason: record.broken })
      const workspace = placement?.key
      let pending = record.mounts.get(workspace)
      if (pending === undefined) {
        pending = this.mountGeneration(record, placement)
        record.mounts.set(workspace, pending)
        void pending.catch(() => { record.mounts.delete(workspace) })
      }
      const generation = await pending
      if (this.definitions.get(wanted) !== record || !this.generations.has(generation.key)) {
        await this.collect(generation)
        continue
      }
      generation.users++
      return generation
    }
  }

  private async mountGeneration(record: Definition, placement?: PresetPlacement): Promise<Generation> {
    const key: ScopeKey = {}
    const scope = createScope(placement?.ctx ?? this.owner, key,
      placement === undefined ? undefined : { parent: placement.key })
    try {
      const context = scope.ctx.extend({ baseUrl: record.context.baseUrl })
      const mount = await mountPreset(context, record.config.id, record.config.plugins)
      let audit = await auditRows(mount.tree)
      if (audit.pending.length > 0) {
        await this.owner.loader.await()
        audit = await auditRows(mount.tree)
      }
      if (audit.pending.length > 0 || audit.failed.length > 0) {
        throw new Error([...audit.failed, ...audit.pending].join('\n'))
      }
      const generation: Generation = { scope, key, mount, users: 0, record,
        ...(placement === undefined ? {} : { workspace: placement.key }) }
      context.effect(() => {
        this.generations.set(key, generation)
        return () => { this.forget(generation) }
      }, 'agent-preset.mount')
      return generation
    } catch (error) {
      await scope.dispose()
      const reason = error instanceof Error ? error.message : String(error)
      throw new RemoteError('agent-preset/invalid', reason, { agentPreset: record.config.id, reason })
    }
  }

  private generationFor(ctx: Context): Generation | undefined {
    const key = scopeOf(ctx)
    const parent = key === undefined ? undefined : scopeParentOf(key)
    return parent === undefined ? undefined : this.generations.get(parent)
  }

  /** Inspect retained revisions, or the exact revision an Agent joined.
   * @param ctx - optional Agent context; omission includes all retained revisions.
   * @returns detached module references and isolation diagnostics; no match returns an empty list.
   */
  inspectCompositions(ctx?: Context): AgentPresetInspection[] {
    const joined = ctx === undefined ? undefined : this.generationFor(ctx)
    const generations = ctx === undefined ? [...this.generations.values()] : joined === undefined ? [] : [joined]
    return generations.map(({ mount }) => ({
      id: mount.presetId,
      modules: activeCompositionModules(mount.tree),
      leakedServices: leakedServices(this.owner, mount.fiber),
    }))
  }

  /** Read every declared preset, including malformed plugin lists.
   * @returns Display metadata and loading diagnostics.
   */
  list(): Promise<AgentPreset[]> {
    const rows = [...this.definitions.values()].map((record) => {
      const { broken } = record
      return {
        id: record.config.id,
        ...(record.config.name === undefined ? {} : { name: record.config.name }),
        ...(record.config.description === undefined ? {} : { description: record.config.description }),
        ...(record.config.order === undefined ? {} : { order: record.config.order }),
        ...(broken === undefined ? {} : { broken }),
      }
    })
    return Promise.resolve(rows.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || a.id.localeCompare(b.id)))
  }

  /** Read the selection roster.
   * @returns Current presets, each marked when it is the default.
   */
  @Remote('list')
  async remoteExportList(): Promise<AgentPresetRoster> {
    const defaultId = this.defaultId
    return { presets: (await this.list()).map(row => ({ ...row, isDefault: row.id === defaultId })) }
  }

  /** Resolve an identity without starting an Agent.
   * @param id Explicit preset or the current default.
   * @returns Current metadata, including errors in the declaration.
   * @throws RemoteError `agent-preset/no-default` when `id` is omitted and no default is configured.
   */
  resolve(id?: string): Promise<AgentPreset> {
    return Promise.resolve().then(() => {
      const wanted = this.requested(id)
      const record = this.definitions.get(wanted)
      if (record === undefined) throw new RemoteError('agent-preset/not-found', `Unknown agent preset: ${wanted}`,
        { agentPreset: wanted, available: [...this.definitions.keys()] })
      const { broken } = record
      return { id: wanted, ...(broken === undefined ? {} : { broken }) }
    })
  }

  /** Read one declaration's child plugin list as YAML, for viewing only.
   * @param agentPreset Preset identity.
   * @returns The declared composition beside its published metadata.
   */
  @Remote('read')
  readDocument(agentPreset: string): Promise<AgentPresetDocument> {
    const record = this.definitions.get(agentPreset)
    if (record === undefined) {
      return Promise.reject(new RemoteError('agent-preset/not-found', `Unknown agent preset: ${agentPreset}`,
        { agentPreset, available: [...this.definitions.keys()] }))
    }
    const { id, name, description, plugins } = record.config
    // The Loader's own dialect, so `!!js` conditions read as declared rather than as expression objects.
    const content = stringifyEntryYaml(plugins, { lineWidth: -1 })
    return Promise.resolve({
      agentPreset: id, content, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }),
    })
  }

  /** Transfer a workspace lease into the Agent scope before caller setup.
   * @param ctx - scoped Agent context that owns the transferred lease.
   * @param placement - retained workspace placement to release with the Agent scope.
   */
  place(ctx: Context, placement: PresetPlacement): void {
    const key = scopeOf(ctx)
    if (key === undefined) throw new Error('Agent placement requires a scoped context')
    if (this.bindings.has(key)) throw new Error('Agent is already placed')
    const binding: Binding = { parent: bindScopeParent(key, placement.key), placement }
    this.bindings.set(key, binding)
    try {
      ctx.effect(() => async () => {
        this.bindings.delete(key)
        const generation = binding.generation
        try {
          if (generation !== undefined) {
            generation.users--
            await this.collect(generation)
          }
        } finally {
          await placement.release()
        }
      }, 'agent-preset.placement')
    } catch (error) {
      this.bindings.delete(key)
      throw error
    }
  }

  private async bind(ctx: Context, generation: Generation): Promise<void> {
    const key = scopeOf(ctx)
    if (key === undefined) throw new Error('Agent preset binding requires a scoped context')
    const binding = this.bindings.get(key)
    if (binding?.generation === generation) return
    if (binding !== undefined) {
      if (binding.placement !== undefined && generation.workspace !== binding.placement.key) {
        throw new Error('Cannot bind a preset from another workspace')
      }
      binding.parent.rebind(generation.key)
      const old = binding.generation
      generation.users++
      binding.generation = generation
      if (old !== undefined) {
        old.users--
        await this.collect(old)
      }
    } else this.join(ctx, key, generation)
  }

  private join(ctx: Context, key: ScopeKey, generation: Generation): void {
    const binding: Binding = { parent: bindScopeParent(key, generation.key), generation }
    generation.users++
    this.bindings.set(key, binding)
    ctx.effect(() => async () => {
      this.bindings.delete(key)
      const current = binding.generation
      if (current !== undefined) {
        current.users--
        await this.collect(current)
      }
    }, 'agent-preset.binding')
  }

  /** Bind an unpublished Agent to the current preset revision.
   * @param ctx Agent context from its setup callback.
   * @param id Requested preset, or the default.
   * @returns Bound preset identity.
   */
  async mount(ctx: Context, id?: string): Promise<AgentPreset> {
    const key = scopeOf(ctx)
    const generation = await this.retain(id, key === undefined ? undefined : this.bindings.get(key)?.placement)
    try {
      await this.bind(ctx, generation)
      return { id: generation.mount.presetId }
    } finally {
      generation.users--
      await this.collect(generation)
    }
  }

  /** Join a child to its parent's preset. A child placed in the parent's workspace joins the
   * exact revision the parent retains; a child placed elsewhere mounts the same preset id in its
   * own workspace, so it uses that workspace's composition.
   * @param ctx Child Agent context.
   * @param parent Parent Agent context.
   * @returns Inherited preset id, the pending mount for a child in another workspace, or undefined in a preset-free composition.
   */
  composeFrom(ctx: Context, parent: Context): string | Promise<string> | undefined {
    const generation = this.generationFor(parent)
    if (generation === undefined) {
      if (parent.get('agentPresets')?.composedPreset(parent) !== undefined) {
        throw new Error('Parent preset revision is unavailable')
      }
      return undefined
    }
    const key = scopeOf(ctx)
    if (key === undefined) throw new Error('Child preset binding requires a scope')
    const binding = this.bindings.get(key)
    if (binding?.generation !== undefined) throw new Error('Child already joined a preset')
    if (binding?.placement?.key !== generation.workspace) {
      return this.mount(ctx, generation.mount.presetId).then(({ id }) => id)
    }
    if (binding !== undefined) {
      binding.parent.rebind(generation.key)
      binding.generation = generation
      generation.users++
    } else this.join(ctx, key, generation)
    return generation.mount.presetId
  }

  /** Read the preset a live Agent uses.
   * @param ctx Agent context.
   * @returns Its preset id, if bound.
   */
  composedPreset(ctx: Context): string | undefined { return this.generationFor(ctx)?.mount.presetId }

  /** Read the preset a Session's live Agent is composed under, which its log may not record yet.
   * @param agent Target Agent.
   * @returns Its preset id, or null when no preset composes it.
   */
  @Remote('composed')
  remoteComposedPreset(agent: Agent): Promise<string | null> {
    return Promise.resolve(this.composedPreset(agent.ctx) ?? null)
  }

  /** Read a service supplied inside an Agent's isolated preset group.
   * @param agent Agent whose composition is queried.
   * @param name Cordis service name.
   * @returns The service, or undefined.
   */
  serviceFor<K extends string & keyof Context>(agent: { ctx: Context }, name: K): Context[K] | undefined {
    const mount = this.generationFor(agent.ctx)?.mount
    return mount === undefined ? undefined : serviceForMount(this.owner, mount, name)
  }

  /** Rebind an Agent whose preset can still change; the caller owns that check.
   * @param ctx Agent context.
   * @param id Requested preset.
   * @returns The bound identity.
   */
  async recompose(ctx: Context, id: string): Promise<AgentPreset> {
    const preset = await this.mount(ctx, id)
    try { this.owner.emit('tools/change') }
    catch (error) { this.owner.logger.warn(`Preset tools observer: ${String(error)}`) }
    return preset
  }

  /** Select a preset while no turn is running and none has started under the
   * Session's recorded preset. A Session that records no preset stays
   * selectable whatever turns its log holds. A Session whose log records the
   * preset and whose Agent runs its current revision keeps its composition;
   * nothing is logged or announced.
   * @param agent Target Agent.
   * @param agentPreset Requested identity.
   * @returns Committed preset identity.
   * @throws RemoteError `agent-preset/locked` once the Session's preset is fixed.
   */
  @Remote('select')
  async select(agent: Agent, agentPreset: string): Promise<string> {
    const turn = (this.switches.get(agent.id) ?? Promise.resolve()).then(async () => {
      const boundary = this.owner.agents.turnBoundaryOf(agent.session)
      if (boundary.openTurnStartSeq !== null || this.selectableProjectionHandle.stateOf(agent.session) === 'started') {
        throw new RemoteError('agent-preset/locked', 'This session has already started', { sessionId: agent.id, agentPreset })
      }
      const current = this.generationFor(agent.ctx)
      if (current !== undefined && current.record === this.definitions.get(agentPreset)
        && this.agentPresetProjectionHandle.stateOf(agent.session) === agentPreset) return agentPreset
      const preset = await this.recompose(agent.ctx, agentPreset)
      agent.session.append('agent-preset/selected', { agentPreset: preset.id })
      return preset.id
    })
    const guard = turn.catch(() => undefined)
    this.switches.set(agent.id, guard)
    try { return await turn } finally {
      if (this.switches.get(agent.id) === guard) this.switches.delete(agent.id)
    }
  }

  /** Read current registrations for cold transcript presentation.
   * @param id Preset identity or the default.
   * @returns A revision lease; dispose it after the scoped read completes.
   */
  async acquireScope(id?: string): Promise<{ key: ScopeKey } & AsyncDisposable> {
    const generation = await this.retain(id)
    let disposed = false
    return { key: generation.key, [Symbol.asyncDispose]: async () => {
      if (disposed) return
      disposed = true
      generation.users--
      await this.collect(generation)
    } }
  }

  /** Read plugin rows without creating an Agent.
   * @returns Current declaration metadata and unevaluated plugin conditions.
   */
  compositionInventory(): Promise<AgentPresetComposition[]> {
    return Promise.resolve([...this.definitions.values()].map((record) => {
      const { id, name, description } = record.config
      const { broken } = record
      const read = definitionComposition(record.config.plugins, () => { throw new Error('Inactive definition') })
      return { id, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }),
        isDefault: id === this.defaultId,
        ...(broken === undefined ? {} : { broken }),
        rows: 'rows' in read ? read.rows : [] }
    }))
  }
}
export default AgentPresetRegistry
