// Get started (#get-started): the steps from nothing to a change you can merge. The Pages lane replaces this first version.
export function GetStarted({ onNew }: { onNew: () => void }) {
  return (
    <section className="page">
      <div className="dwrap narrow">
        <p className="lede">From nothing to a change you can merge.</p>
        <div className="card">
          <ol className="steps">
            <li><div><b>Check this machine</b><div className="plain">Loki looks for a model login, git and the GitHub CLI, and fixes what it can.</div><pre className="cmd">loki doctor --fix</pre></div></li>
            <li><div><b>Hand in one small piece of work</b><div className="plain">Pick an issue with clear acceptance lines. Check it first to see what Loki will hold itself to before it spends.</div><div className="btns"><button className="btn pri" onClick={onNew}>New work</button></div></div></li>
            <li><div><b>Read the result and decide</b><div className="plain">Every run ends with a label, the things you need to check, and a signed receipt.</div></div></li>
          </ol>
        </div>
      </div>
    </section>
  );
}
