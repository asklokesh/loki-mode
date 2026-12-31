// estate/cobol/facts.ts: what the readers of this folder add to: units, links, fields and what could not be read, each kept once.
// New file: the COBOL side and the JCL side both write here, and neither owns the other.
import type { EstateFacts, EstateField, EstateLink, EstateUnit } from "../types.ts";

export interface Place { file: string; line: number }

export class Facts {
  private readonly units = new Map<string, EstateUnit>();
  private readonly declared = new Set<string>();
  private readonly links = new Map<string, EstateLink>();
  private readonly fields: EstateField[] = [];
  private readonly unread = new Map<string, EstateFacts["unread"][number]>();
  /** Copybooks that were one of several with the name: nothing their words say is certain. */
  readonly doubtful = new Set<string>();
  sure(at: Place, certain: boolean): boolean {
    return certain && !this.doubtful.has(at.file);
  }

  /** A unit named before it is declared moves to the place that declares it. Returns the id. */
  unit(id: string, kind: string, name: string, at: Place, declared = false): string {
    const held = this.units.get(id);
    if (!held) this.units.set(id, { id, kind, name, file: at.file, line: at.line });
    else if (declared && !this.declared.has(id)) Object.assign(held, { kind, name, file: at.file, line: at.line });
    if (declared) this.declared.add(id);
    return id;
  }
  has(id: string): boolean {
    return this.units.has(id);
  }
  /** One link per pair and kind, at its first place. A certain one takes the place of one that is not. */
  link(from: string, to: string, kind: EstateLink["kind"], at: Place, sure: boolean): void {
    const certain = this.sure(at, sure);
    const key = `${from}\0${to}\0${kind}`;
    const held = this.links.get(key);
    if (!held || (certain && !held.certain)) this.links.set(key, { from, to, kind, file: at.file, line: at.line, certain });
  }
  field(f: EstateField): void {
    this.fields.push(f);
  }
  miss(file: string, line: number | null, why: string): void {
    const key = `${file}\0${line}\0${why}`;
    if (!this.unread.has(key)) this.unread.set(key, { file, line, why });
  }
  all(): EstateFacts {
    return { units: [...this.units.values()], links: [...this.links.values()], fields: this.fields, unread: [...this.unread.values()] };
  }
}
