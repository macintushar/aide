import { randomUUID } from "node:crypto"
import { homedir } from "node:os"
import { resolve } from "node:path"

import {
  type AvailableCommand,
  type InitializeResponse,
  type McpServer,
  type NewSessionResponse,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk"
import type {
  HarnessCapabilities,
  HarnessInventory,
  InstanceAuth,
  McpServerConfig,
  SelectOption,
} from "@workspace/contracts"
import { z } from "zod"

import {
  defaultResolutionEnvironment,
  resolveCommandPath,
} from "../../config/paths"
import { CoreServiceError } from "../../services/errors"
import type { HarnessAdapter, InstanceHandle, NativeSession } from "../types"
import {
  acpSession,
  antigravityRequestError,
  controlRequest,
  requireAntigravityDirectory,
  startAntigravityClient,
  type AntigravityClient,
} from "./client"
import { createAntigravitySession } from "./session"

const configSchema = z.strictObject({
  executable: z.string().trim().min(1).optional(),
})
const driver = "antigravity"
const inventoryTtlMs = 30_000

type Session = ReturnType<typeof createAntigravitySession>
type Runtime = {
  client: AntigravityClient
  inventory?: { expires: number; value: Promise<HarnessInventory> }
  probe?: Map<string, AvailableCommand[]>
}
type Instance = {
  executable: string
  directory: string
  auth: InstanceAuth
  initialized?: InitializeResponse
  runtimes: Map<string, Runtime>
  sessions: Map<string, Session>
  mcpServers: Record<string, McpServerConfig>
}

function capabilities(
  instance: Instance | undefined,
  interactionModes: SelectOption[] = []
): HarnessCapabilities {
  const mcp = instance?.initialized?.agentCapabilities?.mcpCapabilities
  return {
    inventoryScope: "directory",
    agentSelection: false,
    interactionModes,
    sessionModelSwitch: "in-session",
    steer: false,
    interrupt: true,
    permissions: true,
    userInput: false,
    reasoningParts: true,
    commands: true,
    mcp: {
      stdio: true,
      http: mcp?.http === true,
      sse: mcp?.sse === true,
      inProcess: false,
      runtimeReconfigure: false,
    },
  }
}

function choices(option: SessionConfigOption) {
  if (option.type !== "select") return []
  return option.options
    .flatMap((item) => ("options" in item ? item.options : [item]))
    .map((item) => ({
      id: item.value,
      label: item.name,
      isDefault: item.value === option.currentValue,
      description: item.description,
    }))
}

function toInventory(
  instanceId: string,
  instance: Instance,
  session: NewSessionResponse,
  commands: AvailableCommand[]
): HarnessInventory {
  const options = session.configOptions ?? []
  const model = options.find(
    (option) => option.category === "model" || option.id === "model"
  )
  const mode = options.find(
    (option) => option.category === "mode" || option.id === "mode"
  )
  const models = model ? choices(model) : []
  const interactionModes = mode
    ? choices(mode).map(({ id, label, isDefault }) => ({
        id,
        label,
        isDefault,
      }))
    : (session.modes?.availableModes ?? []).map(({ id, name }) => ({
        id,
        label: name,
        isDefault: id === session.modes?.currentModeId,
      }))
  const optionDescriptors = options.flatMap((option) => {
    if (option === model || option === mode || option.type !== "select")
      return []
    return [
      {
        id: option.id,
        label: option.name,
        type: "select" as const,
        options: choices(option).map(({ id, label, isDefault }) => ({
          id,
          label,
          isDefault,
        })),
        defaultValue: option.currentValue,
      },
    ]
  })
  return {
    instanceId,
    driver,
    revision: randomUUID(),
    discoveredAt: new Date().toISOString(),
    stale: false,
    capabilities: capabilities(instance, interactionModes),
    auth: instance.auth,
    models: models.map((option) => ({
      modelId: option.id,
      displayName: option.label,
      isDefault: option.isDefault,
      ...(option.description ? { description: option.description } : {}),
      optionDescriptors,
    })),
    agents: [],
    interactionModes,
    commands: commands
      .map(({ name, description, input }) => ({
        name: name.replace(/^\//, ""),
        description,
        ...(input?.hint ? { argumentHint: input.hint } : {}),
      }))
      .filter(({ name }) => name.length > 0),
  }
}

function mcpServersFor(instance: Instance): McpServer[] {
  const { mcp } = capabilities(instance)
  return Object.entries(instance.mcpServers).flatMap(
    ([name, server]): McpServer[] => {
      if (server.type === "stdio") {
        return [
          {
            name,
            command: server.command,
            args: server.args ?? [],
            env: Object.entries(server.env ?? {}).map(([name, value]) => ({
              name,
              value,
            })),
          },
        ]
      }
      if (
        (server.type === "http" || server.type === "sse") &&
        mcp[server.type]
      ) {
        return [
          {
            type: server.type,
            name,
            url: server.url,
            headers: Object.entries(server.headers ?? {}).map(
              ([name, value]) => ({ name, value })
            ),
          },
        ]
      }
      return []
    }
  )
}

export function createAntigravityAdapter(): HarnessAdapter {
  const instances = new Map<InstanceHandle, Instance>()
  const requireInstance = (handle: InstanceHandle) => {
    const instance = instances.get(handle)
    if (!instance)
      throw new CoreServiceError(
        "instance_not_started",
        "Antigravity is not running."
      )
    return instance
  }
  const requireSession = (handle: InstanceHandle, native: NativeSession) => {
    const session = requireInstance(handle).sessions.get(native.nativeSessionId)
    if (!session)
      throw new CoreServiceError(
        "native_session_not_found",
        "Antigravity session is not open."
      )
    return session
  }

  function runtimeFor(instance: Instance, directory: string): Runtime {
    const existing = instance.runtimes.get(directory)
    if (existing && !existing.client.closed) return existing
    const client = startAntigravityClient(
      instance.executable,
      directory,
      ({ sessionId, update }) => {
        const session = instance.sessions.get(sessionId)
        if (session?.client === client) session.update(update)
        if (update.sessionUpdate === "available_commands_update") {
          if (runtime.probe && runtime.probe.size < 32) {
            runtime.probe.set(sessionId, update.availableCommands)
          }
        }
      },
      (request, signal) => {
        const session = instance.sessions.get(request.sessionId)
        if (session?.client === client)
          return session.permission(request, signal)
        return Promise.resolve({ outcome: { outcome: "cancelled" } })
      }
    )
    const runtime: Runtime = { client }
    instance.runtimes.set(directory, runtime)
    return runtime
  }

  function sessionError(instance: Instance, error: unknown, message: string) {
    const failure = antigravityRequestError(
      error,
      new CoreServiceError("antigravity_session_unavailable", message, true)
    )
    if (failure.aideError.code === "antigravity_auth_required") {
      instance.auth = { status: "unauthenticated" }
    }
    return failure
  }

  async function closeNative(runtime: Runtime, nativeSessionId: string) {
    const { agentCapabilities } = await runtime.client.ready
    if (agentCapabilities?.sessionCapabilities?.close) {
      await runtime.client.agent.request(
        acpSession.close,
        { sessionId: nativeSessionId },
        controlRequest()
      )
    }
  }

  function stop(handle: InstanceHandle) {
    const instance = instances.get(handle)
    if (!instance) return
    instances.delete(handle)
    for (const session of instance.sessions.values()) session.close()
    for (const runtime of instance.runtimes.values()) runtime.client.stop()
  }

  function remember(
    instance: Instance,
    sessionId: string,
    nativeSessionId: string,
    session: Session
  ) {
    for (const [id, previous] of instance.sessions) {
      if (previous.sessionId !== sessionId) continue
      previous.close()
      instance.sessions.delete(id)
      const runtime = instance.runtimes.get(previous.directory)
      if (
        id !== nativeSessionId &&
        runtime?.client === previous.client &&
        !previous.client.closed
      ) {
        void closeNative(runtime, id).catch(() => undefined)
      }
    }
    instance.sessions.set(nativeSessionId, session)
  }

  return {
    driver,
    configSchema,
    capabilities(handle) {
      // Instance snapshots also ask for inventory scope before a process exists.
      return capabilities(instances.get(handle))
    },
    async start({ instance: config, projectDirectory }) {
      const { executable } = configSchema.parse(config.config ?? {})
      const handle: InstanceHandle = { instanceId: config.instanceId, driver }
      const instance: Instance = {
        executable: resolveCommandPath(
          executable ?? "agy",
          defaultResolutionEnvironment()
        ),
        directory: resolve(projectDirectory ?? homedir()),
        auth: { status: "unknown" },
        runtimes: new Map(),
        sessions: new Map(),
        mcpServers: {},
      }
      instances.set(handle, instance)
      try {
        await requireAntigravityDirectory(instance.directory)
        instance.initialized = await runtimeFor(instance, instance.directory)
          .client.ready
        return handle
      } catch (error) {
        stop(handle)
        throw error
      }
    },
    async stop({ handle }) {
      stop(handle)
    },
    async dispose({ handle }) {
      stop(handle)
    },
    async health({ handle }) {
      const instance = instances.get(handle)
      if (!instance) return { status: "stopped", auth: { status: "unknown" } }
      const connected =
        instance.runtimes.get(instance.directory)?.client.closed === false
      return {
        status: connected ? "ready" : "degraded",
        installed: true,
        version: instance.initialized?.agentInfo?.version,
        auth: instance.auth,
      }
    },
    async discover({ handle, directory }) {
      const instance = requireInstance(handle)
      const cwd = resolve(directory ?? instance.directory)
      await requireAntigravityDirectory(cwd)
      const runtime = runtimeFor(requireInstance(handle), cwd)
      if (runtime.inventory && runtime.inventory.expires > Date.now())
        return runtime.inventory.value
      const value = (async () => {
        const probe = new Map<string, AvailableCommand[]>()
        try {
          await runtime.client.ready
          runtime.probe = probe
          const session = await runtime.client.agent.request(
            acpSession.new,
            { cwd, mcpServers: [] },
            controlRequest()
          )
          try {
            // Some agents announce slash commands after responding to session/new.
            if (!probe.has(session.sessionId)) {
              await new Promise<void>((done) => setTimeout(done, 150))
            }
            instance.auth = { status: "authenticated" }
            const inventory = toInventory(
              handle.instanceId,
              instance,
              session,
              probe.get(session.sessionId) ?? []
            )
            if (!inventory.models.length) {
              throw new CoreServiceError(
                "antigravity_models_unavailable",
                "Antigravity did not report any models for this workspace. Check your CLI version and account."
              )
            }
            return inventory
          } finally {
            void closeNative(runtime, session.sessionId).catch(() => undefined)
          }
        } catch (error) {
          throw sessionError(
            instance,
            error,
            "Antigravity could not read the model inventory."
          )
        } finally {
          if (runtime.probe === probe) runtime.probe = undefined
        }
      })()
      runtime.inventory = { expires: Date.now() + inventoryTtlMs, value }
      void value.catch(() => {
        if (runtime.inventory?.value === value) runtime.inventory = undefined
      })
      return value
    },
    async openSession({ handle, sessionId, projectDirectory }) {
      const directory = resolve(projectDirectory)
      await requireAntigravityDirectory(directory)
      const instance = requireInstance(handle)
      const runtime = runtimeFor(instance, directory)
      try {
        await runtime.client.ready
        const session = await runtime.client.agent.request(
          acpSession.new,
          { cwd: directory, mcpServers: mcpServersFor(instance) },
          controlRequest()
        )
        instance.auth = { status: "authenticated" }
        remember(
          instance,
          sessionId,
          session.sessionId,
          createAntigravitySession(
            runtime.client,
            handle.instanceId,
            sessionId,
            session.sessionId,
            directory,
            session
          )
        )
        return { nativeSessionId: session.sessionId }
      } catch (error) {
        throw sessionError(
          instance,
          error,
          "Antigravity could not open a session."
        )
      }
    },
    async resumeSession({
      handle,
      sessionId,
      nativeSessionId,
      projectDirectory,
    }) {
      const instance = requireInstance(handle)
      const previous = instance.sessions.get(nativeSessionId)
      const directory = resolve(
        projectDirectory ?? previous?.directory ?? instance.directory
      )
      await requireAntigravityDirectory(directory)
      requireInstance(handle)
      if (
        previous &&
        (previous.directory !== directory || previous.sessionId !== sessionId)
      ) {
        throw new CoreServiceError(
          "native_session_mismatch",
          "Antigravity session belongs to a different workspace."
        )
      }
      if (previous && !previous.client.closed) return { nativeSessionId }
      const runtime = runtimeFor(instance, directory)
      try {
        const { agentCapabilities } = await runtime.client.ready
        const params = {
          cwd: directory,
          sessionId: nativeSessionId,
          mcpServers: mcpServersFor(instance),
        }
        const method = agentCapabilities?.sessionCapabilities?.resume
          ? acpSession.resume
          : acpSession.load
        if (method === acpSession.load && !agentCapabilities?.loadSession) {
          throw new CoreServiceError(
            "session_resume_unsupported",
            "Antigravity did not advertise session resumption."
          )
        }
        const session = await runtime.client.agent.request(
          method,
          params,
          controlRequest()
        )
        remember(
          instance,
          sessionId,
          nativeSessionId,
          createAntigravitySession(
            runtime.client,
            handle.instanceId,
            sessionId,
            nativeSessionId,
            directory,
            session ?? {}
          )
        )
        return { nativeSessionId }
      } catch (error) {
        throw sessionError(
          instance,
          error,
          "Antigravity could not resume the session."
        )
      }
    },
    async send(input) {
      await requireSession(input.handle, input.nativeSession).send(input)
    },
    async interrupt({ handle, nativeSession, turnId }) {
      await requireSession(handle, nativeSession).interrupt(turnId)
    },
    async respondToPermission({ handle, nativeSession, request }) {
      requireSession(handle, nativeSession).respond(request)
    },
    async respondToInput() {
      throw new CoreServiceError(
        "input_unsupported",
        "Antigravity does not expose input forms in Aide."
      )
    },
    async setMcpServers({ handle, servers }) {
      requireInstance(handle).mcpServers = servers
    },
    async mcpStatus({ handle }) {
      // ACP configures these on session creation and has no MCP status method.
      return Object.keys(requireInstance(handle).mcpServers).map((name) => ({
        name,
        connected: false,
        error: {
          code: "mcp_status_unavailable",
          message: `Antigravity does not report connection status for "${name}".`,
          retryable: false,
        },
      }))
    },
    events({ handle, nativeSession }) {
      requireInstance(handle)
      if (nativeSession)
        return requireSession(handle, nativeSession).bus.subscribe()
      return (async function* () {})()
    },
  }
}
