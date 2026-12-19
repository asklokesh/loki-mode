// Loki verify setup card stand-in (lane E seam). Lane D replaces this file with the real card; the props are the contract.
export function VerifySetup({ repo }: { repo: string }) {
  void repo;
  return <div className="card"><div className="empty">Loading</div></div>;
}
