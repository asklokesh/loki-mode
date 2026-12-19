// Environment configuration for the Loki verify GitHub App service. Pure functions, no I/O except reading the key file.
// A missing or malformed required value is a ConfigError naming the variable (never its value), and the server refuses to start.
import { readFileSync } from "node:fs";

export class ConfigError extends Error {}

export interface HostInfo {
  /** undefined for github.com, else the host (and port) of a GitHub Enterprise Server. */
  host: string | undefined;
  /** REST base URL; undefined lets Octokit use api.github.com. */
  api: string | undefined;
  /** Web origin, used for the install link. */
  web: string;
}

/** GH_HOST as a bare host ("ghe.example.com"), or an origin with a scheme ("http://127.0.0.1:9000", used by the tests). Empty or github.com means github.com. */
export function hostInfo(raw: string | undefined): HostInfo {
  const v = (raw ?? "").trim();
  if (v === "" || /^(https?:\/\/)?(www\.)?github\.com\/?$/i.test(v)) return { host: undefined, api: undefined, web: "https://github.com" };
  let u: URL;
  try { u = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`); } catch { throw new ConfigError("GH_HOST is not a valid host or URL"); }
  if (/(^|\.)ghe\.com$/i.test(u.hostname)) throw new ConfigError("GH_HOST: a GitHub Enterprise Cloud data residency host (*.ghe.com) keeps its API at api.<host>, which this service does not support yet");
  if (u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search || u.hash) throw new ConfigError("GH_HOST must be a bare host or origin, with no credentials or path");
  return { host: u.host, api: `${u.origin}/api/v3`, web: u.origin };
}

/** Where an App is installed: /apps/<slug> on github.com, /github-apps/<slug> on a GitHub Enterprise Server (its documented form). */
export const installUrl = (hi: HostInfo, slug: string): string => `${hi.web}/${hi.host ? "github-apps" : "apps"}/${encodeURIComponent(slug)}/installations/new`;

export interface Config {
  appId: number;
  privateKey: string;
  webhookSecret: string;
  port: number;
  runsOn: string | undefined;
  appSlug: string | undefined;
  hostInfo: HostInfo;
  /** Pause after each opened pull request (GitHub asks for about a second between writes). PACE_MS; the tests set 0. */
  paceMs: number;
}

/** A PEM from the environment: real newlines, or the literal two characters backslash-n that a one-line env file holds. */
export const normalizeKey = (s: string): string => s.replace(/\\n/g, "\n").trim() + "\n";

export function loadConfig(env: Record<string, string | undefined>): Config {
  const bad: string[] = [];
  const need = (k: string): string => { const v = (env[k] ?? "").trim(); if (!v) bad.push(`${k} is required`); return v; };
  const appIdRaw = need("APP_ID");
  const appId = Number(appIdRaw);
  if (appIdRaw && (!Number.isInteger(appId) || appId < 1)) bad.push("APP_ID must be a positive integer");
  const webhookSecret = need("WEBHOOK_SECRET");
  let privateKey = "";
  if (env["PRIVATE_KEY"] && env["PRIVATE_KEY_FILE"]) bad.push("set PRIVATE_KEY or PRIVATE_KEY_FILE, not both");
  else if (env["PRIVATE_KEY_FILE"]) {
    try { privateKey = normalizeKey(readFileSync(env["PRIVATE_KEY_FILE"], "utf8")); } catch { bad.push("PRIVATE_KEY_FILE cannot be read"); }
  } else if (env["PRIVATE_KEY"]) privateKey = normalizeKey(env["PRIVATE_KEY"]);
  else bad.push("PRIVATE_KEY or PRIVATE_KEY_FILE is required");
  if (privateKey && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(privateKey)) bad.push("the private key is not a PEM");
  const port = env["PORT"] === undefined || env["PORT"] === "" ? 8080 : Number(env["PORT"]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) bad.push("PORT must be 0 to 65535");
  const paceMs = env["PACE_MS"] === undefined || env["PACE_MS"] === "" ? 1000 : Number(env["PACE_MS"]);
  if (!Number.isInteger(paceMs) || paceMs < 0 || paceMs > 60000) bad.push("PACE_MS must be 0 to 60000");
  let hi: HostInfo = { host: undefined, api: undefined, web: "https://github.com" };
  try { hi = hostInfo(env["GH_HOST"]); } catch (e) { bad.push((e as Error).message); }
  if (bad.length > 0) throw new ConfigError(bad.join("; "));
  return { appId, privateKey, webhookSecret, port, runsOn: (env["RUNS_ON"] ?? "").trim() || undefined, appSlug: (env["APP_SLUG"] ?? "").trim() || undefined, hostInfo: hi, paceMs };
}
