import { randomUUID } from "node:crypto"

import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  PromptRequest,
  SessionConfigOption,
  SessionModeState,
  SessionUpdate,
  ToolCallContent,
  ToolKind,
} from "@agentclientprotocol/sdk"
import type {
  AideError,
  AideEvent,
  Part,
  Request,
  ToolPart,
  Turn,
} from "@workspace/contracts"

import { CoreServiceError } from "../../services/errors"
import { pathsOutsideBoundary } from "../../workspace/paths"
import { createEventBus } from "../event-bus"
import { messageText, type SendTurnInput } from "../types"
import {
  acpSession,
  antigravityRequestError,
  controlRequest,
  type AntigravityClient,
} from "./client"

type PendingPermission = {
  request: Extract<Request, { kind: "permission" }>
  resolve: (response: RequestPermissionResponse) => void
}

type ActiveTurn = {
  turn: Turn & { assistantMessageId: string }
  nextIndex: number
  text?: Extract<Part, { type: "text" | "reasoning" }>
  tools: Map<string, ToolPart>
  permissions: Map<string, PendingPermission>
  cancelling: boolean
  done?: Promise<void>
}

type SessionEvent = Extract<
  AideEvent,
  {
    type:
      | "part.upserted"
      | "part.delta"
      | "request.opened"
      | "request.resolved"
      | "request.cancelled"
      | "turn.completed"
      | "turn.failed"
      | "turn.interrupted"
  }
>

type SessionEventPayload<T = SessionEvent> = T extends SessionEvent
  ? Pick<T, "type" | "data">
  : never

const cancelledPermission: RequestPermissionResponse = {
  outcome: { outcome: "cancelled" },
}

const toolCategories: Partial<Record<ToolKind, ToolPart["category"]>> = {
  read: "file_read",
  edit: "file_write",
  delete: "file_write",
  move: "file_write",
  search: "search",
  execute: "shell",
  fetch: "web",
}

function toolDiff(content: ToolCallContent[] | null | undefined) {
  return content
    ?.flatMap((item) =>
      item.type === "diff"
        ? [
            item.path,
            ...(item.oldText?.split("\n").map((line) => `- ${line}`) ?? []),
            ...item.newText.split("\n").map((line) => `+ ${line}`),
          ]
        : []
    )
    .join("\n")
}

