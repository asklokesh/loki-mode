// What POST /v1/contract and GET /v1/contract/:id answer beside the dry run's contract: the agreement the start would be made under.
import type { ContractView as DryRunContract } from "../api";
import type { Agreement } from "../../../../../loki-ts/src/plan/agreement_standing";

/** agreement: read from the words of the start; null for an issue, with agreement_say saying when it is read. Absent from an older Hub. */
export type ContractView = DryRunContract & { agreement?: Agreement | null; agreement_say?: string };
