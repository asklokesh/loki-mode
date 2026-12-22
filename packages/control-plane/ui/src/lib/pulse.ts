// One shared beat: a button that changed what waits (an answer, Mark as seen, Start it again) calls pulse(), and everything that reads the count of
// Needs you, the tab title or the list (App.tsx joins usePulse() into its tick) reads again at once, not when the next run event arrives.
import { useEffect, useState } from "react";

let beat = 0;
const subs = new Set<(n: number) => void>();

export function pulse(): void {
  beat += 1;
  for (const f of subs) f(beat);
}

export function usePulse(): number {
  const [n, setN] = useState(beat);
  useEffect(() => { subs.add(setN); setN(beat); return () => { subs.delete(setN); }; }, []);
  return n;
}
