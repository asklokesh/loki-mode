// The calls about one organisation's keys and sign-ins that change something.
import { filterQs, sendJson, type TokenRow } from "../api";

/** Revokes a key, or ends a sign-in; answers the organisation's rows as they are now. */
export const revokeKey = (org: string | undefined, id: string): Promise<{ org: string; tokens: TokenRow[] }> =>
  sendJson("POST", `/v1/org/tokens/${encodeURIComponent(id)}/revoke${filterQs({}, { org })}`, {});
