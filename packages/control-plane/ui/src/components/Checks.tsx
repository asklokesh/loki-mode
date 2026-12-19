// Pull request checks page stand-in (lane E seam). Lane C replaces this file with the real page; the props are the contract.
export function Checks({ tick }: { tick: number }) {
  void tick;
  return <section className="page"><div className="dwrap"><div className="empty">Loading</div></div></section>;
}
