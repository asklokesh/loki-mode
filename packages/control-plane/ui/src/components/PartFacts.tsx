// What a part may do, as its result file states it: the four statements of loki-ts/src/util/part_words.ts, each with "not stated" where the file says nothing.
// New file: Connect.tsx draws the row and no component draws these statements.
import { FACT_KEYS, FACT_TITLES, factLines, factsOf } from "../../../../../loki-ts/src/util/part_words";

export function PartFacts({ part }: { part: unknown }) {
  const facts = factsOf(part);
  return (
    <>
      {FACT_KEYS.map((key) => (
        <section key={key}>
          <h3>{FACT_TITLES[key]}</h3>
          <ul>{factLines(facts, key).map((line) => <li key={line}>{line}</li>)}</ul>
        </section>
      ))}
    </>
  );
}
