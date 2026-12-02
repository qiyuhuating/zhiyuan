import { Type, type Static } from "@sinclair/typebox";
import { type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { type PlayStore } from "../play/play-store.js";
import { type PlayGraphDB } from "../play/play-db-factory.js";
import { closePlayDB, safePlayId } from "./play-tool-common.js";
import { textResult } from "./tool-common.js";

const PlayEntityUpdateParam = Type.Object({
  id: Type.Optional(Type.String({
    description: "Exact existing entity ID from inspect_play_state. Unknown IDs are rejected. Omit id when adding a new named entity.",
  })),
  label: Type.Optional(Type.String({
    description: "Exact existing entity label when id is unknown, or a new human-readable label together with type when creating an entity.",
  })),
  type: Type.Optional(Type.Union([
    Type.Literal("actor"),
    Type.Literal("location"),
    Type.Literal("item"),
    Type.Literal("evidence"),
    Type.Literal("clue"),
    Type.Literal("claim"),
    Type.Literal("proof_chain"),
    Type.Literal("organization"),
    Type.Literal("rule"),
    Type.Literal("scene"),
    Type.Literal("event"),
  ], { description: "Entity type when creating a missing entity. Usually actor for character/persona edits." })),
  summary: Type.Optional(Type.String({
    description: "Replacement or enriched entity summary, including goals/motives/persona when relevant.",
  })),
  status: Type.Optional(Type.String({
    description: "Natural-language current status. Do not invent numeric meters unless the user asked for them.",
  })),
});

type PlayEntityUpdateParamType = Static<typeof PlayEntityUpdateParam>;

const PlayContractReplacementParam = Type.Object({
  from: Type.String({
    description: "Exact old wording to replace in the existing contract.",
  }),
  to: Type.String({
    description: "New wording that should replace the old wording.",
  }),
});

type PlayContractReplacementParamType = Static<typeof PlayContractReplacementParam>;

const PlayEditParams = Type.Object({
  choiceCount:Type.Optional(Type.Integer({minimum:1,description:'Set the exact choice count for subsequent guided turns when requested.'})),
  worldContract: Type.Optional(Type.String({
    description: "Full updated world contract after applying the user's requested rule change. Use when the user edits world rules, time semantics, item semantics, role autonomy, taboos, or costs.",
  })),
  worldContractReplacements: Type.Optional(Type.Array(PlayContractReplacementParam, {
    description: "Exact replacements for existing world-contract wording. Use when the user says to change/replace X into Y; do not append the new rule while leaving the old wording in place.",
  })),
  worldContractAppend: Type.Optional(Type.String({
    description: "A narrow new world-contract addition. Do not use this for replacements such as 'change X to Y'; use worldContractReplacements or full worldContract instead.",
  })),
  visualContract: Type.Optional(Type.String({
    description: "Full updated visual contract after applying the user's requested image/visual-rule change.",
  })),
  visualContractReplacements: Type.Optional(Type.Array(PlayContractReplacementParam, {
    description: "Exact replacements for existing visual-contract wording. Use when the user says to change/replace one visual rule into another.",
  })),
  visualContractAppend: Type.Optional(Type.String({
    description: "A narrow new visual-contract addition. Do not use this for replacements such as 'change X to Y'; use visualContractReplacements or full visualContract instead.",
  })),
  premise: Type.Optional(Type.String({
    description: "Updated world premise only when the user explicitly changes premise/backstory. Do not rewrite premise for ordinary turns.",
  })),
  playerPersona: Type.Optional(Type.String({
    description: "Updated player persona/identity/goals. This updates the reserved actor_player entity.",
  })),
  entityUpdates: Type.Optional(Type.Array(PlayEntityUpdateParam, {
    description: "Character, object, place, or rule-card updates requested by the user. Use for role goals, status, motives, taboos, or known facts.",
  })),
  expiredEdgeIds: Type.Optional(Type.Array(Type.String(), {
    description: "Exact currently active relationship IDs from inspect_play_state that are no longer true. Expire stale locations, holdings, or claims while retaining their history.",
  })),
  stateSlotUpdates: Type.Optional(Type.Array(Type.Object({
    id: Type.String({ description: "Exact existing state slot ID from inspect_play_state." }),
    value: Type.Unknown({ description: "Correct current value supported by the saved scene. Preserve the slot's existing value shape." }),
  }), { description: "Synchronize existing tracked state values without advancing the turn. Unknown slot IDs are rejected." })),
  note: Type.Optional(Type.String({
    description: "Short human-readable note summarizing what changed.",
  })),
});

type PlayEditParamsType = Static<typeof PlayEditParams>;

export function createPlayEditTool(
  projectRoot: string,
  sessionId: string,
  language: "zh" | "en" = "zh",
): AgentTool<typeof PlayEditParams> {
  return {
    name: "play_edit",
    description:
      "Persistently edit the active InkOS Play world card, visual contract, player persona, or entity/role cards without advancing time or narrating a turn. " +
      "Use when the user says to change world rules, visual rules, character goals/persona/status, or long-lived play contracts.",
    label: "Edit Play World",
    parameters: PlayEditParams,
    async execute(
      _toolCallId: string,
      params: PlayEditParamsType,
    ): Promise<AgentToolResult<unknown>> {
      const { PlayStore } = await import("../play/play-store.js");
      const { createPlayDB } = await import("../play/play-db-factory.js");
      const store = new PlayStore(projectRoot);
      const worldId = safePlayId(sessionId, sessionId);
      const runId = "main";
      const world = await store.loadWorld(worldId);
      if (!world) {
        throw new Error(language === "en"
          ? "There is no interactive world to edit yet. Start one with play_start first."
          : "还没有可编辑的互动世界。先用 play_start 开一局。");
      }
      const isZh = (world.language ?? "zh") !== "en";

      const patch: Parameters<PlayStore["updateWorld"]>[1] = {};
      if(params.choiceCount!==undefined)patch.choiceCount=params.choiceCount;
      const nextWorldContract = mergeContract(
        world.worldContract,
        params.worldContract,
        params.worldContractReplacements,
        params.worldContractAppend,
      );
      const nextVisualContract = mergeContract(
        world.visualContract,
        params.visualContract,
        params.visualContractReplacements,
        params.visualContractAppend,
      );
      if (nextWorldContract !== world.worldContract) patch.worldContract = nextWorldContract;
      if (nextVisualContract !== world.visualContract) patch.visualContract = nextVisualContract;
      const premise = params.premise?.trim();
      if (premise && premise !== world.premise) patch.premise = premise;
      await store.ensureRun(worldId, runId);
      const db = createPlayDB(store.runDir(worldId, runId));
      let updatedEntities = 0;
      try {
        // Validate every identity before changing either the world or an entity.
        for (const update of params.entityUpdates ?? []) resolvePlayEditEntityId(db, update);
        const before = db.snapshot();
        const currentState = await store.loadCurrentState(worldId, runId);
        const editEventId = before.events.at(-1)?.id ?? "evt-0";
        const activeEdgeIds = new Set(before.edges.filter(edge => edge.validUntilEventId == null).map(edge => edge.id));
        const slots = new Map(before.stateSlots.map(slot => [slot.id, slot]));
        for (const edgeId of params.expiredEdgeIds ?? []) {
          if (!activeEdgeIds.has(edgeId)) throw Object.assign(new Error(`Active play relationship does not exist: ${edgeId}`), { code: "PLAY_EDGE_NOT_FOUND", edgeId });
        }
        for (const update of params.stateSlotUpdates ?? []) {
          if (!slots.has(update.id)) throw Object.assign(new Error(`Play state slot does not exist: ${update.id}`), { code: "PLAY_STATE_SLOT_NOT_FOUND", slotId: update.id });
        }
        const updatedWorld = Object.keys(patch).length > 0
          ? await store.updateWorld(worldId, patch)
          : world;
        const playerPersona = params.playerPersona?.trim();
        if (playerPersona) {
          const existingPlayer = db.getEntity("actor_player");
          upsertPlayEditEntity(db, {
            id: "actor_player",
            type: "actor",
            label: existingPlayer?.label ?? (isZh ? "玩家" : "Player"),
            summary: playerPersona,
            status: isZh ? "已更新" : "Updated",
          });
          updatedEntities += 1;
        }
        for (const update of params.entityUpdates ?? []) {
          if (upsertPlayEditEntity(db, update)) updatedEntities += 1;
        }
        for (const edgeId of params.expiredEdgeIds ?? []) db.expireEdge(edgeId, editEventId);
        for (const update of params.stateSlotUpdates ?? []) {
          db.upsertStateSlot({ ...slots.get(update.id)!, value: update.value, updatedEventId: editEventId });
        }
        const graph = db.snapshot();
        await store.saveCurrentState(worldId, runId, {
          ...(currentState ?? {}),
          worldContract: updatedWorld.worldContract,
          visualContract: updatedWorld.visualContract,
          premise: updatedWorld.premise,
          graphEditedAt: new Date().toISOString(),
        });
        return textResult(
          params.note?.trim() || (isZh ? "互动世界设定已更新。" : "Interactive world settings updated."),
          {
            kind: "play_world_updated",
            workId: worldId,
            worldId,
            runId,
            world: updatedWorld,
            updatedWorldContract: nextWorldContract !== world.worldContract,
            updatedVisualContract: nextVisualContract !== world.visualContract,
            updatedPremise: Boolean(patch.premise),
            updatedEntities,
            expiredEdges: params.expiredEdgeIds?.length ?? 0,
            updatedStateSlots: params.stateSlotUpdates?.length ?? 0,
            graph,
          },
        );
      } finally {
        closePlayDB(db);
      }
    },
  };
}

function mergeContract(
  existing: string,
  replacement: string | undefined,
  replacements: PlayContractReplacementParamType[] | undefined,
  addition: string | undefined,
): string {
  const next = replacement?.trim();
  if (next) return next;
  let current = existing;
  for (const patch of replacements ?? []) {
    const from = patch.from.trim();
    const to = patch.to.trim();
    if (!from || !to) throw new Error("Contract replacements require non-empty from and to text.");
    const first = current.indexOf(from);
    if (first < 0) throw new Error(`Contract replacement target was not found: ${from}`);
    if (current.indexOf(from, first + from.length) >= 0) {
      throw new Error(`Contract replacement target is ambiguous: ${from}`);
    }
    current = `${current.slice(0, first)}${to}${current.slice(first + from.length)}`;
  }
  const add = addition?.trim();
  if (!add) return current;
  if (current.includes(add)) return current;
  return current.trim() ? `${current.trim()}\n- ${add}` : add;
}

function upsertPlayEditEntity(db: PlayGraphDB, update: PlayEntityUpdateParamType): boolean {
  const summary = update.summary?.trim();
  const status = update.status?.trim();
  const label = update.label?.trim();
  const entityId = resolvePlayEditEntityId(db, update);
  if (!entityId && !label) throw new Error("Play entity updates require an exact id or label.");
  const existing = entityId ? db.getEntity(entityId) : null;
  const id = entityId || playEditEntityId(update.type ?? "actor", label!);
  db.upsertEntity({
    id,
    type: update.type ?? existing?.type ?? "actor",
    label: label || existing?.label || id,
    summary: summary ?? existing?.summary ?? "",
    status: status ?? existing?.status ?? "",
    createdEventId: existing?.createdEventId ?? "manual-edit",
    updatedEventId: "manual-edit",
  });
  return true;
}

function resolvePlayEditEntityId(db: PlayGraphDB, update: PlayEntityUpdateParamType): string | undefined {
  const id = update.id?.trim();
  if (id) {
    if (!db.getEntity(id)) throw Object.assign(new Error(`Unknown interactive entity ID: ${id}. Read inspect_play_state before editing.`),{code:'PLAY_ENTITY_NOT_FOUND',entityId:id});
    return id;
  }
  const label = update.label?.trim();
  if (!label) throw Object.assign(new Error('An entity edit requires an existing ID or a human-readable label'),{code:'PLAY_ENTITY_ID_REQUIRED'});
  const snapshot = db.snapshot();
  const matches = snapshot.entities.filter((entity) => entity.label === label || entity.id === label);
  if(matches.length>1)throw Object.assign(new Error('Entity label is ambiguous; use its exact ID'),{code:'PLAY_ENTITY_AMBIGUOUS'});
  if(!matches.length&&!update.type)throw Object.assign(new Error('A new entity requires a human-readable label and an explicit type'),{code:'PLAY_ENTITY_TYPE_REQUIRED'});
  return matches[0]?.id;
}

function playEditEntityId(type: string, label: string): string {
  const ascii = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  return `${type}_${ascii || Date.now().toString(36)}`;
}
