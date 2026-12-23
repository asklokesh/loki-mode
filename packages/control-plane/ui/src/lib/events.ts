// The events-out calls and their shape. New file: the calls of routes/events.ts have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface SentRow { id: string; type: string; subject: string; state: string; note: string | null; at: string; tries: number; next_try_at: string | null; stopped: number }
export interface EventsAnswer { out: { address: string; secret_ref: string | null; last_test: string | null } | null; sent: SentRow[]; on: boolean; say: string; can: { set: boolean } }

export const getEvents = (): Promise<EventsAnswer> => hubGet<EventsAnswer>("/v1/events/out");
export const setEvents = (address: string, secretRef: string): Promise<EventsAnswer> => sendJson("PUT", "/v1/events/out", { address, secret_ref: secretRef || null });
export const testEvents = (): Promise<EventsAnswer> => sendJson("POST", "/v1/events/out/test", {});
export const removeEvents = (): Promise<EventsAnswer> => sendJson("DELETE", "/v1/events/out", {});
export const actOnSent = (id: string, act: "again" | "stop"): Promise<EventsAnswer> => sendJson("POST", `/v1/events/out/sent/${encodeURIComponent(id)}`, { act });

export interface Station { id: string; name: string; address: string; state: "on" | "off"; last_test: string | null; last_answer: { state: string; note: string | null; at: string } | null }
export interface StationAsk { id: string; station: string; change_id: string; state: "asked" | "pass" | "hold" | "lifted"; note: string | null; asked_at: string }
export interface StationsAnswer { stations: Station[]; asks: StationAsk[]; on: boolean; say: string; can: { set: boolean; lift: boolean } }

export const getStations = (): Promise<StationsAnswer> => hubGet<StationsAnswer>("/v1/stations");
export const addStation = (name: string, address: string, secretRef: string): Promise<StationsAnswer> => sendJson("PUT", "/v1/stations", { name, address, secret_ref: secretRef });
export const testStation = (id: string): Promise<StationsAnswer> => sendJson("POST", `/v1/stations/${encodeURIComponent(id)}/test`, {});
export const removeStation = (id: string): Promise<StationsAnswer> => sendJson("DELETE", "/v1/stations", { id });
export const liftAsk = (id: string): Promise<StationsAnswer> => sendJson("POST", `/v1/stations/asks/${encodeURIComponent(id)}/lift`, {});
