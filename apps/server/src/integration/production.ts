import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

import {
  closeDb,
  getDb,
  loadConfigSecrets,
  type AideDb,
  type ConfigSecrets,
} from "../db"
import { env } from "../env"
import { createAntigravityAdapter } from "../harness/antigravity"
import { createClaudeAdapter } from "../harness/claude"
import { createOpencodeAdapter } from "../harness/opencode"
import type { HarnessAdapter } from "../harness/types"
import { loopbackOrigins } from "../security/loopback"
import { createCoreIntegration } from "./app"

export type ProductionHttpServer = {
  stop(closeActiveConnections?: boolean): void | Promise<void>
}

export type ProductionServe = (input: {
  hostname: string
  port: number
  fetch(request: Request): Response | Promise<Response>
}) => ProductionHttpServer

export type ProductionServerOptions = {
  db?: AideDb
  adapters?: HarnessAdapter[]
  hostname?: string
  port?: number
  bootstrapToken?: string
  serve?: ProductionServe
  secrets?: ConfigSecrets
}

function defaultServe(input: Parameters<ProductionServe>[0]) {
  return Bun.serve({
    ...input,
    // Session and instance SSE stay open; Bun's default 10s idle timeout 502s them.
    idleTimeout: 0,
  })
}

/** Builds the production core without binding a port or starting instances. */
export function createProductionIntegration(
  options: ProductionServerOptions = {}
) {
  const db = options.db ?? getDb()
  const adapters = options.adapters ?? [
    createOpencodeAdapter(),
    createClaudeAdapter(),
    createAntigravityAdapter(),
  ]
  const port = options.port ?? env.PORT
  const secrets = options.secrets ?? loadConfigSecrets(secretsKeyPath())
  const bootstrapToken = options.bootstrapToken ?? generateBootstrapToken()
  const integration = createCoreIntegration({
    db,
    adapters,
    auth: {
      bootstrapToken,
      allowedOrigins: loopbackOrigins(port),
    },
    // Serving the built UI from this origin is what makes the logged
    // sign-in URL work; without a build present, stay API-only.
    ...(webDistRoot() ? { staticRoot: webDistRoot() } : {}),
    configSecrets: secrets,
    trackWorkspaceChanges: true,
    checkpoints: true,
    worktreeRoot: worktreeRoot(),
    logUsage: (entry) => {
      const { usage } = entry
      console.info(
        `[aide] usage turn=${entry.turnId} session=${entry.sessionId} instance=${entry.instanceId} model=${entry.model} status=${entry.status} input=${usage.inputTokens ?? 0} output=${usage.outputTokens ?? 0} cacheRead=${usage.cacheReadTokens ?? 0} cacheWrite=${usage.cacheWriteTokens ?? 0}${usage.reasoningTokens === undefined ? "" : ` reasoning=${usage.reasoningTokens}`}${usage.costUsd === undefined ? "" : ` costUsd=${usage.costUsd.toFixed(6)}`}`
      )
    },
  })
  return { integration, bootstrapToken, ownsDb: options.db === undefined }
}

/** Built web app next to the server package, when it has been built. */
function webDistRoot(): string | undefined {
  const dist = fileURLToPath(new URL("../../../web/dist", import.meta.url))
  return existsSync(dist) ? dist : undefined
}

/**
 * The bootstrap credential is generated fresh every boot and surfaced in the
 * logs as a one-click URL; it never lives in the environment.
 */
function generateBootstrapToken(): string {
  return randomBytes(32).toString("hex")
}

export function bootstrapUrl(hostname: string, port: number, token: string) {
  return `http://${hostname === "0.0.0.0" ? "127.0.0.1" : hostname}:${port}/?authToken=${token}`
}

/** Session worktrees live next to Aide's database, never inside a project. */
function worktreeRoot(): string {
  return env.DB_FILE_NAME === ":memory:"
    ? join(process.cwd(), "data", "worktrees")
    : join(dirname(resolve(env.DB_FILE_NAME)), "worktrees")
}

function secretsKeyPath(): string {
  return env.DB_FILE_NAME === ":memory:"
    ? "aide-config.key"
    : join(dirname(env.DB_FILE_NAME), "aide-config.key")
}

export async function startProductionServer(
  options: ProductionServerOptions = {}
) {
  const hostname = options.hostname ?? env.HOST
  const port = options.port ?? env.PORT
  const { integration, bootstrapToken, ownsDb } =
    createProductionIntegration(options)
  const serve = options.serve ?? defaultServe

  // Binding is deliberately the first lifecycle action: health/config reads are
  // available while independently supervised harnesses are still starting.
  const http = serve({
    hostname,
    port,
    fetch: (request) => integration.app.fetch(request),
  })

  console.log(
    `[aide] ready — open ${bootstrapUrl(hostname, port, bootstrapToken)} to sign in`
  )

  const effective = integration.services.config.effective()
  integration.services.config.emitInstanceFailures(effective.failures)
  integration.supervisor.boot(effective)
  const unrecoveredTurns =
    await integration.services.turns.reconcileRunningTurns()
  for (const turn of unrecoveredTurns) {
    console.warn("[aide] could not recover a running turn after restart", {
      turnId: turn.id,
      sessionId: turn.sessionId,
      instanceId: turn.execution.selection.instanceId,
      driver: turn.execution.selection.driver,
      detail: turn.error?.detail,
    })
  }

  let shutdownPromise: Promise<void> | undefined
  const shutdown = () => {
    shutdownPromise ??= (async () => {
      await Promise.resolve(http.stop(false))
      await integration.supervisor.shutdown()
      if (ownsDb) closeDb()
    })()
    return shutdownPromise
  }

  return {
    ...integration,
    hostname,
    port,
    http,
    shutdown,
  }
}

export async function runProductionServer(
  options: ProductionServerOptions = {}
) {
  const server = await startProductionServer(options)
  const shutdown = () => {
    void server.shutdown()
  }
  process.once("SIGINT", shutdown)
  process.once("SIGTERM", shutdown)
  return server
}
