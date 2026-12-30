// The notices of this device and the calls of routes/push.ts. New file: the calls of that route have no other owner.
import { sendJson } from "../api";
import { hubGet } from "./pages";

export interface PushSub { id: string; label: string; endpoint: string; ends: boolean; last_ok_at: string | null; last_error: string | null }
export interface PushAnswer { key: string; subs: PushSub[]; why_not: string | null; say: string; can: { subscribe: boolean }; attention_notice?: boolean; news: { title: string; body: string; open: string; also: boolean } | null }

export const getPush = (): Promise<PushAnswer> => hubGet<PushAnswer>("/v1/push");
export const removeSub = (id: string): Promise<PushAnswer> => sendJson("DELETE", `/v1/push/subs/${encodeURIComponent(id)}`, {});
export const testPush = (): Promise<PushAnswer> => sendJson("POST", "/v1/push/test", {});

export const supported = (): boolean => typeof window !== "undefined" && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/** The address this browser is subscribed at, or null. */
export async function deviceEndpoint(): Promise<string | null> {
  if (!supported()) return null;
  const reg = await navigator.serviceWorker.getRegistration("./");
  return (await reg?.pushManager.getSubscription())?.endpoint ?? null;
}

function deviceName(): string {
  const ua = navigator.userAgent;
  const device = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android device" : /Mac/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows computer" : "Computer";
  const browser = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "browser";
  return `${device}, ${browser}`;
}

const keyBytes = (key: string): Uint8Array<ArrayBuffer> => Uint8Array.from(atob(key.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));

/** Run from a press only: a browser asks for permission for nothing else. */
export async function enable(key: string, ends = true): Promise<PushAnswer> {
  if ((await Notification.requestPermission()) !== "granted") throw new Error("This browser does not allow notices from the Hub. Allow them in its settings for this site.");
  await navigator.serviceWorker.register("./sw.js");
  const reg = await navigator.serviceWorker.ready;
  const sub = (await reg.pushManager.getSubscription()) ?? (await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(key) }));
  return sendJson("PUT", "/v1/push/subs", { endpoint: sub.endpoint, label: deviceName(), ends });
}

/** Ends the subscription of this browser and removes its row. */
export async function disable(subs: PushSub[]): Promise<PushAnswer> {
  const reg = await navigator.serviceWorker.getRegistration("./");
  const sub = await reg?.pushManager.getSubscription();
  const row = subs.find((s) => s.endpoint === sub?.endpoint);
  await sub?.unsubscribe();
  return row ? removeSub(row.id) : getPush();
}

// a tap on a notice brings an open Hub to what the notice is about
if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => {
    const open = (e.data as { open?: unknown } | null)?.open;
    if (typeof open === "string" && /^#(needs$|work\/)/.test(open)) window.location.hash = open.slice(1);
  });
}
