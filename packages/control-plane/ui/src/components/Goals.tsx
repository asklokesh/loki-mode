// Stand-in for the Goals page (lane C replaces this file). One reason to exist: App.tsx imports Goals now so the route and sidebar link land first.
import { Loading } from "./Shell";

export function Goals(_props: { tick: number; id: string | null }) {
  return <Loading what="Loading" />;
}
