import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { aideEventSchema, type ResolvedExecution } from "@workspace/contracts"
import { afterEach, expect, it } from "vitest"

import { createAntigravityAdapter } from "."

// A separate process checks the real ACP framing, callback routing and cwd.
const fakeAgy = String.raw`
import { createInterface } from "node:readline";
const send = (body) => console.log(JSON.stringify({ jsonrpc: "2.0", ...body }));
const update = (sessionId, change) => send({ method: "session/update", params: { sessionId, update: change } });
const configOptions = [
  { id: "model", name: "Model", category: "model", type: "select", currentValue: "fast",
    options: [{ value: "fast", name: "Fast" }, { value: "pro", name: "Pro" }] },
  { id: "effort", name: "Thinking level", category: "thought_level", type: "select", currentValue: "low",
    options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
];
let nextSession = 0;
let prompt;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result: permission } = JSON.parse(line);
  const reply = (result) => send({ id, result });
  if (method === "initialize") {
    reply({ protocolVersion: 1, agentInfo: { name: "agy-test", version: "1.0.0" },
      agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { close: {}, resume: {} } } });
  } else if (method === "session/new") {
    if (params.cwd !== process.cwd() || process.argv[2] !== "acp") process.exit(1);
    const sessionId = "native-" + ++nextSession;
    reply({ sessionId, configOptions });
    update(sessionId, { sessionUpdate: "available_commands_update",
      availableCommands: [{ name: "help", description: "Show help" }] });
  } else if (method === "session/resume") {
    if (params.cwd !== process.cwd()) process.exit(1);
    if (params.sessionId === "native-2") reply({ configOptions });
    else send({ id, error: { code: -32002, message: "Resource not found", data: { sessionId: params.sessionId } } });
  } else if (method === "session/set_config_option") {
    configOptions.find((option) => option.id === params.configId).currentValue = params.value;
    reply({ configOptions });
  } else if (method === "session/close") {
    reply({});
  } else if (method === "session/prompt") {
    if (configOptions[0].currentValue !== "pro" || configOptions[1].currentValue !== "high") process.exit(1);
    const sessionId = params.sessionId;
    prompt = { id, sessionId };
    if (params.prompt.at(-1).text === "cancel me") continue;
    if (params.prompt.map((block) => block.text).join(":") !== "previous context:hello") process.exit(1);
    update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking" } });
    update(sessionId, { sessionUpdate: "tool_call", toolCallId: "tool", title: "List files", kind: "read" });
    send({ id: "permission", method: "session/request_permission", params: {
      sessionId, toolCall: { toolCallId: "tool", title: "List files" },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow once" }],
    } });
  } else if (method === "session/cancel") {
    send({ id: prompt.id, result: { stopReason: "cancelled" } });
  } else if (id === "permission") {
    if (permission?.outcome?.optionId !== "allow") process.exit(1);
    const { id, sessionId } = prompt;
    update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: "tool", status: "completed" });
    for (const text of ["Hel", "lo"]) {
      update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    }
    send({ id, result: { stopReason: "end_turn" } });
  }
}
`

const execution: ResolvedExecution = {
  selection: {
    instanceId: "test-agy",
    driver: "antigravity",
    model: { modelId: "pro" },
    options: { effort: "high" },
  },
  display: { instanceName: "Antigravity", modelName: "Pro", options: {} },
  inventoryRevision: "test",
}

const adapter = createAntigravityAdapter()
const instance = {
  instanceId: "test-agy",
  driver: "antigravity" as const,
  enabled: true,
  autoStart: false,
}
let directory: string | undefined
let handle: Awaited<ReturnType<typeof adapter.start>> | undefined

afterEach(async () => {
  if (handle) await adapter.dispose({ handle })
  if (directory) await rm(directory, { recursive: true, force: true })
  handle = undefined
  directory = undefined
})

