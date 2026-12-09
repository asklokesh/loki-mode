// Deploy and connect (#connect): how the Hub runs and how a runner reports to it. The Pages lane replaces this first version.
export function Connect() {
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">The Hub is one small service. Runners do the work where the code is allowed to be, and report to it.</p>
        <div className="card">
          <h3>On one machine</h3>
          <p className="plain">This is what serves this page when you run Loki locally.</p>
          <pre className="cmd">loki control serve</pre>
        </div>
      </div>
    </section>
  );
}
