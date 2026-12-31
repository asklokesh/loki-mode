// The signed statement of who may do what in an organisation, saved as a file for an auditor. New file: no screen part offers it.
import { useState } from "react";
import { downloadFile } from "../api";
import { Button, CopyButton } from "./Controls";
import { Note } from "./Status";

const command = "loki control audit check FILE";

export function AccessStatement({ org }: { org: string | undefined }) {
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState<string | null>(null);
  const save = () => {
    setBusy(true);
    setFailed(null);
    void downloadFile(`/v1/audit/statement${org ? `?org=${encodeURIComponent(org)}` : ""}`, `loki-access-${org || "hub"}.json`)
      .catch((e) => setFailed(e instanceof Error ? e.message : String(e)))
      .finally(() => setBusy(false));
  };
  return (
    <section className="lk-sect" aria-label="For an auditor">
      <h2>For an auditor</h2>
      <p>One file that says who may do what in this organisation today: its people and roles with what each is held to, keys without their secrets, the Hub owner's access and how many browsers are paired to it, open invites and sign-in links, sign-in and which roles it gives, retention, model endpoints, the region pin, how many people of a company over it read it, where records are streamed, the stops in force, and a count and chain hash of the audit records.</p>
      <p>Check a saved file: <code className="lk-long">{command}</code> <CopyButton small text={command} what="the check command" /></p>
      <p className="lk-f2">On another machine, add --pubkey PEM with this Hub's public key. The signature shows the file is as this Hub wrote it, no more.</p>
      <Button busy={busy} onClick={save}>Save the file</Button>
      {failed ? <Note tone="bad">{failed}</Note> : null}
    </section>
  );
}
