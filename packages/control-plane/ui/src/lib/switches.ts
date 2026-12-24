// The organisation switches of the Hub and the guided set-up (routes/switches.ts). New file: no lib file owns an organisation switch.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface SwitchView { name: string; on: boolean; by: string | null; at: string | null; say: string; group: string; kind: "switch" | "connect"; spends: string | null }
export interface Profile { key: "me" | "team" | "company"; label: string; say: string; turns_on: string[]; offers: string[]; text: string; shown: string }
export interface SwitchesAnswer {
  switches: SwitchView[];
  groups: readonly { key: "starts" | "builds" | "lands" | "leaves"; label: string; names: readonly string[] }[];
  profiles: Profile[];
  last_setup: { id: string; profile: string; names: string[]; by: string; at: string; can_undo: boolean } | null;
  can: { set: boolean };
}

/** A Hub older than this page answers without groups and profiles: the page then shows none instead of failing. */
const whole = (a: SwitchesAnswer): SwitchesAnswer => ({ ...a, groups: a.groups ?? [], profiles: a.profiles ?? [], last_setup: a.last_setup ?? null });
export const getSwitches = (): Promise<SwitchesAnswer> => hubGet<SwitchesAnswer>("/v1/switches").then(whole);
export const setSwitch = (name: string, on: boolean): Promise<SwitchesAnswer> => sendJson<SwitchesAnswer>("PUT", `/v1/switches/${encodeURIComponent(name)}`, { on }).then(whole);
export const setUp = (profile: Profile["key"], names: string[], shown: string): Promise<SwitchesAnswer & { say: string }> => sendJson<SwitchesAnswer & { say: string }>("POST", "/v1/switches/setup", { profile, names, yes: true, shown });
export const undoSetUp = (id: string): Promise<SwitchesAnswer & { say: string }> => sendJson<SwitchesAnswer & { say: string }>("POST", "/v1/switches/setup/undo", { id });

/** The parts of Connections behind an organisation switch: the name the server knows and the words a person reads. */
export const PARTS: readonly (readonly [string, string])[] = [
  ["backlog", "Backlog"], ["chat", "Chat"], ["signals", "Signals"], ["a2a", "Other agents"], ["estate", "Version rules"], ["after_restart", "Go on after a restart"],
  ["choose_model", "Choose for me"], ["saved_env", "Environments"], ["footprint", "Overlapping work"], ["tools", "Company tools"], ["preview", "Preview pointing"],
  ["keep_up", "Changes kept up to date"], ["stations", "Your own steps"], ["repair", "Repair after a take-back"],
  ["events_out", "Events out"], ["numbers", "Numbers after release"],
];
