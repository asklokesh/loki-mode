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
  } | null;
  say: string;
  can: { make: boolean; forget: boolean };
}

const at = (repo: string): string => `/v1/assess?repo=${encodeURIComponent(repo)}`;
export const getAssessment = (repo: string): Promise<AssessAnswer> => hubGet<AssessAnswer>(at(repo));
export const makeAssessment = (repo: string): Promise<AssessAnswer> => sendJson<AssessAnswer>("POST", "/v1/assess", { repo });
export const forgetAssessment = (repo: string): Promise<AssessAnswer> => sendJson<AssessAnswer>("DELETE", at(repo), {});