export function createAntigravitySession(
  client: AntigravityClient,
  instanceId: string,
  sessionId: string,
  nativeSessionId: string,
  directory: string,
  initial: {
    configOptions?: SessionConfigOption[] | null
    modes?: SessionModeState | null
  }
) {
  const bus = createEventBus()
  let active: ActiveTurn | undefined
  let sequence = 0
  let configOptions = initial.configOptions ?? []
  let modes = initial.modes

  const emit = (
    turn: ActiveTurn,
    event: SessionEventPayload,
    partId?: string
  ) => {
    bus.publish({
      ...event,
      schemaVersion: 1,
      eventId: randomUUID(),
      timestamp: new Date().toISOString(),
      delivery:
        event.type === "part.delta"
          ? { durable: false, streamOrdinal: ++sequence }
          : { durable: true, sequence: ++sequence },
      scope: {
        kind: "session",
        projectId: "antigravity",
        sessionId,
        turnId: turn.turn.id,
        messageId: turn.turn.assistantMessageId,
        ...(partId ? { partId } : {}),
      },
      instanceId,
      driver: "antigravity",
    } as SessionEvent)
  }

  const upsert = (turn: ActiveTurn, part: Part) => {
    emit(turn, { type: "part.upserted", data: { part } }, part.id)
  }

  const cancelPermission = (turn: ActiveTurn, id: string) => {
    const pending = turn.permissions.get(id)
    if (!pending) return
    turn.permissions.delete(id)
    emit(turn, {
      type: "request.cancelled",
      data: { request: { ...pending.request, status: "cancelled" } },
    })
    pending.resolve(cancelledPermission)
  }

  const cancelPermissions = (turn: ActiveTurn) => {
    for (const id of turn.permissions.keys()) cancelPermission(turn, id)
  }

  const finish = (
    turn: ActiveTurn,
    status: "completed" | "interrupted" | "failed",
    error?: AideError
  ) => {
    if (active !== turn) return
    cancelPermissions(turn)
    if (turn.text) upsert(turn, turn.text)
    for (const part of turn.tools.values()) {
      if (part.status === "pending" || part.status === "running") {
        upsert(turn, { ...part, status: "failed" })
      }
    }
    active = undefined
    emit(turn, {
      type: `turn.${status}`,
      data: {
        turn: {
          ...turn.turn,
          status,
          endedAt: new Date().toISOString(),
          ...(error ? { error } : {}),
        },
      },
    })
  }

  return {
    client,
    directory,
    sessionId,
    bus,
    update(update: SessionUpdate) {
      if (update.sessionUpdate === "config_option_update") {
        configOptions = update.configOptions
      }
      if (update.sessionUpdate === "current_mode_update" && modes) {
        modes = { ...modes, currentModeId: update.currentModeId }
      }
      const turn = active
      if (!turn?.done) return
      const messageId = turn.turn.assistantMessageId
      if (
        update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk"
      ) {
        if (update.content.type !== "text" || !update.content.text) return
        const type =
          update.sessionUpdate === "agent_message_chunk" ? "text" : "reasoning"
        const text = update.content.text
        if (turn.text?.type === type) {
          turn.text = { ...turn.text, text: turn.text.text + text }
          const partId = turn.text.id
          emit(
            turn,
            {
              type: "part.delta",
              data: { partId, messageId, field: type, text },
            },
            partId
          )
          return
        }
        if (turn.text) upsert(turn, turn.text)
        const index = turn.nextIndex++
        const part: NonNullable<ActiveTurn["text"]> = {
          type,
          id: `${messageId}-${index}`,
          messageId,
          index,
          text,
        }
        turn.text = part
        upsert(turn, part)
      } else if (
        update.sessionUpdate === "tool_call" ||
        update.sessionUpdate === "tool_call_update"
      ) {
        const previous = turn.tools.get(update.toolCallId)
        if (turn.text) upsert(turn, turn.text)
        turn.text = undefined
        const index = previous?.index ?? turn.nextIndex++
        const output =
          update.content
            ?.flatMap((item) =>
              item.type === "content" && item.content.type === "text"
                ? [item.content.text]
                : []
            )
            .join("\n") || toolDiff(update.content)
        const part: ToolPart = {
          ...previous,
          type: "tool",
          id: `${messageId}-${index}`,
          messageId,
          index,
          name: update.name || update.title || previous?.name || "Tool",
          category: update.kind
            ? (toolCategories[update.kind] ?? "other")
            : (previous?.category ?? "other"),
          status:
            update.status === "in_progress"
              ? "running"
              : (update.status ?? previous?.status ?? "pending"),
          ...(update.rawInput === undefined ? {} : { input: update.rawInput }),
          ...(output ? { output } : {}),
        }
        turn.tools.set(update.toolCallId, part)
        upsert(turn, part)
      }
    },
    async permission(
      { toolCall, options }: RequestPermissionRequest,
      signal: AbortSignal
    ): Promise<RequestPermissionResponse> {
      const turn = active
      if (!turn?.done || turn.cancelling || options.length === 0)
        return cancelledPermission
      const outsidePaths = await pathsOutsideBoundary(directory, [
        ...(toolCall.locations?.map(({ path }) => path) ?? []),
        ...(toolCall.content?.flatMap((item) =>
          item.type === "diff" ? [item.path] : []
        ) ?? []),
      ]).catch(() => [])
      if (active !== turn || turn.cancelling || signal.aborted)
        return cancelledPermission
      const diff = toolDiff(toolCall.content)
      const detail =
        typeof toolCall.rawInput === "string"
          ? toolCall.rawInput
          : JSON.stringify(toolCall.rawInput, null, 2)
      const request: PendingPermission["request"] = {
        id: randomUUID(),
        sessionId,
        turnId: turn.turn.id,
        kind: "permission",
        status: "open",
        payload: {
          kind: "permission",
          toolName: toolCall.name || toolCall.title || "Tool",
          title: toolCall.title || "Allow tool call?",
          ...(detail ? { detail } : {}),
          ...(diff ? { diff } : {}),
          ...(outsidePaths.length
            ? { boundary: { projectDirectory: directory, outsidePaths } }
            : {}),
          options: options.map(({ optionId, name }) => ({
            id: optionId,
            label: name,
          })),
        },
      }
      return new Promise((resolve) => {
        const onAbort = () => cancelPermission(turn, request.id)
        signal.addEventListener("abort", onAbort, { once: true })
        turn.permissions.set(request.id, {
          request,
          resolve(response) {
            signal.removeEventListener("abort", onAbort)
            resolve(response)
          },
        })
        emit(turn, { type: "request.opened", data: { request } })
      })
    },
    respond(request: Request) {
      const turn = active
      const pending = turn?.permissions.get(request.id)
      if (!turn || !pending)
        throw new CoreServiceError(
          "request_not_open",
          "Antigravity permission is no longer open."
        )
      const resolution =
        request.kind === "permission" ? request.resolution : undefined
      if (
        !resolution ||
        !pending.request.payload.options.some(
          ({ id }) => id === resolution.optionId
        )
      ) {
        throw new CoreServiceError(
          "invalid_resolution",
          "Choose one of the offered permission options."
        )
      }
      turn.permissions.delete(request.id)
      emit(turn, {
        type: "request.resolved",
        data: {
          request: { ...pending.request, status: "resolved", resolution },
        },
      })
      pending.resolve({
        outcome: { outcome: "selected", optionId: resolution.optionId },
      })
    },
    async send(input: SendTurnInput) {
      if (active)
        throw new CoreServiceError(
          "session_busy",
          "Antigravity is already running a turn."
        )
      const turn: ActiveTurn = {
        turn: {
          id: input.turnId,
          sessionId,
          seq: 0,
          status: "running",
          execution: input.execution,
          commandId: input.commandId,
          userMessageId: input.userMessage.id,
          assistantMessageId: `${input.turnId}-assistant`,
        },
        nextIndex: 0,
        tools: new Map(),
        permissions: new Map(),
        cancelling: false,
      }
      active = turn
      const { model, interactionMode, options } = input.execution.selection
      const setOption = async (
        selector: SessionConfigOption | undefined,
        value: string
      ) => {
        if (active !== turn) return
        if (!selector || selector.type !== "select") {
          throw new CoreServiceError(
            "execution_option_unavailable",
            `Antigravity cannot select ${value} in this session.`
          )
        }
        if (selector.currentValue === value) return
        const response = await client.agent.request(
          acpSession.setConfigOption,
          {
            sessionId: nativeSessionId,
            configId: selector.id,
            value,
          },
          controlRequest()
        )
        configOptions = response.configOptions
      }
      try {
        await setOption(
          configOptions.find(
            (option) => option.category === "model" || option.id === "model"
          ),
          model.modelId
        )
        if (interactionMode && active === turn) {
          const selector = configOptions.find(
            (option) => option.category === "mode" || option.id === "mode"
          )
          if (selector) {
            await setOption(selector, interactionMode)
          } else if (modes && modes.currentModeId !== interactionMode) {
            await client.agent.request(
              acpSession.setMode,
              { sessionId: nativeSessionId, modeId: interactionMode },
              controlRequest()
            )
            modes = { ...modes, currentModeId: interactionMode }
          } else if (!modes) {
            throw new CoreServiceError(
              "interaction_mode_unavailable",
              "Antigravity did not expose session modes."
            )
          }
        }
        for (const [id, value] of Object.entries(options)) {
          await setOption(
            configOptions.find((option) => option.id === id),
            value
          )
        }
      } catch (error) {
        if (active !== turn) return
        active = undefined
        throw antigravityRequestError(
          error,
          new CoreServiceError(
            "execution_option_unavailable",
            "Antigravity could not apply the selected model or settings. Refresh the model list and try again.",
            true
          )
        )
      }
      if (active !== turn) return
      const text = messageText(input.userMessage).text
      const prompt: PromptRequest["prompt"] = [
        ...(input.handoff
          ? [{ type: "text" as const, text: input.handoff.content }]
          : []),
        { type: "text" as const, text },
      ]
      turn.done = client.agent
        .request(acpSession.prompt, { sessionId: nativeSessionId, prompt })
        .then(
          ({ stopReason }) => {
            if (stopReason === "cancelled") return finish(turn, "interrupted")
            if (stopReason === "end_turn" || stopReason === "refusal")
              return finish(turn, "completed")
            finish(turn, "failed", {
              code: "antigravity_turn_limit",
              message: `Antigravity stopped: ${stopReason.replaceAll("_", " ")}.`,
              retryable: false,
              instanceId,
            })
          },
          (error: unknown) => {
            const failure = antigravityRequestError(
              error,
              new CoreServiceError(
                "antigravity_prompt_failed",
                "Antigravity did not complete the prompt. Check the CLI logs for details.",
                true
              )
            )
            finish(turn, "failed", { ...failure.aideError, instanceId })
          }
        )
    },
    async interrupt(turnId: string) {
      const turn = active
      if (!turn || turn.turn.id !== turnId) return
      turn.cancelling = true
      if (!turn.done) return finish(turn, "interrupted")
      cancelPermissions(turn)
      await client.agent.notify(acpSession.cancel, {
        sessionId: nativeSessionId,
      })
      const signal = AbortSignal.timeout(10_000)
      await new Promise<void>((resolve, reject) => {
        const timeout = () =>
          reject(
            new CoreServiceError(
              "antigravity_cancel_timeout",
              "Antigravity did not confirm cancellation.",
              true
            )
          )
        signal.addEventListener("abort", timeout, { once: true })
        void turn.done!.then(() => {
          signal.removeEventListener("abort", timeout)
          resolve()
        })
      })
    },
    close() {
      if (active) {
        finish(active, "failed", {
          code: "antigravity_disconnected",
          message: "Antigravity disconnected during the turn.",
          retryable: true,
          instanceId,
        })
      }
      bus.close()
    },
  }
}
