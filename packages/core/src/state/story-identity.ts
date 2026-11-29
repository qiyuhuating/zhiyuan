import type { CurrentStateFact, CurrentStateState, StoryEntity, StoryEntityInput } from "../models/runtime-state.js";

/** Exact names only. A homonym is a set of candidates, never a guessed merge. */
export class StoryIdentityIndex {
  private readonly entities = new Map<string, StoryEntity>();
  private readonly names = new Map<string, Map<string, number>>();

  constructor(entities: readonly StoryEntity[] = []) {
    for (const entity of entities) {
      if (this.entities.has(entity.id)) throw new Error("Duplicate story entity ID: " + entity.id);
      this.entities.set(entity.id, entity);
      this.addName(entity.name, entity.id, entity.sourceChapter);
      for (const alias of entity.aliases) this.addName(alias.name, entity.id, alias.sourceChapter);
    }
  }

  private addName(name: string, id: string, chapter: number) {
    const key = name.normalize("NFC").trim();
    const entries = this.names.get(key) ?? new Map<string, number>();
    entries.set(id, Math.min(entries.get(id) ?? chapter, chapter));
    this.names.set(key, entries);
  }

  get(id: string): StoryEntity | undefined { return this.entities.get(id); }

  resolve(name: string, chapter: number): StoryEntity[] {
    const matches = this.names.get(name.normalize("NFC").trim());
    if (!matches) return [];
    return [...matches].filter(([, from]) => from <= chapter).map(([id]) => this.entities.get(id)!);
  }

  reference(name: string, id: string | undefined, chapter: number): StoryEntity | undefined {
    const matches = this.resolve(name, chapter);
    if (id !== undefined) {
      const entity = matches.find(candidate => candidate.id === id);
      if (!entity) throw Object.assign(new Error("Unknown or mismatched entity reference: " + id + " / " + name), {code:"ENTITY_REFERENCE_CONFLICT"});
      return entity;
    }
    if (matches.length > 1) throw Object.assign(new Error("Ambiguous entity name: " + name + ". Supply its exact ID."), {code:"ENTITY_AMBIGUOUS"});
    return matches[0];
  }

  namesAt(id: string, chapter: number): string[] {
    const entity = this.entities.get(id);
    if (!entity || entity.sourceChapter > chapter) return [];
    return [...new Set([entity.name,...entity.aliases.filter(alias=>alias.sourceChapter<=chapter).map(alias=>alias.name)])];
  }
}

/** Register identities and append evidence-backed aliases; IDs and primary names cannot be overwritten. */
export function applyStoryEntities(existing: readonly StoryEntity[], inputs: readonly StoryEntityInput[], chapter: number): StoryEntity[] {
  const byId = new Map(existing.map(entity=>[entity.id,entity]));
  for (const input of inputs) {
    const old = byId.get(input.id);
    if (old && (old.name!==input.name || old.kind!==input.kind)) {
      throw Object.assign(new Error("Cannot replace existing entity identity: " + input.id), {code:"ENTITY_IDENTITY_CONFLICT"});
    }
    const aliases = new Map((old?.aliases ?? []).map(alias=>[alias.name.normalize("NFC"),alias]));
    for (const alias of input.aliases) {
      const key = alias.name.normalize("NFC");
      if (key!==input.name.normalize("NFC") && !aliases.has(key)) aliases.set(key,{...alias,sourceChapter:chapter});
    }
    byId.set(input.id,old
      ? {...old,aliases:[...aliases.values()]}
      : {...input,sourceChapter:chapter,aliases:[...aliases.values()]});
  }
  return [...byId.values()];
}

export function factValidAt(fact: CurrentStateFact, chapter: number): boolean {
  return fact.validFromChapter <= chapter && (fact.validUntilChapter===null || fact.validUntilChapter>=chapter);
}

/** Rebuildable in-memory graph over the authoritative chapter snapshot. */
export class StoryFactGraph {
  readonly identities: StoryIdentityIndex;
  private readonly outgoing = new Map<string, CurrentStateFact[]>();
  private readonly incoming = new Map<string, CurrentStateFact[]>();

  constructor(state: CurrentStateState) {
    this.identities = new StoryIdentityIndex(state.entities);
    for (const fact of state.facts) {
      if (fact.subjectId) this.append(this.outgoing,fact.subjectId,fact);
      if (fact.objectEntityId) this.append(this.incoming,fact.objectEntityId,fact);
    }
  }

  private append(index: Map<string,CurrentStateFact[]>, id: string, fact: CurrentStateFact) {
    const facts = index.get(id);
    if (facts) facts.push(fact);
    else index.set(id,[fact]);
  }

  relations(id: string, chapter: number, direction: "outgoing" | "incoming" = "outgoing"): CurrentStateFact[] {
    return ((direction==="outgoing"?this.outgoing:this.incoming).get(id) ?? []).filter(fact=>factValidAt(fact,chapter));
  }
}

/** The model may propose identities, but its quoted evidence must exist in the manuscript. */
export function verifyEntityEvidence(inputs: readonly StoryEntityInput[], existing: readonly StoryEntity[], content: string): void {
  const known = new Set(existing.map(entity=>entity.id));
  for (const input of inputs) {
    if (!content.includes(input.evidence) || (!known.has(input.id) && !input.evidence.includes(input.name))) {
      throw Object.assign(new Error("Entity evidence does not identify a source passage: " + input.id), {code:"ENTITY_EVIDENCE_MISSING"});
    }
    for (const alias of input.aliases) {
      if (!content.includes(alias.evidence) || !alias.evidence.includes(alias.name)) {
        throw Object.assign(new Error("Alias evidence does not identify a source passage: " + alias.name), {code:"ENTITY_EVIDENCE_MISSING"});
      }
    }
    known.add(input.id);
  }
}
