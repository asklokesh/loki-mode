// One repository's page (#repo/<name>). The Pages lane fills it with the repository's work, spend and knowledge; this first version
// names the repository and opens its work in the All work list, the way the sidebar filter did before.
export function Repo({ name, onShowWork }: { name: string; onShowWork: (repo: string) => void }) {
  return (
    <section className="page">
      <div className="dwrap">
        <div className="eyebrow">Repository</div>
        <h1 className="h-title">{name}</h1>
        <div className="card">
          <h3>Its work</h3>
          <p className="plain">Every run Loki has recorded for this repository, newest first, with earlier attempts folded under each piece of work.</p>
          <div className="btns"><button className="btn pri" onClick={() => onShowWork(name)}>Show its work</button></div>
        </div>
      </div>
    </section>
  );
}
