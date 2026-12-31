// The owner, review date and last day of a learned fact: what GET /v1/knowledge/facts says of them and the one call that changes them.
import { sendJson } from "../api";

export interface FactTerms { owner?: string | null; review_by?: string | null; expires?: string | null }
declare module "../api" {
  /** No owner, review_by or expires: this Hub cannot say (null: there is none). */
  interface KnownFact extends FactTerms { expired?: boolean; can?: { terms?: boolean }; /** why nobody can change them here, in the server's words */ terms_why?: string }
}
/** null clears a value; a value left out is not changed. */
export const setFactTerms = (id: string, terms: FactTerms): Promise<FactTerms & { id: string; expired: boolean }> =>
  sendJson("POST", `/v1/knowledge/facts/${encodeURIComponent(id)}/terms`, terms);
