// Deploy and connect (a fold in Settings): what the Loki verify check sends and where (NETWORK_LINES and NETWORK_NOTE, the same words as docs/verify-pr.md), how the Hub fits with the machines that run Loki, and the three ways to run it. Every command here exists in this
// tree: `loki control serve` (loki-ts/src/commands/control.ts), docker/Dockerfile.control-plane, the chart at deploy/helm/control-plane, and the
// runner settings LOKI_CONTROL_URL and LOKI_CONTROL_TOKEN (loki-ts/src/e10ext/ship_hook.ts). Static: no fetch, no controls.
import { Icon } from "./Icon";

/** What leaves the network when the check runs, one line each, and the file in the loki-mode repository that shows it. docs/verify-pr.md has the same
 *  lines: change both together. A line that is not proven is taken out, not softened. */
export const NETWORK_LINES: readonly { line: string; file: string }[] = [
  { line: "It runs on your GitHub runners. Your code is fetched there and stays there.", file: ".github/workflows/loki-verify-pr.yml" },
  { line: "It downloads loki-mode from the npm registry, Bun from GitHub or the npm registry, a container image from Docker Hub, and your own dependencies from the package registries your project uses. Packages your repository already lets run install scripts may download their own files.", file: "loki-ts/src/commands/verify_pr.ts" },
  { line: "The pull request's code runs in containers with no network and no token.", file: "scripts/verify-pr-sandbox.sh" },
  { line: "It writes one check on the pull request, through GitHub.", file: ".github/workflows/loki-verify-pr.yml" },
  { line: "It calls no model. It sends nothing to Loki's makers.", file: "autonomy/telemetry.sh" },
  { line: "This Hub reads the checks from GitHub with the login of the machine it runs on, and stores none of them.", file: "packages/control-plane/src/server/repos.ts" },
];

/** The paragraph under the lines, also the same words as docs/verify-pr.md: what the check's text can hold, and what GitHub keeps. */
export const NETWORK_NOTE = "The check's text can hold the first error of a run and a test the pull request adds. GitHub also keeps the result with the workflow run (the short file stores it as an artifact for 7 days). The readable result page and that same result are also in the run's `loki-proof` artifact for 30 days, and the check links the run. Anyone who can read the repository's workflow runs can open them.";

const Node = ({ b, s }: { b: string; s: string }) => <div className="node"><b>{b}</b><span>{s}</span></div>;

export function Connect() {
  return (
    <section className="page">
      <div className="dwrap">
        <p className="lede">The Hub is one small service. Runners do the work wherever the code is allowed to be, and report to it.</p>
        <section className="card" aria-labelledby="net-h">
          <h2 id="net-h">What the Loki verify check sends, and where</h2>
          <ul className="plainlist">{NETWORK_LINES.map((n) => <li key={n.line}>{n.line}</li>)}</ul>
          <p className="plain">{NETWORK_NOTE}</p>
          <details><summary>Where to check each line</summary>
            <p className="plain">In the loki-mode repository on GitHub:</p>
            <ol className="plainlist">{NETWORK_LINES.map((n) => <li key={n.line}><a className="mono" style={{ overflowWrap: "anywhere" }} href={`https://github.com/asklokesh/loki-mode/blob/main/${n.file}`} target="_blank" rel="noreferrer">{n.file}</a></li>)}</ol>
          </details>
        </section>
        <div className="card">
          <h2>How the Hub fits with your runners</h2>
          <div className="arch">
            <div className="col"><h3>Where work runs</h3>
              <Node b="A person's CLI" s="loki start, on a laptop" />
              <Node b="CI or a container" s="any job that runs loki start with the two settings" />
              <Node b="Queue workers" s="loki queue work, taking items from the Hub's queue (preview)" />
            </div>
            <div className="arrow"><Icon id="arrow" /></div>
            <div className="col"><h3>Loki Hub</h3>
              <div className="hub col">
                <Node b="This page" s="work, runs, runners, spend" />
                <Node b="API" s="run events in, decisions out, live streams" />
                <Node b="Record" s="runs, costs, signed receipts, audit list" />
                <Node b="Access" s="an owner token; roles and scoped tokens in preview" />
              </div>
            </div>
            <div className="arrow"><Icon id="arrow" /></div>
            <div className="col"><h3>What runners talk to</h3>
              <Node b="Source control" s="GitHub pull requests and issues" />
              <Node b="Model providers" s="called by the runner doing the work" />
            </div>
          </div>
          <p className="note">A run never waits for the Hub. It keeps its record and signed receipt on disk, and <span className="cmd">loki control backfill</span> sends whatever did not arrive.</p>
        </div>
        <div className="grid3">
          <div className="card">
            <h2>On one machine</h2>
            <p className="plain">What serves this page when you run Loki locally. It listens on this machine only.</p>
            <pre className="cmd" tabIndex={0}>loki control serve</pre>
            <p className="note">To let other machines report here, give it an address and a token:</p>
            <pre className="cmd" tabIndex={0}>LOKI_CONTROL_HOST=0.0.0.0 \{"\n"}LOKI_CONTROL_TOKEN=&lt;token&gt; \{"\n"}loki control serve</pre>
          </div>
          <div className="card">
            <h2>In a container</h2>
            <p className="plain">One process and one volume for the record. Built from this repository; no image is published.</p>
            <pre className="cmd" tabIndex={0}>docker build -f docker/Dockerfile.control-plane \{"\n"}  -t loki-control-plane .{"\n"}docker run -p 47821:47821 \{"\n"}  -e LOKI_CONTROL_TOKEN \{"\n"}  -v loki-control:/data \{"\n"}  loki-control-plane</pre>
            <p className="note">The image listens on every address, so it refuses to start without LOKI_CONTROL_TOKEN.</p>
          </div>
          <div className="card">
            <h2>In a cluster</h2>
            <p className="plain">The chart in this repository. Not yet exercised on a real cluster.</p>
            <pre className="cmd" tabIndex={0}>kubectl create secret generic \{"\n"}  loki-control-token \{"\n"}  --from-literal=LOKI_CONTROL_TOKEN=...{"\n"}helm install loki-control \{"\n"}  deploy/helm/control-plane \{"\n"}  --set controlToken.existingSecret=loki-control-token</pre>
          </div>
        </div>
        <div className="card">
          <h2>Point a runner at it</h2>
          <p className="plain">On each machine that runs Loki, set the Hub's address and a token it accepts. Runs then report here as they go.</p>
          <pre className="cmd" tabIndex={0}>export LOKI_CONTROL_URL=https://your-hub:47821{"\n"}export LOKI_CONTROL_TOKEN=...</pre>
        </div>
      </div>
    </section>
  );
}
