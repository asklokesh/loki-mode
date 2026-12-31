// The shape and calls of the assessment of a repository (routes/assess.ts). New file: no lib owns this route.
import { sendJson } from "../api";
import type { Expected } from "./expected";
import { hubGet } from "./pages";

export interface AssessAnswer {
  repo: string;
  assessment: {
    commit: string;
    at: string;
    languages: { name: string; files: number; lines: number; movable: boolean }[];
    parts: { name: string; files: number; lines: number; language: string; expected: Expected }[];
    total: Expected;
    in_the_way: string[];
    order: { part: string; why: string }[];
    not_read: string[];
    systems?: string[];
  } | null;
  say: string;
  can: { make: boolean; forget: boolean };
}

const at = (repo: string): string => `/v1/assess?repo=${encodeURIComponent(repo)}`;
export const getAssessment = (repo: string): Promise<AssessAnswer> => hubGet<AssessAnswer>(at(repo));
export const makeAssessment = (repo: string): Promise<AssessAnswer> => sendJson<AssessAnswer>("POST", "/v1/assess", { repo });
export const forgetAssessment = (repo: string): Promise<AssessAnswer> => sendJson<AssessAnswer>("DELETE", at(repo), {});

/** What a person reads first: the main language, and what can be moved. */
export function leadOf(a: NonNullable<AssessAnswer["assessment"]>): string {
  const top = [...a.languages].sort((x, y) => y.lines - x.lines)[0];
  const head = top ? `Mostly ${top.name}. ` : "";
  const n = movableParts(a).length;
  if (!n) return `${head}No part can be moved yet.${a.in_the_way[0] ? ` ${a.in_the_way[0]}` : ""}`;
  const m = a.total.minutes;
  return `${head}${n} part${n === 1 ? "" : "s"} can be moved now${m ? `, about ${m[0]} to ${m[1]} minutes in all` : ""}.`;
}
/** The parts in a language Loki can move, in the rough order. */
export function movableParts(a: NonNullable<AssessAnswer["assessment"]>): string[] {
  const can = new Set(a.languages.filter((l) => l.movable).map((l) => l.name));
  const names = a.parts.filter((p) => can.has(p.language)).map((p) => p.name);
  const rank = (n: string): number => { const i = a.order.findIndex((o) => o.part === n); return i < 0 ? a.order.length : i; };
  return names.sort((x, y) => rank(x) - rank(y));
}
