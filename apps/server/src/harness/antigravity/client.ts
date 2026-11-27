import { spawn } from "node:child_process"
import { stat } from "node:fs/promises"
import { Readable, Writable } from "node:stream"

import {
  ClientApp,
  methods,
  ndJsonStream,
  PROTOCOL_VERSION,
  RequestError,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
} from "@agentclientprotocol/sdk"

import { CoreServiceError } from "../../services/errors"

export const acpSession = methods.agent.session
export const controlRequest = () => ({
  cancellationSignal: AbortSignal.timeout(30_000),
  stopWaitingOnCancel: true,
})

export async function requireAntigravityDirectory(directory: string) {
  try {
    if ((await stat(directory)).isDirectory()) return
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      throw new CoreServiceError(
        "antigravity_workspace_unavailable",
        `Antigravity cannot access the workspace at "${directory}".`
      )
    }
  }
  throw new CoreServiceError(
    "antigravity_workspace_missing",
    `The Antigravity workspace at "${directory}" no longer exists or is not a directory.`
  )
}

export function antigravityRequestError(
  error: unknown,
  fallback: CoreServiceError
) {
  if (error instanceof CoreServiceError) return error
  if (error instanceof RequestError) {
    if (error.code === RequestError.authRequired().code) {
      return new CoreServiceError(
        "antigravity_auth_required",
        "Sign in with agy or agy acp --login, then refresh Antigravity.",
        true
      )
    }
    if (error.code === RequestError.resourceNotFound().code) {
      return new CoreServiceError(
        "antigravity_resource_missing",
        "Antigravity could not find the requested session or resource.",
        true
      )
    }
  }
  return fallback
}

export function startAntigravityClient(
  executable: string,
  cwd: string,
  onUpdate: (notification: SessionNotification) => void,
  onPermission: (
    request: RequestPermissionRequest,
    signal: AbortSignal
  ) => Promise<RequestPermissionResponse>
) {
  const child = spawn(executable, ["acp", "--process-per-session"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
  })
  const connection = new ClientApp()
    .onNotification(methods.client.session.update, ({ params }) =>
      onUpdate(params)
    )
    .onRequest(methods.client.session.requestPermission, ({ params, signal }) =>
      onPermission(params, signal)
    )
    .connect(
      ndJsonStream(
        Writable.toWeb(child.stdin),
        Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>
      )
    )

  let closed = false
  let killTimer: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    if (closed) return
    closed = true
    connection.close()
    child.kill()
    killTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL")
      }
    }, 2_000)
    killTimer.unref()
  }
  child.on("error", (error: NodeJS.ErrnoException) => {
    connection.close(
      new CoreServiceError(
        "antigravity_launch_failed",
        error.code === "ENOENT"
          ? "Could not launch agy. Install Antigravity CLI or set its executable path."
          : "Could not launch Antigravity CLI.",
        false
      )
    )
  })
  child.once("close", () => {
    clearTimeout(killTimer)
    closed = true
    connection.close()
  })
  void connection.closed.then(stop, stop)

  const ready = connection.agent
    .request(
      methods.agent.initialize,
      {
        protocolVersion: PROTOCOL_VERSION,
        clientInfo: { name: "aide", version: "1.0.0" },
      },
      controlRequest()
    )
    .then((response) => {
      if (response.protocolVersion !== PROTOCOL_VERSION) {
        throw new CoreServiceError(
          "antigravity_protocol_unsupported",
          `Antigravity returned unsupported ACP version ${response.protocolVersion}.`
        )
      }
      return response
    })
    .catch(async (error: unknown) => {
      stop()
      // A workspace can be removed between validation and spawn. Both a missing
      // executable and a missing cwd are reported as ENOENT by the OS.
      await requireAntigravityDirectory(cwd)
      throw antigravityRequestError(
        error,
        new CoreServiceError(
          "antigravity_acp_unavailable",
          "Antigravity closed the ACP connection or did not respond. Check that agy acp --help works.",
          true
        )
      )
    })

  return {
    agent: connection.agent,
    ready,
    stop,
    get closed() {
      return closed
    },
  }
}

export type AntigravityClient = ReturnType<typeof startAntigravityClient>
