// The agent card and task types of the open Agent2Agent (A2A) protocol, and a conformance check. New file: nothing in Loki speaks an agent to agent protocol.
// Read from the published specification, version 1.0.0 (https://a2a-protocol.org/latest/specification/), JSON-RPC binding: methods SendMessage, GetTask,
// CancelTask; TaskState and Role enum names; AgentCard required fields; error codes of sections 5.4 and 9.5.
// Also read: 4.4.1 AgentCard (securitySchemes, securityRequirements) and 4.5 security objects; 8.2 and 14.3 the well known address /.well-known/agent-card.json;
// 3.1.2 and 3.1.6 and 9.4 streaming (SendStreamingMessage, SubscribeToTask, text/event-stream, StreamResponse, the stream closes at a terminal state);
// 3.1.7 to 3.1.10 and 4.3 push notification configuration (Create, Get, List, DeleteTaskPushNotificationConfig; TaskPushNotificationConfig; AuthenticationInfo;
// the POST carries a StreamResponse as application/a2a+json with "Authorization: {scheme} {credentials}").
import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import type { CheckResult } from "../runner/box/conformance.ts";
import { linkLocal } from "../util/code_host.ts";

export const CARD_PATH = "/.well-known/agent-card.json";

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
  securityRequirements?: { schemes: Record<string, { list: string[] }> }[];
  defaultInputModes: string[]; defaultOutputModes: string[]; skills: AgentSkill[];
}
export interface JsonRpcRequest { jsonrpc: "2.0"; id: string | number | null; method: string; params?: Record<string, unknown> }
export interface JsonRpcResponse { jsonrpc: "2.0"; id: string | number | null; result?: unknown; error?: { code: number; message: string } }
export interface TaskStatusUpdateEvent { taskId: string; contextId: string; status: TaskStatus; metadata?: Record<string, unknown> }
export interface TaskArtifactUpdateEvent { taskId: string; contextId: string; artifact: Artifact }
/** Exactly one of the four. */
export type StreamResponse = { task: Task } | { message: Message } | { statusUpdate: TaskStatusUpdateEvent } | { artifactUpdate: TaskArtifactUpdateEvent };
export interface AuthenticationInfo { scheme: string; credentials?: string }
export interface TaskPushNotificationConfig { id?: string; taskId?: string; url: string; token?: string; authentication?: AuthenticationInfo }
export const RPC = { parse: -32700, request: -32600, method: -32601, params: -32602, internal: -32603, notFound: -32001, notCancelable: -32002, unsupported: -32004 } as const;

const PRIVATE = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) PRIVATE.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8], ["64:ff9b::", 96], ["2002::", 16]] as const) PRIVATE.addSubnet(net, bits, "ipv6");

/** Whether an address is private, loopback, link-local or unspecified: nothing on the internet reaches it. "::" leads the unspecified, loopback and IPv4 carrying forms. */
export const nearIp = (ip: string): boolean => linkLocal(ip) || (isIP(ip) === 6 ? ip.startsWith("::") || PRIVATE.check(ip, "ipv6") : PRIVATE.check(ip, "ipv4"));

/** May a push notification be sent to this address. https only; the name is resolved now and the caller sends to the returned ip, so a later answer of the
 *  name server changes nothing. Every address the name resolves to must be public. */
export async function safePushAddress(url: string): Promise<{ ok: true; ip: string } | { ok: false; why: string }> {
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, why: "the address is not a URL" }; }
  if (u.protocol !== "https:") return { ok: false, why: "a push address must be https" };
  if (u.username || u.password) return { ok: false, why: "a push address carries no user or password" };
  const host = u.hostname.replace(/^\[|\]$/g, "");
  let found: string[];
  try { found = isIP(host) ? [host] : (await lookup(host, { all: true })).map((a) => a.address); } catch { return { ok: false, why: `${host} does not resolve` }; }
  const bad = found.find(nearIp);
  if (!found.length || bad) return { ok: false, why: `${host} is a private, loopback, link-local or unspecified address` };
  return { ok: true, ip: found[0]! };
}

/** One POST to the address safePushAddress resolved, so the name is asked once; the TLS name and the Host header stay the given host. No redirect is followed.
 *  `safe` is asked before the send; it is a parameter so a test can answer for a name. */
export async function postPublic(url: string, headers: Record<string, string>, data: string, signal?: AbortSignal, safe = safePushAddress): Promise<{ status: number } | { refused: string }> {
  const to = await safe(url);
  if (!to.ok) return { refused: to.why };
  const u = new URL(url), host = u.hostname.replace(/^\[|\]$/g, "");
  return new Promise((done, fail) => {
    const req = request({ host: to.ip, port: u.port || 443, path: `${u.pathname}${u.search}`, method: "POST", ...(isIP(host) ? {} : { servername: host }),
      headers: { ...headers, host: u.host, "content-length": String(Buffer.byteLength(data)) } },
      (res) => { res.resume(); done({ status: res.statusCode ?? 0 }); });
    // ended here and not by the request's own signal option, which on Bun can leave the request without an answer
    const stop = (): void => { fail(new Error("no answer in time")); req.destroy(); };
    if (signal?.aborted) return stop();
    signal?.addEventListener("abort", stop, { once: true });
    req.on("close", () => signal?.removeEventListener("abort", stop));
    req.on("error", fail);
    req.end(data);
  });
}

export function cardOf(hubAddress: string, version: string, serves: { streaming: boolean; pushNotifications: boolean }): AgentCard {
  return {
    name: "Loki",
    description: "Takes a software task for a repository, says the expected cost, and after a plain yes on the same task works it and returns the result and the pull request address.",
    supportedInterfaces: [{ url: `${hubAddress.replace(/\/+$/, "")}/v1/a2a`, protocolBinding: "JSONRPC", protocolVersion: A2A_VERSION }],
    version,
    capabilities: { ...serves },
    securitySchemes: { hub: { httpAuthSecurityScheme: { scheme: "Bearer" } } },
    securityRequirements: [{ schemes: { hub: { list: [] } } }],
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
    for (const k of ["name", "description", "supportedInterfaces", "version", "capabilities", "securitySchemes", "securityRequirements", "defaultInputModes", "defaultOutputModes", "skills"] as const) must(x.card[k] !== undefined, `no ${k}`);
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
    const task = (await ask("GetTask", { id })).result as Task | undefined;
    must(task?.id === id && task.status.state === "TASK_STATE_CANCELED", "the requested task was not returned as canceled");
  });
  await check(5, "an unknown task is not found", async () => { must((await ask("GetTask", { id: "a2a-none" })).error?.code === RPC.notFound, "no not-found error"); });
  return out;
}
