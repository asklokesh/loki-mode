// The shapes and calls of Talk, a person's own thread with Loki in the Hub. New file: no lib module owned it (lib/chat.ts is the door in team chat).
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface TalkLine { id: string; by: "person" | "loki"; text: string; at: string; waits: { shown: string; text: string; repo: string; issue?: string } | null; item_id: string | null }
export interface TalkAnswer { thread: string | null; title: string; lines: TalkLine[]; work: string | null; say: string; can: { say: boolean; start: boolean }; pick?: { goal: string; repos: string[] } | null }
export interface TalkThreads { threads: { id: string; title: string; work: string | null; last_at: string }[]; say: string }

export const getThreads = (): Promise<TalkThreads> => hubGet<TalkThreads>("/v1/talk/threads");
export const getTalk = (thread: string): Promise<TalkAnswer> => hubGet<TalkAnswer>(`/v1/talk?thread=${encodeURIComponent(thread)}`);
export const sayLine = (thread: string | null, text: string): Promise<TalkAnswer> => sendJson<TalkAnswer>("POST", "/v1/talk", { ...(thread ? { thread } : {}), text });
export const sayYes = (thread: string, shown: string): Promise<TalkAnswer> => sendJson<TalkAnswer>("POST", "/v1/talk", { thread, yes: true, shown });
