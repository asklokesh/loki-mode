// The events-out calls and their shape. New file: the calls of routes/events.ts have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface SentRow { id: string; type: string; subject: string; state: string; note: string | null; at: string }
export interface EventsAnswer { out: { address: string; secret_ref: string | null; last_test: string | null } | null; sent: SentRow[]; on: boolean; say: string; can: { set: boolean } }

export const getEvents = (): Promise<EventsAnswer> => hubGet<EventsAnswer>("/v1/events/out");
export const setEvents = (address: string, secretRef: string): Promise<EventsAnswer> => sendJson("PUT", "/v1/events/out", { address, secret_ref: secretRef || null });
export const testEvents = (): Promise<EventsAnswer> => sendJson("POST", "/v1/events/out/test", {});
export const removeEvents = (): Promise<EventsAnswer> => sendJson("DELETE", "/v1/events/out", {});
