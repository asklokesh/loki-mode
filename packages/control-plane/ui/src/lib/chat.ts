// The chat door's shapes and calls. New file: no lib module owned chat.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export type ChatMark = "stand-in" | "real" | "not run";
export interface ThreadAnswer { lines: { id: string; who: string; person: string | null; kind: string; text: string; at: string }[]; say: string; mark: ChatMark }
export interface PeopleAnswer { people: { adapter: string; chat_user: string; person: string; by: string; at: string }[]; adapter: string | null; say: string; mark: ChatMark; can: { change: boolean } }
export interface ChatTestAnswer { checks: { id: number; name: string; result: "pass" | "fail" | "not_run"; why: string }[]; say: string; mark: ChatMark }

export interface ChatDoorAnswer { adapter: string; mode: "socket" | "signed"; signing_ref: string | null; token_ref: string | null; app_token_ref: string | null; bot_name: string | null; address: string | null; manifest: string; last_test: string | null; mark: string; say: string; can: { change: boolean } }

export const getDoor = (): Promise<ChatDoorAnswer> => hubGet<ChatDoorAnswer>("/v1/chat/door");
export const putDoor = (d: { mode: "socket" | "signed"; signing_ref: string; token_ref: string; app_token_ref: string }): Promise<ChatDoorAnswer> => sendJson<ChatDoorAnswer>("PUT", "/v1/chat/door", d);
export const getThread = (work: string): Promise<ThreadAnswer> => hubGet<ThreadAnswer>(`/v1/chat/thread?work=${encodeURIComponent(work)}`);
export const getPeople = (): Promise<PeopleAnswer> => hubGet<PeopleAnswer>("/v1/chat/people");
export const matchPerson = (chat_user: string, person: string): Promise<PeopleAnswer> => sendJson<PeopleAnswer>("PUT", "/v1/chat/people", { chat_user, person });
export const unmatchPerson = (chat_user: string, adapter: string): Promise<PeopleAnswer> => sendJson<PeopleAnswer>("DELETE", "/v1/chat/people", { chat_user, adapter });
export const testChat = (): Promise<ChatTestAnswer> => sendJson<ChatTestAnswer>("POST", "/v1/chat/test", {});
