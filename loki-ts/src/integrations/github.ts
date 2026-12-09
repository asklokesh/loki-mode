// A3: the GitHub source-control adapter (adapter.ts SourceControlAdapter). It wraps, and does not replace, the credentialed push child
// autonomy/lib/engine10-push.sh through the helpers the pr stage already uses (engine10/stages/pr.ts runPushPr, runPrReady, runReceiptStatus):
// the same pinned origin, token scoping, timeouts and URL checks. The pr stage keeps calling those helpers directly inside util/outbox.ts runOnce,
// byte for byte as before; this adapter is the interface later lanes (campaigns, delivery) call. A gitlab.com origin is routed by runPushPr itself.
import type { AdapterResult, SourceControlAdapter } from "./adapter.ts";
import { DEFAULT_PUSH_SH, runPrReady, runPushPr, runReceiptStatus } from "../engine10/stages/pr.ts";

/** scriptPath: the push script (tests inject a stub). Failures are final for the call (the script's own exit reason); a caller that wants retries spools them. */
export function githubAdapter(o: { scriptPath?: string; gitlabScriptPath?: string } = {}): SourceControlAdapter {
  const scriptPath = o.scriptPath ?? DEFAULT_PUSH_SH;
  return {
    system: "github",
    openOrUpdatePr(a): AdapterResult<{ url: string; existing: boolean | null; local: boolean }> {
      const r = runPushPr({ ...a, scriptPath, ...(o.gitlabScriptPath ? { gitlabScriptPath: o.gitlabScriptPath } : {}) });
      return r.ok ? { ok: true, value: { url: r.url, existing: r.existing, local: r.localOk } } : { ok: false, reason: r.reason, retryable: false };
    },
    updatePr(a): AdapterResult {
      const r = runPrReady({ ...a, scriptPath });
      return r.ok ? { ok: true, value: undefined } : { ok: false, reason: r.reason, retryable: false };
    },
    setStatus(a): AdapterResult {
      return runReceiptStatus({ ...a, scriptPath }) ? { ok: true, value: undefined } : { ok: false, reason: "commit status loki/receipt not set", retryable: false };
    },
  };
}
