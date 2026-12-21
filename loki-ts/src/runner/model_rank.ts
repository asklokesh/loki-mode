// EL-W0-06 (D86, FC-04, L1): relative strength of models, and the caps on helper sessions. Which model the build uses, and what it moves to, is router/policy.ts.
import { resolveModelAlias } from "../engine10/sizing.ts";
import { sessionPinModel } from "../engine10/session.ts";

/** L1: relative strength of a model id or alias; unknown ids rank top so they are never treated as weaker than the run model. */
export const modelRank = (m: string): number => { const id = resolveModelAlias(m).toLowerCase(); return ["haiku", "sonnet", "opus", "fable"].findIndex((t) => id.includes(t)) + (id.match(/haiku|sonnet|opus|fable/) ? 0 : 5); };
/** Auxiliary stage pins (project model, Wall re-author, already-done) never run above the run's own model: a haiku run keeps them on haiku. An explicit user pin (any env key in pinKeys set) is returned exactly; an unknown run model ranks top, so nothing is capped. */
export const capToRunTier = (pin: string, runModel: string, pinKeys: readonly string[], env = process.env): string => pinKeys.some((k) => !!env[k]) || !runModel || modelRank(pin) <= modelRank(runModel) ? pin : runModel;
/** A LOKI_SESSION_MODEL run never starts a session above its pin: a stage pin that ranks higher (Wall author, referee, already-done, project model) runs on the pin. No pin, or no stage pin: unchanged. */
export const capToSessionPin = (model: string | undefined, env = process.env): string | undefined => { const pin = sessionPinModel(env); return model && pin && modelRank(model) > modelRank(pin) ? pin : model; };