it.skipIf(process.platform === "win32")(
  "discovers Antigravity, streams and approves a turn, then resumes and interrupts",
  async () => {
    directory = await realpath(await mkdtemp(join(tmpdir(), "aide-agy-")))
    const executable = join(directory, "fake-agy.mjs")
    await writeFile(executable, `#!${process.execPath}\n${fakeAgy}`, {
      mode: 0o700,
    })
    const config = {
      instance: { ...instance, config: { executable } },
      projectDirectory: directory,
    }
    handle = await adapter.start(config)
    const inventory = await adapter.discover({ handle, directory })
    await expect(
      adapter.discover({ handle, directory: join(directory, "missing") })
    ).rejects.toMatchObject({
      aideError: { code: "antigravity_workspace_missing" },
    })
    expect(inventory.models.map(({ modelId }) => modelId)).toEqual([
      "fast",
      "pro",
    ])
    expect(
      inventory.models[1]?.optionDescriptors[0]?.options.map(({ id }) => id)
    ).toEqual(["low", "high"])
    expect(inventory.commands?.map(({ name }) => name)).toContain("help")
    expect(inventory.auth.status).toBe("authenticated")
    const sessionId = "aide-session"
    const nativeSession = await adapter.openSession({
      handle,
      sessionId,
      projectDirectory: directory,
      execution,
    })
    const stream = adapter.events({ handle, nativeSession })
    const createdAt = new Date().toISOString()
    const userMessage = (text: string) => ({
      id: "user",
      sessionId,
      role: "user" as const,
      seq: 1,
      execution,
      createdAt,
      parts: [
        {
          id: "user-text",
          messageId: "user",
          type: "text" as const,
          index: 0,
          text,
        },
      ],
    })
    await adapter.send({
      handle,
      nativeSession,
      turnId: "turn",
      commandId: "send",
      execution,
      userMessage: userMessage("hello"),
      handoff: {
        id: "handoff",
        turnId: "turn",
        instanceId: instance.instanceId,
        nativeSessionId: nativeSession.nativeSessionId,
        role: "handoff",
        fromMessageSeq: 0,
        throughMessageSeq: 0,
        content: "previous context",
        createdAt,
      },
    })
    const events = []
    for await (const rawEvent of stream) {
      const event = aideEventSchema.parse(rawEvent)
      events.push(event)
      if (
        event.type === "request.opened" &&
        event.data.request.kind === "permission"
      ) {
        await adapter.respondToPermission({
          handle,
          nativeSession,
          request: {
            ...event.data.request,
            status: "resolved",
            resolution: { kind: "permission", optionId: "allow" },
          },
        })
      }
      if (event.type === "turn.completed" || event.type === "turn.failed") break
    }
    expect(events.at(-1)?.type).toBe("turn.completed")
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "part.upserted",
        data: {
          part: expect.objectContaining({ type: "text", text: "Hello" }),
        },
      })
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "part.upserted",
        data: {
          part: expect.objectContaining({ type: "tool", status: "completed" }),
        },
      })
    )
    expect(events.map(({ type }) => type)).toContain("part.delta")
    await adapter.stop({ handle })
    await expect(adapter.health({ handle })).resolves.toMatchObject({
      status: "stopped",
    })
    handle = await adapter.start(config)
    await expect(
      adapter.resumeSession({
        handle,
        sessionId,
        nativeSessionId: "missing",
        projectDirectory: directory,
      })
    ).rejects.toMatchObject({
      aideError: { code: "antigravity_resource_missing" },
    })
    const resumed = await adapter.resumeSession({
      handle,
      sessionId,
      nativeSessionId: nativeSession.nativeSessionId,
      projectDirectory: directory,
    })
    const iterator = adapter
      .events({ handle, nativeSession: resumed })
      [Symbol.asyncIterator]()
    await adapter.send({
      handle,
      nativeSession: resumed,
      turnId: "second",
      commandId: "send-2",
      execution,
      userMessage: userMessage("cancel me"),
    })
    await adapter.interrupt({
      handle,
      nativeSession: resumed,
      turnId: "second",
    })
    expect((await iterator.next()).value?.type).toBe("turn.interrupted")
    await iterator.return?.()
  }
)

it("reports a missing agy executable", async () => {
  directory = await mkdtemp(join(tmpdir(), "aide-agy-"))
  await expect(
    adapter.start({
      instance: {
        ...instance,
        config: { executable: join(directory, "missing") },
      },
      projectDirectory: directory,
    })
  ).rejects.toMatchObject({ aideError: { code: "antigravity_launch_failed" } })
})
