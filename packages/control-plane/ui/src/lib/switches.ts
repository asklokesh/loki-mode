// The organisation switches of the Hub (chat, choose_model, tools, signals, a2a). New file: no lib file owns an organisation switch.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface SwitchRow { name: string; on: boolean; by: string | null; at: string | null; say: string }
export interface SwitchesAnswer { switches: SwitchRow[]; can: { set: boolean } }

export const getSwitches = (): Promise<SwitchesAnswer> => hubGet<SwitchesAnswer>("/v1/switches");
export const setSwitch = (name: string, on: boolean): Promise<SwitchesAnswer> => sendJson<SwitchesAnswer>("PUT", `/v1/switches/${encodeURIComponent(name)}`, { on });
