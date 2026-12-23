// The agent card and task types of the open Agent2Agent (A2A) protocol, and a conformance check. New file: nothing in Loki speaks an agent to agent protocol.
// Read from the published specification, version 1.0.0 (https://a2a-protocol.org/latest/specification/), JSON-RPC binding: methods SendMessage, GetTask,
// CancelTask; TaskState and Role enum names; AgentCard required fields; error codes of sections 5.4 and 9.5. Streaming and push are not offered.
import type { CheckResult } from "../runner/box/conformance.ts";

export const A2A_VERSION = "1.0";
export type TaskState =
  | "TASK_STATE_UNSPECIFIED" | "TASK_STATE_SUBMITTED" | "TASK_STATE_WORKING" | "TASK_STATE_COMPLETED" | "TASK_STATE_FAILED"
  | "TASK_STATE_CANCELED" | "TASK_STATE_INPUT_REQUIRED" | "TASK_STATE_REJECTED" | "TASK_STATE_AUTH_REQUIRED";
export type Role = "ROLE_UNSPECIFIED" | "ROLE_USER" | "ROLE_AGENT";
/** Exactly one of text, raw, url or data. */
export interface Part { text?: string; raw?: string; url?: string; data?: unknown; metadata?: Record<string, unknown>; filename?: string; mediaType?: string }
export interface Message { messageId: string; contextId?: string; taskId?: string; role: Role; parts: Part[]; metadata?: Record<string, unknown> }
export interface TaskStatus { state: TaskState; message?: Message; timestamp?: string }
export interface Artifact { artifactId: string; name?: string; description?: string; parts: Part[] }
export interface Task { id: string; contextId?: string; status: TaskStatus; artifacts?: Artifact[]; history?: Message[]; metadata?: Record<string, unknown> }
export interface AgentInterface { url: string; protocolBinding: string; protocolVersion: string }
export interface AgentSkill { id: string; name: string; description: string; tags: string[]; examples?: string[] }
export interface AgentCard {
  name: string; description: string; supportedInterfaces: AgentInterface[]; version: string;
  capabilities: { streaming?: boolean; pushNotifications?: boolean; extendedAgentCard?: boolean };
  securitySchemes?: Record<string, { httpAuthSecurityScheme: { scheme: string } }>;
  defaultInputModes: string[]; defaultOutputModes: string[]; skills: AgentSkill[];
}
export interface JsonRpcRequest { jsonrpc: "2.0"; id: string | number | null; method: string; params?: Record<string, unknown> }
export interface JsonRpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }
export const RPC = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, notFound: -32001, notCancelable: -32002, unsupported: -32004 } as const;

export function cardOf(hubAddress: string, version: string): AgentCard {
  return {
    name: "Loki",
    description: "Takes a software task for a repository, says the expected cost, and after a plain yes on the same task works it and returns the result and the pull request address.",
    supportedInterfaces: [{ url: `${hubAddress.replace(/\/+$/, "")}/v1/a2a`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    version,
    capabilities: { streaming: false, pushNotifications: false },
    securitySchemes: { hub: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
    defaultInputModes: ["text/plain"],
    defaultOutputModes: ["text/plain"],
    skills: [{ id: "task", name: "Software task", description: "Send the task as text with metadata.repo set to owner/name. Answer yes on the same task to start it.", tags: ["code", "pull request"] }],
  };
}

/** Another platform's agent against a server. Written, not run. */
export async function conformance(x: { card: AgentCard; send: (r: JsonRpcRequest) => Promise<JsonRpcResponse>; repo: string }): Promise<CheckResult[]> {
  const out: CheckResult[] = [];
  const check = async (id: number, name: string, f: () => Promise<void>): Promise<void> => {
    try { await f(); out.push({ id, name, result: "pass", why: "" }); } catch (e) { out.push({ id, name, result: "fail", why: e instanceof Error ? e.message : String(e) }); }
  };
  const must = (ok: boolean, why: string): void => { if (!ok) throw new Error(why); };
  const ask = async (method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> => x.send({ jsonrpc: "2.0", id: method, method, params });
  const message: Message = { messageId: `conformance-${Date.now()}`, role: "ROLE_USER", parts: [{ text: "Say hello in the readme" }], metadata: { repo: x.repo } };
  let id = "";
  await check(1, "the card carries its required fields", async () => {
    for (const k of ["name", "description", "supportedInterfaces", "version", "capabilities", "defaultInputModes", "defaultOutputModes", "skills"] as const) must(x.card[k] !== undefined, `no ${k}`);
  });
  await check(2, "a new task waits for input", async () => {
    const t = ((await ask("SendMessage", { message })).result as { task?: Task } | undefined)?.task;
    must(t?.status.state === "TASK_STATE_INPUT_REQUIRED", `state ${t?.status.state}`);
    id = t!.id;
  });
  await check(3, "the same message twice is one task", async () => {
    must(((await ask("SendMessage", { message })).result as { task?: Task } | undefined)?.task?.id === id, "a second task was made");
  });
  await check(4, "cancel, then get says canceled", async () => {
    await ask("CancelTask", { id });
    must(((await ask("GetTask", { id })).result as Task | undefined)?.status.state === "TASK_STATE_CANCELED", "not canceled");
  });
  await check(5, "an unknown task is not found", async () => { must((await ask("GetTask", { id: "a2a-none" })).error?.code === RPC.notFound, "no not-found error"); });
  return out;
}
