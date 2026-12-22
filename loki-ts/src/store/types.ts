// The store contract: the record of one run behind five calls and their reads. Two back ends carry it: a folder per run (file.ts, the laptop) and the
// Hub's tables (sql.ts, SQLite or Postgres). Sequence numbers of a run start at 1; append takes the number the new event is to have.
export interface StoreEvent { run: string; seq: number; epoch: number; body: string; at: string }
export interface Lease { run: string; holder: string; token: string; epoch: number; expires_at: string }
export type AppendResult = { ok: true; seq: number } | { ok: false; why: "stale_epoch" | "wrong_seq" | "no_lease" };
export interface Store {
  append(run: string, expectedSeq: number, epoch: number, body: string): Promise<AppendResult>;   // refused for a stale epoch (the body is kept as late) or a wrong sequence number
  read(run: string, from: number): Promise<StoreEvent[]>;
  lease: { take(run: string, holder: string, lifeSeconds: number, org?: string): Promise<Lease | null>;   // null while another holder's lease is live; every take raises the epoch, also by the same holder
           renew(run: string, token: string, lifeSeconds: number): Promise<Lease | null>;                // an expired lease nobody took may be renewed by its token
           release(run: string, token: string): Promise<boolean> };
  timer(run: string, name: string, at: string | null): Promise<void>;   // null clears
  due(now: string): Promise<{ run: string; name: string; at: string }[]>;
  inbox: { put(run: string, sender: string, body: string): Promise<number>; take(run: string, after: number): Promise<{ id: number; sender: string; body: string; at: string }[]> };
  late(run: string): Promise<StoreEvent[]>;
  now(): Promise<string>;   // the store's clock, the only source of lease times
}
