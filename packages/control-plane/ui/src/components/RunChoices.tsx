// The provider and the models a start may name, as the fields that New work and a continued goal both show. New file: Goals.tsx and NewWork.tsx each need them,
// and NewWork.tsx already imports Goals.tsx, so neither can hold them for the other.
import { useEffect, useState } from "react";
import { getProviders, type ProviderRow, type RoleModels } from "../api";

/** The five roles `loki start` takes a model for (--plan-model ... --advisor-model), in the order a run uses them. */
export const ROLES: { key: keyof RoleModels; label: string }[] = [{ key: "plan", label: "Plan" }, { key: "dev", label: "Build" }, { key: "test", label: "Tests" }, { key: "review", label: "Review" }, { key: "advisor", label: "Advisor" }];
const TIERS = ["haiku", "sonnet", "opus"];
/** Only the roles that were set; an empty object is left out of the request so Loki keeps its own choice. */
export const pickRoles = (r: RoleModels): RoleModels => Object.fromEntries(Object.entries(r).filter(([, v]) => typeof v === "string" && v.trim() !== "").map(([k, v]) => [k, (v as string).trim()])) as RoleModels;

export interface RunChoice { provider: string; roles: RoleModels }
export const NO_CHOICE: RunChoice = { provider: "", roles: {} };
/** The part of a start request these fields make: nothing for a field left on Default. */
export const choiceOptions = ({ provider, roles }: RunChoice): { provider?: string; roles?: RoleModels } => { const r = pickRoles(roles); return { ...(provider ? { provider } : {}), ...(Object.keys(r).length ? { roles: r } : {}) }; };

interface Props { value: RunChoice; onChange: (c: RunChoice) => void }
/** The model of one role: a list of tiers, or a typed model id with any agent other than Claude Code: they have no tiers. */
export function ModelField({ role, name, value, onChange }: Props & { role: keyof RoleModels; name: string }) {
  const set = (v: string): void => onChange({ ...value, roles: { ...value.roles, [role]: v } }), now = value.roles[role] ?? "";
  return value.provider !== "" && value.provider !== "claude" ? <input className="lk-in" type="text" autoCapitalize="off" autoCorrect="off" spellCheck={false} enterKeyHint="done" aria-label={name} value={now} onChange={(e) => set(e.target.value)} placeholder={value.provider === "loki" && role === "dev" ? "Model id, for example openrouter/vendor/model" : "Default"} />
    : <select className="lk-in" aria-label={name} value={now} onChange={(e) => set(e.target.value)}><option value="">Default</option>{TIERS.map((t) => <option key={t} value={t}>{t}</option>)}</select>;
}
/** The provider and the model of each role asked for, as labels to put in a grid. */
export function RunChoices({ value, onChange, roles = ROLES }: Props & { roles?: typeof ROLES }) {
  const [providers, setProviders] = useState<ProviderRow[] | null>(null);
  const [failed, setFailed] = useState(false), [retry, setRetry] = useState(0);
  useEffect(() => {
    let alive = true;
    getProviders().then((p) => { if (alive) setProviders(p.providers.filter((x) => x.installed || (x.in_image && x.auth_present))); })
      .catch(() => { if (alive) setFailed(true); });
    return () => { alive = false; };
  }, [retry]);
  const missing = value.provider !== "" && !providers?.some(p => p.id === value.provider);
  const cannot = providers?.find((p) => p.id === value.provider)?.cannot ?? [];
  return (
    <>
      <label className="lk-field"><span className="lk-label">Provider</span>
        <select className="lk-in" value={value.provider} onChange={(e) => onChange({ provider: e.target.value, roles: {} })}>
          <option value="">Default</option>
          {missing ? <option value={value.provider} disabled>{value.provider} ({providers ? "unavailable here" : "availability unknown"})</option> : null}
          {providers?.map((p) => <option key={p.id} value={p.id}>{p.id}</option>)}
        </select>
        {Object.keys(pickRoles(value.roles)).length > 0 ? <span className="lk-note">Changing provider clears these model overrides.</span> : null}
        {cannot.length > 0 ? <span className="lk-note">{value.provider} cannot {cannot.join(", ")}.</span> : null}
      </label>
      {failed ? <p className="lk-text" role="status">Provider availability could not be read. <button type="button" className="lk-btn" onClick={() => { setFailed(false); setRetry(n => n + 1); }}>Try again</button></p>
        : providers === null ? <p className="lk-note" role="status">Reading available providers.</p> : null}
      {roles.map((r) => <label key={r.key} className="lk-field"><span className="lk-label">{r.label} model</span><ModelField role={r.key} name={`${r.label} model`} value={value} onChange={onChange} /></label>)}
    </>
  );
}
