import type { ContextPrivacy, MemoryCandidate } from "../intelligence/context/units.js";
import { newId } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type {
  EmbeddingSpec,
  EnhancedMemoryRecord,
  KnowledgeEntity,
  KnowledgeRelationship,
  MemoryCategory,
  MemoryMetadataRecord,
  RelationType,
  VerificationState,
} from "./contracts.js";
import type { MemoryItem, MemoryKind, MemoryService, MemorySource } from "./service.js";

export interface HybridRetrieveOptions {
  readonly limit?: number;
  readonly categories?: readonly MemoryCategory[];
  readonly kinds?: readonly MemoryKind[];
  readonly tenantScope?: string;
  readonly workspaceScope?: string;
  readonly strictWorkspace?: boolean;
  readonly targetProviderIsCloud?: boolean;
  readonly approvedCloud?: boolean;
  readonly queryEmbedding?: readonly number[];
  readonly queryEmbeddingSpec?: EmbeddingSpec;
  readonly fusionMode?: "weighted" | "rrf";
  readonly useMmr?: boolean;
  readonly mmrLambda?: number;
  readonly recordAccess?: boolean;
  readonly now?: Date;
}

export interface HybridScoreBreakdown {
  readonly lexical: number;
  readonly semantic: number;
  readonly graph: number;
  readonly recency: number;
  readonly confidence: number;
  readonly importance: number;
  readonly finalScore: number;
}

export interface HybridSearchResult {
  readonly record: EnhancedMemoryRecord;
  readonly score: number;
  readonly breakdown: HybridScoreBreakdown;
  readonly matchedVia: readonly ("lexical" | "semantic" | "graph")[];
}

const CATEGORY_HALF_LIFE_DAYS: Record<MemoryCategory, number> = {
  working: 1,
  episodic: 30,
  failure: 45,
  semantic: 180,
  personal: 365,
  procedural: 365,
};

function defaultCategoryForKind(kind: MemoryKind): MemoryCategory {
  switch (kind) {
    case "preference":
    case "goal":
    case "commitment":
      return "personal";
    case "outcome":
      return "episodic";
    case "project":
    case "fact":
    case "note":
    default:
      return "semantic";
  }
}

function defaultPrivacyForRow(privacy: string | null): ContextPrivacy {
  if (
    privacy === "public" ||
    privacy === "workspace_private" ||
    privacy === "local_only" ||
    privacy === "credential_excluded"
  ) {
    return privacy;
  }
  return "workspace_private";
}

function mapVerificationState(state: string | null): VerificationState {
  if (state === "verified" || state === "disputed" || state === "unverified") {
    return state;
  }
  return "unverified";
}

function tokenize(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9_]+/g)
    .filter((t) => t.length >= 2);
  return new Set(tokens);
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function sanitizeFtsQuery(raw: string): string {
  const terms = raw
    .toLowerCase()
    .split(/[^a-z0-9_]+/g)
    .filter((t) => t.length >= 2)
    .slice(0, 12);
  if (terms.length === 0) return "";
  return terms.map((t) => `"${t}"`).join(" OR ");
}

export function cosineSimilarity(
  a: readonly number[],
  b: readonly number[],
  specA: EmbeddingSpec,
  specB: EmbeddingSpec,
): number | null {
  if (
    specA.modelId !== specB.modelId ||
    specA.modelVersion !== specB.modelVersion ||
    specA.dimensions !== specB.dimensions
  ) {
    return null;
  }
  if (a.length !== b.length || a.length !== specA.dimensions || a.length === 0) {
    return null;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i]!;
    const vb = b[i]!;
    if (!Number.isFinite(va) || !Number.isFinite(vb)) return null;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  const raw = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(-1, Math.min(1, raw));
}

interface CandidateRow {
  id: string;
  kind: MemoryKind;
  subject: string;
  predicate: string;
  value: string;
  source: MemorySource;
  confidence: number | null;
  scope: string;
  valid_from: string;
  valid_to: string | null;
  created_at: string;
  updated_at: string;
  superseded_by: string | null;
  category: MemoryCategory | null;
  importance: number | null;
  access_count: number | null;
  last_accessed_at: string | null;
  last_verified_at: string | null;
  privacy: string | null;
  expires_at: string | null;
  tenant_scope: string | null;
  workspace_scope: string | null;
  verification_state: string | null;
  version: number | null;
  deleted_at: string | null;
}

