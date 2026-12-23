// The chat door's shapes and calls. New file: no lib module owned chat.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export type ChatMark = "stand-in" | "real" | "not run";
export interface ThreadAnswer { lines: { id: string; who: string; person: string | null; kind: string; text: string; at: string }[]; say: string; mark: ChatMark }
export interface PeopleAnswer { people: { adapter: string; chat_user: string; person: string; by: string; at: string }[]; /** who may be matched */ members: { id: string; label: string }[]; adapter: string | null; say: string; mark: ChatMark; can: { change: boolean } }
export interface ChatTestAnswer { checks: { id: number; name: string; result: "pass" | "fail" | "not_run"; why: string }[]; say: string; mark: ChatMark }

export type DoorKey = "signing_ref" | "token_ref" | "app_token_ref";
export interface ChatDoorAnswer {
  adapter: string; mode: "socket" | "signed"; signing_ref: string; token_ref: string; app_token_ref: string;
  /** Each key this mode needs and where it comes from; never its value. */
  keys: { key: DoorKey; label: string; help: string; from: "kept here" | "from the environment" | "missing" }[];
  bot_name: string | null; address: string | null; manifest: string; setup_url: string | null; /** the seven steps in the chat system's own words */ steps: string[];
  last_test: string | null; mark: string; say: string; can: { change: boolean; keys: boolean };
}

export const getDoor = (): Promise<ChatDoorAnswer> => hubGet<ChatDoorAnswer>("/v1/chat/door");
export const putDoor = (d: { mode: "socket" | "signed" } & Partial<Record<DoorKey, string>>): Promise<ChatDoorAnswer> => sendJson<ChatDoorAnswer>("PUT", "/v1/chat/door", d);
export const keepDoorKey = (key: DoorKey, value: string): Promise<ChatDoorAnswer> => sendJson<ChatDoorAnswer>("PUT", `/v1/chat/door/key/${key}`, { value });
export const forgetDoorKey = (key: DoorKey): Promise<ChatDoorAnswer> => sendJson<ChatDoorAnswer>("DELETE", `/v1/chat/door/key/${key}`, {});
export const getThread = (work: string): Promise<ThreadAnswer> => hubGet<ThreadAnswer>(`/v1/chat/thread?work=${encodeURIComponent(work)}`);
export const getPeople = (): Promise<PeopleAnswer> => hubGet<PeopleAnswer>("/v1/chat/people");
export const matchPerson = (chat_user: string, person: string): Promise<PeopleAnswer> => sendJson<PeopleAnswer>("PUT", "/v1/chat/people", { chat_user, person });
export const unmatchPerson = (chat_user: string, adapter: string): Promise<PeopleAnswer> => sendJson<PeopleAnswer>("DELETE", "/v1/chat/people", { chat_user, adapter });
export const testChat = (): Promise<ChatTestAnswer> => sendJson<ChatTestAnswer>("POST", "/v1/chat/test", {});
