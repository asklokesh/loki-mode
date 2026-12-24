// Pure helpers for the Hub pages (Repo, Runners, Spend, Get started): label colours, totals from GET /v1/work and the first-run
// step states. New file: model.ts owns one run's words; these read the Hub contract's shapes.
// Only hubGet fetches; everything else is pure, so each page's numbers can be checked from fixed inputs.
import { authToken, failIfNotOk, refuseOwnerOnly } from "../api";
import { labelWord, moneyText } from "./model";

/** GET a route api.ts has no function for (doctor, fleet summary), with the same token header and the same error sentences api.ts uses. */
export async function hubGet<T>(path: string): Promise<T> {
  await refuseOwnerOnly(path);
  const t = authToken();
  const res = await fetch(`${(globalThis as { LOKI_CONTROL_BASE?: string }).LOKI_CONTROL_BASE ?? ""}${path}`, { headers: t ? { authorization: `Bearer ${t}` } : {} });
  await failIfNotOk(res);
  return (await res.json()) as T;
}
export interface DoctorCheck { name: string; status: "pass" | "warn" | "fail"; detail: string }

/** The words on a chip: one of the four labels through the one display mapper (lib/model.ts labelWord), RUNNING, or "no label". */
export const labelText = (label: string | null | undefined): string => (/^VERIFIED \(SIGNATURE NOT CHECKED\)$/i.test(label ?? "") ? "VERIFIED, SIGNATURE NOT CHECKED HERE" : labelWord(label) || "NO LABEL");

export const usd = (n: number): string => moneyText(n);

/** The first-run steps' state from what the server knows. null: the server could not say (the step shows no tick and no claim). */
export interface StepFacts { doctor: { fail: number; warn: number; pass: number } | null; runs: number | null; finished: number | null; /** a build runs, or is held, in a place on this computer */ placed: boolean | null; /** a second piece of work finished */ changed: boolean | null }
/** repo is no step of its own: a new app needs none. */
export interface StepState { machine: boolean | null; repo: boolean | null; handedIn: boolean | null; decided: boolean | null; opened: boolean | null; changedIt: boolean | null }
export function stepStates(f: StepFacts, firstRepo: string | null = null): StepState {
  return {
    machine: f.doctor ? f.doctor.fail === 0 : null,
    repo: firstRepo !== null ? true : null,
    handedIn: f.runs !== null ? f.runs > 0 : null,
    decided: f.finished !== null ? f.finished > 0 : null,
    opened: f.placed,
    changedIt: f.changed,
  };
}