export class HybridMemoryEngine {
  constructor(
    private readonly db: Db,
    _memoryService: MemoryService,
  ) {}

  upsertKnowledgeEntity(input: {
    readonly name: string;
    readonly entityType: string;
    readonly aliases?: readonly string[];
    readonly scope?: string;
  }): KnowledgeEntity {
    const normalizedName = input.name.trim();
    const scope = input.scope?.trim() || "personal";
    const existing = this.db.get<{
      id: string;
      name: string;
      entity_type: string;
      aliases_json: string;
      scope: string;
      created_at: string;
    }>(
      `SELECT id, name, entity_type, aliases_json, scope, created_at
       FROM memory_entities
       WHERE lower(name) = lower(?) AND scope = ?`,
      [normalizedName, scope],
    );

    if (existing) {
      const prevAliases = JSON.parse(existing.aliases_json) as string[];
      const mergedAliases = Array.from(
        new Set([...prevAliases, ...(input.aliases ?? []).map((a) => a.trim()).filter(Boolean)]),
      );
      this.db.run(
        `UPDATE memory_entities SET entity_type = ?, aliases_json = ? WHERE id = ?`,
        [input.entityType, JSON.stringify(mergedAliases), existing.id],
      );
      return {
        id: existing.id,
        name: existing.name,
        entityType: input.entityType,
        aliases: mergedAliases,
        scope: existing.scope,
        createdAt: existing.created_at,
      };
    }

    const id = newId("ent");
    const createdAt = new Date().toISOString();
    const aliases = Array.from(new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean)));
    this.db.run(
      `INSERT INTO memory_entities (id, name, entity_type, aliases_json, scope, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [id, normalizedName, input.entityType, JSON.stringify(aliases), scope, createdAt],
    );
    return {
      id,
      name: normalizedName,
      entityType: input.entityType,
      aliases,
      scope,
      createdAt,
    };
  }

  findEntitiesByName(nameOrAlias: string, scope?: string): KnowledgeEntity[] {
    const needle = nameOrAlias.trim().toLowerCase();
    if (!needle) return [];
    const rows = scope
      ? this.db.all<{
          id: string;
          name: string;
          entity_type: string;
          aliases_json: string;
          scope: string;
          created_at: string;
        }>(
          `SELECT id, name, entity_type, aliases_json, scope, created_at FROM memory_entities WHERE scope = ?`,
          [scope],
        )
      : this.db.all<{
          id: string;
          name: string;
          entity_type: string;
          aliases_json: string;
          scope: string;
          created_at: string;
        }>(`SELECT id, name, entity_type, aliases_json, scope, created_at FROM memory_entities`);

    const matches: KnowledgeEntity[] = [];
    for (const row of rows) {
      const aliases = JSON.parse(row.aliases_json) as string[];
      const nameMatch = row.name.toLowerCase() === needle || row.name.toLowerCase().includes(needle);
      const aliasMatch = aliases.some(
        (a) => a.toLowerCase() === needle || a.toLowerCase().includes(needle),
      );
      if (nameMatch || aliasMatch) {
        matches.push({
          id: row.id,
          name: row.name,
          entityType: row.entity_type,
          aliases,
          scope: row.scope,
          createdAt: row.created_at,
        });
      }
    }
    return matches;
  }

  addRelationship(input: {
    readonly sourceEntityId: string;
    readonly targetEntityId: string;
    readonly relationType: RelationType;
    readonly memoryId?: string;
    readonly confidence?: number;
    readonly provenance: string;
    readonly validFrom?: string;
  }): KnowledgeRelationship {
    const id = newId("rel");
    const now = new Date().toISOString();
    const validFrom = input.validFrom ?? now;
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 0.7));
    this.db.run(
      `INSERT INTO memory_relationships
       (id, source_entity_id, target_entity_id, relation_type, memory_id, confidence, provenance, valid_from, valid_to, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [
        id,
        input.sourceEntityId,
        input.targetEntityId,
        input.relationType,
        input.memoryId ?? null,
        confidence,
        input.provenance,
        validFrom,
        now,
      ],
    );
    return {
      id,
      sourceEntityId: input.sourceEntityId,
      targetEntityId: input.targetEntityId,
      relationType: input.relationType,
      memoryId: input.memoryId ?? null,
      confidence,
      provenance: input.provenance,
      validFrom,
      validTo: null,
      createdAt: now,
    };
  }

  invalidateRelationship(id: string, validTo = new Date().toISOString()): boolean {
    const res = this.db.run(
      `UPDATE memory_relationships SET valid_to = ? WHERE id = ? AND valid_to IS NULL`,
      [validTo, id],
    );
    return res.changes > 0;
  }

  traverseGraph(
    entityIdOrName: string,
    options?: {
      readonly maxDepth?: number;
      readonly maxNodes?: number;
      readonly scope?: string;
      readonly includeInvalid?: boolean;
    },
  ): {
    readonly visitedEntityIds: string[];
    readonly entities: KnowledgeEntity[];
    readonly edges: KnowledgeRelationship[];
    readonly relatedMemoryIds: string[];
  } {
    const maxDepth = Math.max(1, Math.min(3, options?.maxDepth ?? 2));
    const maxNodes = Math.max(1, Math.min(100, options?.maxNodes ?? 32));
    const includeInvalid = options?.includeInvalid ?? false;

    const startIds: string[] = [];
    const direct = this.db.get<{ id: string }>(
      `SELECT id FROM memory_entities WHERE id = ?`,
      [entityIdOrName],
    );
    if (direct) {
      startIds.push(direct.id);
    } else {
      for (const ent of this.findEntitiesByName(entityIdOrName, options?.scope)) {
        startIds.push(ent.id);
      }
    }

    const visited = new Set<string>();
    const queue: Array<{ id: string; depth: number }> = [];
    for (const id of startIds) {
      if (!visited.has(id) && visited.size < maxNodes) {
        visited.add(id);
        queue.push({ id, depth: 0 });
      }
    }

    const collectedEdges: KnowledgeRelationship[] = [];
    const seenEdges = new Set<string>();
    const memoryIds = new Set<string>();

    while (queue.length > 0 && visited.size <= maxNodes) {
      const current = queue.shift()!;
      if (current.depth >= maxDepth) continue;

      const validFilter = includeInvalid ? "" : "AND valid_to IS NULL";
      const rows = this.db.all<{
        id: string;
        source_entity_id: string;
        target_entity_id: string;
        relation_type: RelationType;
        memory_id: string | null;
        confidence: number;
        provenance: string;
        valid_from: string;
        valid_to: string | null;
        created_at: string;
      }>(
        `SELECT id, source_entity_id, target_entity_id, relation_type, memory_id, confidence, provenance, valid_from, valid_to, created_at
         FROM memory_relationships
         WHERE (source_entity_id = ? OR target_entity_id = ?) ${validFilter}`,
        [current.id, current.id],
      );

      for (const row of rows) {
        if (!seenEdges.has(row.id)) {
          seenEdges.add(row.id);
          collectedEdges.push({
            id: row.id,
            sourceEntityId: row.source_entity_id,
            targetEntityId: row.target_entity_id,
            relationType: row.relation_type,
            memoryId: row.memory_id,
            confidence: row.confidence,
            provenance: row.provenance,
            validFrom: row.valid_from,
            validTo: row.valid_to,
            createdAt: row.created_at,
          });
          if (row.memory_id) memoryIds.add(row.memory_id);
        }

        const neighbor =
          row.source_entity_id === current.id ? row.target_entity_id : row.source_entity_id;
        if (!visited.has(neighbor) && visited.size < maxNodes) {
          visited.add(neighbor);
          queue.push({ id: neighbor, depth: current.depth + 1 });
        }
      }
    }

    const entities: KnowledgeEntity[] = [];
    for (const id of visited) {
      const ent = this.db.get<{
        id: string;
        name: string;
        entity_type: string;
        aliases_json: string;
        scope: string;
        created_at: string;
      }>(
        `SELECT id, name, entity_type, aliases_json, scope, created_at FROM memory_entities WHERE id = ?`,
        [id],
      );
      if (ent) {
        entities.push({
          id: ent.id,
          name: ent.name,
          entityType: ent.entity_type,
          aliases: JSON.parse(ent.aliases_json) as string[],
          scope: ent.scope,
          createdAt: ent.created_at,
        });
      }
    }

    return {
      visitedEntityIds: Array.from(visited),
      entities,
      edges: collectedEdges,
      relatedMemoryIds: Array.from(memoryIds),
    };
  }

  storeEmbedding(itemId: string, spec: EmbeddingSpec, vector: readonly number[]): void {
    if (spec.dimensions <= 0 || vector.length !== spec.dimensions) {
      throw new Error(
        `Embedding dimension mismatch: expected ${spec.dimensions}, got ${vector.length}`,
      );
    }
    for (const v of vector) {
      if (!Number.isFinite(v)) {
        throw new Error("Embedding vector contains non-finite value");
      }
    }
    const now = new Date().toISOString();
    this.db.run(
      `INSERT INTO memory_embeddings (item_id, model_id, dimensions, model_version, vector_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(item_id) DO UPDATE SET
         model_id = excluded.model_id,
         dimensions = excluded.dimensions,
         model_version = excluded.model_version,
         vector_json = excluded.vector_json,
         updated_at = excluded.updated_at`,
      [itemId, spec.modelId, spec.dimensions, spec.modelVersion, JSON.stringify(vector), now],
    );
  }

  getEmbedding(itemId: string): { readonly spec: EmbeddingSpec; readonly vector: number[] } | null {
    const row = this.db.get<{
      model_id: string;
      dimensions: number;
      model_version: string;
      vector_json: string;
    }>(
      `SELECT model_id, dimensions, model_version, vector_json FROM memory_embeddings WHERE item_id = ?`,
      [itemId],
    );
    if (!row) return null;
    return {
      spec: {
        modelId: row.model_id,
        dimensions: row.dimensions,
        modelVersion: row.model_version,
      },
      vector: JSON.parse(row.vector_json) as number[],
    };
  }

  retrieve(query: string, options: HybridRetrieveOptions = {}): HybridSearchResult[] {
    const now = options.now ?? new Date();
    const nowIso = now.toISOString();
    const limit = Math.max(1, Math.min(100, options.limit ?? 10));
    const fusionMode = options.fusionMode ?? "weighted";
    const useMmr = options.useMmr ?? true;
    const mmrLambda = options.mmrLambda ?? 0.7;

    // 1. Pre-compute FTS5 + Graph candidate IDs so large corpora (>500) avoid O(N) full-table JS scans.
    const ftsScores = new Map<string, number>();
    const ftsQuery = sanitizeFtsQuery(query);
    if (ftsQuery) {
      try {
        const ftsRows = this.db.all<{ id: string; rank: number }>(
          `SELECT m.id, bm25(memory_fts) AS rank
           FROM memory_fts
           JOIN memory_items m ON m.id = memory_fts.item_id
           WHERE memory_fts MATCH ? AND m.valid_to IS NULL
           ORDER BY rank ASC
           LIMIT 250`,
          [ftsQuery],
        );
        if (ftsRows.length > 0) {
          const bestNeg = Math.abs(ftsRows[0]!.rank);
          const worstNeg = Math.abs(ftsRows[ftsRows.length - 1]!.rank);
          const span = Math.max(0.0001, bestNeg - worstNeg);
          for (const r of ftsRows) {
            const mag = Math.abs(r.rank);
            const norm = ftsRows.length === 1 ? 1 : 0.4 + 0.6 * ((mag - worstNeg) / span);
            ftsScores.set(r.id, Math.max(0, Math.min(1, norm)));
          }
        }
      } catch {
        // Fallback to token overlap below
      }
    }

    const queryTokens = tokenize(query);
    const graphBoostMap = new Map<string, number>();
    if (queryTokens.size > 0) {
      const candidateEntities = this.db.all<{
        id: string;
        name: string;
        aliases_json: string;
        scope: string;
      }>(`SELECT id, name, aliases_json, scope FROM memory_entities`);

      const matchedEntityIds: string[] = [];
      for (const ent of candidateEntities) {
        if (options.tenantScope && ent.scope !== options.tenantScope && ent.scope !== "personal") {
          continue;
        }
        const entTokens = tokenize(ent.name);
        const aliases = JSON.parse(ent.aliases_json) as string[];
        for (const a of aliases) {
          for (const t of tokenize(a)) entTokens.add(t);
        }
        let overlap = false;
        for (const qt of queryTokens) {
          if (entTokens.has(qt)) {
            overlap = true;
            break;
          }
        }
        if (overlap) matchedEntityIds.push(ent.id);
      }

      for (const entId of matchedEntityIds.slice(0, 6)) {
        const trav = this.traverseGraph(entId, { maxDepth: 2, maxNodes: 24 });
        for (const memId of trav.relatedMemoryIds) {
          graphBoostMap.set(memId, Math.max(graphBoostMap.get(memId) ?? 0, 0.85));
        }
      }
    }

    const totalActive =
      this.db.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM memory_items WHERE superseded_by IS NULL AND valid_to IS NULL`,
      )?.cnt ?? 0;

    let rows: CandidateRow[];
    if (totalActive > 500) {
      const candidateIds = new Set<string>([
        ...ftsScores.keys(),
        ...graphBoostMap.keys(),
      ]);
      const recentHighImp = this.db.all<{ id: string }>(
        `SELECT m.id
         FROM memory_items m
         LEFT JOIN memory_metadata mm ON mm.item_id = m.id
         WHERE m.superseded_by IS NULL
           AND m.valid_to IS NULL
           AND mm.deleted_at IS NULL
           AND (mm.expires_at IS NULL OR mm.expires_at > ?)
         ORDER BY COALESCE(mm.importance, 0.5) DESC, m.updated_at DESC
         LIMIT 200`,
        [nowIso],
      );
      for (const r of recentHighImp) candidateIds.add(r.id);

      const idList = Array.from(candidateIds).slice(0, 500);
      if (idList.length === 0) return [];
      const placeholders = idList.map(() => "?").join(",");
      rows = this.db.all<CandidateRow>(
        `SELECT
           m.id, m.kind, m.subject, m.predicate, m.value, m.source, m.confidence,
           m.scope, m.valid_from, m.valid_to, m.created_at, m.updated_at, m.superseded_by,
           mm.category, mm.importance, mm.access_count, mm.last_accessed_at,
           mm.last_verified_at, mm.privacy, mm.expires_at, mm.tenant_scope,
           mm.workspace_scope, mm.verification_state, mm.version, mm.deleted_at
         FROM memory_items m
         LEFT JOIN memory_metadata mm ON mm.item_id = m.id
         WHERE m.id IN (${placeholders})
           AND m.superseded_by IS NULL
           AND m.valid_to IS NULL
           AND mm.deleted_at IS NULL
           AND (mm.expires_at IS NULL OR mm.expires_at > ?)`,
        [...idList, nowIso],
      );
    } else {
      rows = this.db.all<CandidateRow>(
        `SELECT
           m.id, m.kind, m.subject, m.predicate, m.value, m.source, m.confidence,
           m.scope, m.valid_from, m.valid_to, m.created_at, m.updated_at, m.superseded_by,
           mm.category, mm.importance, mm.access_count, mm.last_accessed_at,
           mm.last_verified_at, mm.privacy, mm.expires_at, mm.tenant_scope,
           mm.workspace_scope, mm.verification_state, mm.version, mm.deleted_at
         FROM memory_items m
         LEFT JOIN memory_metadata mm ON mm.item_id = m.id
         WHERE m.superseded_by IS NULL
           AND m.valid_to IS NULL
           AND mm.deleted_at IS NULL
           AND (mm.expires_at IS NULL OR mm.expires_at > ?)`,
        [nowIso],
      );
    }

    const allowedRows: Array<{ meta: MemoryMetadataRecord; item: MemoryItem }> = [];
    for (const row of rows) {
      const category: MemoryCategory = row.category ?? defaultCategoryForKind(row.kind);
      if (options.categories && options.categories.length > 0 && !options.categories.includes(category)) {
        continue;
      }
      if (options.kinds && options.kinds.length > 0 && !options.kinds.includes(row.kind)) {
        continue;
      }

      const tenantScope = row.tenant_scope ?? "personal";
      if (options.tenantScope && tenantScope !== options.tenantScope) {
        continue;
      }

      const workspaceScope = row.workspace_scope ?? "";
      if (options.workspaceScope !== undefined) {
        if (options.strictWorkspace) {
          if (workspaceScope !== options.workspaceScope) continue;
        } else if (workspaceScope !== "" && workspaceScope !== options.workspaceScope) {
          continue;
        }
      }

      const privacy = defaultPrivacyForRow(row.privacy);
      if (privacy === "credential_excluded") continue;
      if (options.targetProviderIsCloud) {
        if (privacy === "local_only") continue;
        if (privacy === "workspace_private" && !options.approvedCloud) continue;
      }

      const item: MemoryItem = {
        id: row.id,
        kind: row.kind,
        subject: row.subject ?? "",
        predicate: row.predicate ?? "",
        value: row.value,
        source: row.source,
        confidence: row.confidence,
        scope: row.scope,
        validFrom: row.valid_from,
        validTo: row.valid_to,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        supersededBy: row.superseded_by,
      };
      const meta: MemoryMetadataRecord = {
        itemId: row.id,
        category,
        importance: row.importance ?? 0.5,
        accessCount: row.access_count ?? 0,
        lastAccessedAt: row.last_accessed_at,
        lastVerifiedAt: row.last_verified_at,
        privacy,
        expiresAt: row.expires_at,
        tenantScope,
        workspaceScope,
        verificationState: mapVerificationState(row.verification_state),
        version: row.version ?? 1,
        deletedAt: row.deleted_at,
      };
      allowedRows.push({ meta, item });
    }

    if (allowedRows.length === 0) return [];

    const semanticScores = new Map<string, number>();
    if (options.queryEmbedding && options.queryEmbeddingSpec) {
      const allowedIds = allowedRows.map((r) => r.item.id);
      const embPlaceholders = allowedIds.map(() => "?").join(",");
      const embRows = this.db.all<{
        item_id: string;
        model_id: string;
        dimensions: number;
        model_version: string;
        vector_json: string;
      }>(
        `SELECT item_id, model_id, dimensions, model_version, vector_json
         FROM memory_embeddings
         WHERE item_id IN (${embPlaceholders})
           AND model_id = ? AND model_version = ? AND dimensions = ?`,
        [
          ...allowedIds,
          options.queryEmbeddingSpec.modelId,
          options.queryEmbeddingSpec.modelVersion,
          options.queryEmbeddingSpec.dimensions,
        ],
      );

      for (const emb of embRows) {
        const vec = JSON.parse(emb.vector_json) as number[];
        const sim = cosineSimilarity(
          options.queryEmbedding,
          vec,
          options.queryEmbeddingSpec,
          {
            modelId: emb.model_id,
            dimensions: emb.dimensions,
            modelVersion: emb.model_version,
          },
        );
        if (sim !== null && sim > 0) {
          semanticScores.set(emb.item_id, sim);
        }
      }
    }

    const scored = allowedRows.map(({ meta, item }) => {
      const text = [item.subject, item.predicate, item.value].filter(Boolean).join(" ");
      const docTokens = tokenize(text);
      const tokenOverlap = queryTokens.size > 0 ? jaccardSimilarity(queryTokens, docTokens) : 0;
      const lexical = Math.max(ftsScores.get(item.id) ?? 0, tokenOverlap);
      const semantic = semanticScores.get(item.id) ?? 0;
      const graph = graphBoostMap.get(item.id) ?? 0;

      const updatedMs = Date.parse(item.updatedAt);
      const ageDays = Number.isFinite(updatedMs)
        ? Math.max(0, (now.getTime() - updatedMs) / (1000 * 60 * 60 * 24))
        : 0;
      const halfLife = CATEGORY_HALF_LIFE_DAYS[meta.category];
      const recency = Math.pow(2, -ageDays / halfLife);

      const baseConf = item.confidence ?? (item.source === "inferred" ? 0.5 : 0.8);
      const verificationBonus =
        meta.verificationState === "verified" ? 0.08 : meta.verificationState === "disputed" ? -0.15 : 0;
      const confidence = Math.max(0, Math.min(1, baseConf + verificationBonus));
      const importance = Math.max(0, Math.min(1, meta.importance));

      const hasSemantic = semantic > 0;
      const finalScore = hasSemantic
        ? 0.34 * semantic +
          0.28 * lexical +
          0.14 * graph +
          0.12 * recency +
          0.07 * confidence +
          0.05 * importance
        : 0.48 * lexical +
          0.18 * graph +
          0.16 * recency +
          0.11 * confidence +
          0.07 * importance;

      const matchedVia: Array<"lexical" | "semantic" | "graph"> = [];
      if (lexical > 0) matchedVia.push("lexical");
      if (semantic > 0) matchedVia.push("semantic");
      if (graph > 0) matchedVia.push("graph");

      return {
        record: { item, meta },
        score: finalScore,
        breakdown: {
          lexical,
          semantic,
          graph,
          recency,
          confidence,
          importance,
          finalScore,
        },
        matchedVia,
        tokens: docTokens,
      };
    });

    if (fusionMode === "rrf") {
      const k = 60;
      const rrfMap = new Map<string, number>();
      const addRankList = (sortedIds: readonly string[], weight: number): void => {
        for (let i = 0; i < sortedIds.length; i++) {
          const id = sortedIds[i]!;
          rrfMap.set(id, (rrfMap.get(id) ?? 0) + weight / (k + i + 1));
        }
      };

      addRankList(
        [...scored].filter((s) => s.breakdown.lexical > 0).sort((a, b) => b.breakdown.lexical - a.breakdown.lexical).map((s) => s.record.item.id),
        1.0,
      );
      addRankList(
        [...scored].filter((s) => s.breakdown.semantic > 0).sort((a, b) => b.breakdown.semantic - a.breakdown.semantic).map((s) => s.record.item.id),
        1.0,
      );
      addRankList(
        [...scored].filter((s) => s.breakdown.graph > 0).sort((a, b) => b.breakdown.graph - a.breakdown.graph).map((s) => s.record.item.id),
        0.7,
      );
      addRankList(
        [...scored].sort((a, b) => b.breakdown.recency - a.breakdown.recency).map((s) => s.record.item.id),
        0.35,
      );

      for (const s of scored) {
        const rrfScore = rrfMap.get(s.record.item.id) ?? 0;
        s.score = rrfScore;
        s.breakdown = { ...s.breakdown, finalScore: rrfScore };
      }
    }

    const nonEmptyQuery = query.trim().length > 0;
    const positiveSignal = scored.filter(
      (s) => s.breakdown.lexical > 0 || s.breakdown.semantic > 0 || s.breakdown.graph > 0,
    );
    const pool = nonEmptyQuery && positiveSignal.length > 0 ? positiveSignal : scored;

    pool.sort((a, b) => b.score - a.score);

    let finalSelection: typeof pool;
    if (useMmr && pool.length > 1) {
      const remaining = pool.slice(0, Math.max(limit * 3, 25));
      const selected: typeof pool = [];
      while (selected.length < limit && remaining.length > 0) {
        let bestIdx = 0;
        let bestMmr = -Infinity;
        for (let i = 0; i < remaining.length; i++) {
          const cand = remaining[i]!;
          let maxSim = 0;
          for (const sel of selected) {
            const sim = jaccardSimilarity(cand.tokens, sel.tokens);
            if (sim > maxSim) maxSim = sim;
          }
          const mmrScore = mmrLambda * cand.score - (1 - mmrLambda) * maxSim;
          if (mmrScore > bestMmr) {
            bestMmr = mmrScore;
            bestIdx = i;
          }
        }
        selected.push(remaining.splice(bestIdx, 1)[0]!);
      }
      finalSelection = selected;
    } else {
      finalSelection = pool.slice(0, limit);
    }

    if (options.recordAccess !== false && finalSelection.length > 0) {
      for (const res of finalSelection) {
        this.db.run(
          `UPDATE memory_metadata
           SET access_count = access_count + 1, last_accessed_at = ?
           WHERE item_id = ?`,
          [nowIso, res.record.item.id],
        );
      }
    }

    return finalSelection.map((s) => ({
      record: s.record,
      score: s.score,
      breakdown: s.breakdown,
      matchedVia: s.matchedVia,
    }));
  }

  toMemoryCandidates(query: string, options: HybridRetrieveOptions = {}): MemoryCandidate[] {
    const results = this.retrieve(query, options);
    return results.map(({ record, score, breakdown }) => {
      const { item, meta } = record;
      const content = [item.subject, item.predicate, item.value].filter(Boolean).join(": ");
      const provenance =
        item.source === "user_confirmed"
          ? "user_verified"
          : item.source === "execution" || item.source === "imported"
            ? "observed"
            : "inferred";
      return {
        id: item.id,
        kind: item.kind,
        content,
        relevance: Math.max(0, Math.min(1, score)),
        confidence: item.confidence ?? (item.source === "inferred" ? 0.5 : 0.8),
        provenance,
        freshness: breakdown.recency,
        sensitivity: meta.privacy,
      };
    });
  }
}
