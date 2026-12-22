// New work: the start box in a dialog (StartBox.tsx holds the box, the line that says what Loki read, Start, and what Loki promises and costs first).
// The same props as before; the names other files and tests import from here stay exported.
import { useEffect, useRef } from "react";
import { Icon } from "./Icon";
import { StartBox } from "./StartBox";
import { pickRoles, ROLES } from "./RunChoices";
export { pickRoles, ROLES };
export { normalizeTarget } from "../lib/issues";
export { ackLine, ContractCard, initialRepo } from "./StartBox";

export function NewWork({ open, onClose, origins, defaultRepo, onStarted }: { open: boolean; onClose: () => void; origins: string[]; defaultRepo: string | null; onStarted: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal?.();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} aria-labelledby="dlgT" onClose={onClose} onCancel={onClose}>
      <div className="dlg">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <h3 id="dlgT">New work</h3>
          <button type="button" className="iconbtn" aria-label="Close" onClick={onClose}><Icon id="x" /></button>
        </div>
        {open ? <StartBox defaultRepo={defaultRepo} origins={origins} onStarted={onStarted} onFollow={onClose} autoFocus ids="nw" /> : null}
      </div>
    </dialog>
  );
}
