// The edge replay calls and their shape. New file: the calls of routes/edge.ts have no other owner.
import { hubGet } from "./pages";

export interface EdgeMove { id: string; cases: number; same: number; differ: number; first_diff: string | null; old_address: string; new_address: string; at: string }
export interface EdgeAnswer { repo: string; moves: EdgeMove[]; say: string }

export const getEdge = (repo: string): Promise<EdgeAnswer> => hubGet<EdgeAnswer>(`/v1/edge?repo=${encodeURIComponent(repo)}`, { fresh: true });
