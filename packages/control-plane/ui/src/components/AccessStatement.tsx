// The signed statement of who may do what in an organisation, saved as a file for an auditor. Drawn by Org.tsx under Access, for whoever may administer.
import { useState } from "react";
import { authToken, base, failIfNotOk, saveExport } from "../api";
import { Button } from "./Controls";
import { Note } from "./Status";

/** What the saved file says about itself. */
type Made = { name: string; at: string; signed: boolean; why?: string };

export function AccessStatement({ org, name }: { /** the organisation the owner named; an admin is answered for their own */ org: string | undefined; /** for the file name */ name: string }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null), [made, setMade] = useState<Made | null>(null);
  const file = name ? `loki-access-${name}.json` : "loki-access.json";
  const save = () => {
    setBusy(true);
    setFailed(null);
    setMade(null);
    let got: Made | null = null;
    void saveExport(file, async () => {
      const token = authToken(), res = await fetch(`${base()}/v1/audit/statement${org ? `?org=${encodeURIComponent(org)}` : ""}`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      await failIfNotOk(res);
      // the file is saved as it arrived; it is only read here for the time and whether it is signed
      const text = await res.text(), r = JSON.parse(text) as { made_at?: unknown; signed?: unknown; why?: unknown };
      got = { name: file, at: typeof r.made_at === "string" ? r.made_at : "not known", signed: r.signed === true, ...(typeof r.why === "string" ? { why: r.why } : {}) };
      return new Blob([text], { type: "application/json" });
    })
      .then(() => setMade(got))
      .catch((e) => setFailed(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  const command = `loki control audit check ${made?.name ?? file}`;
  return (
    <section className="lk-sect" aria-label="Access statement">
      <div className="lk-line">
        <h2>Access statement for an auditor</h2>
        <Button busy={busy} onClick={save}>Save the file</Button>
        {failed ? <Note tone="bad">{failed}</Note> : null}
      </div>
      {made ? <p role="status">{`Saved ${made.name}, made ${made.at}.`}{made.signed ? "" : ` It is not signed, so it cannot be checked${made.why ? `: ${made.why}` : "."}`}</p> : null}
      <details><summary className="lk-tap">What it holds, what it does not, and how to check it</summary>
        <p className="lk-f2 lk-sm">It holds who may do what in this organisation today: people, roles and what each is held to, keys, the Hub owner's access, open invites and sign-in links, sign-in, retention, model endpoints, the region pin, company readers by number, record streams, stops, and a count and chain hash of the audit records. It does not hold secrets, the audit records themselves, the names of company readers or the full address of a stream. A part that could not be read says so.</p>
        <p className="lk-f2 lk-sm">Check a saved file without the Hub: <code className="lk-long">{command}</code>. On another machine add --pubkey PEM with this Hub&apos;s public key. The signature shows the file is as this Hub wrote it, no more.</p>
      </details>
    </section>
  );
}
