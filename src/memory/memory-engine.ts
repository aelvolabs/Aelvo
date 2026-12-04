import type { MemoryCandidate } from "../intelligence/context/units.js";
import type { Db } from "../storage/db.js";
import type {
  EmbeddingSpec,
  EnhancedMemoryRecord,
  ExperienceRecord,
  MemoryBackendBoundary,
  MemoryCategory,
  MemoryFormationCandidate,
  MemoryMetadataRecord,
} from "./contracts.js";
import { hashMemoryPattern, MemoryFormationPipeline } from "./formation.js";
import { ExperienceAndLearningEngine, UserModelManager } from "./learning.js";
import { HybridMemoryEngine, type HybridRetrieveOptions, type HybridSearchResult } from "./retrieval.js";
import type { MemoryItem, MemoryService } from "./service.js";

export interface RememberEnhancedOptions {
  readonly embedding?: { readonly spec: EmbeddingSpec; readonly vector: readonly number[] };
  readonly entityName?: string;
  readonly entityType?: string;
}

export class MemoryEngine implements MemoryBackendBoundary {
  readonly formation: MemoryFormationPipeline;
  readonly retrieval: HybridMemoryEngine;
  readonly learning: ExperienceAndLearningEngine;
  readonly userModel: UserModelManager;

  constructor(
    private readonly db: Db,
    readonly memoryService: MemoryService,
  ) {
    this.formation = new MemoryFormationPipeline(db);
    this.retrieval = new HybridMemoryEngine(db, memoryService);
    this.learning = new ExperienceAndLearningEngine(db);
    this.userModel = new UserModelManager(db);
  }

  rememberEnhanced(
    candidate: MemoryFormationCandidate,
    options?: RememberEnhancedOptions,
  ): EnhancedMemoryRecord | null {
    const decision = this.formation.validateCandidate(candidate);
    if (!decision.accepted || !decision.sanitizedCandidate) {
      return null;
    }

    const normalized = decision.sanitizedCandidate;
    const tenantScope = normalized.tenantScope ?? "personal";
    const workspaceScope = normalized.workspaceScope ?? "";
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      let item: MemoryItem | undefined;
      let version = 1;

      if (normalized.subject && normalized.predicate) {
        const existing = this.db.get<{
          id: string;
          value: string;
          confidence: number | null;
          version: number | null;
        }>(
          `SELECT m.id, m.value, m.confidence, mm.version
           FROM memory_items m
           LEFT JOIN memory_metadata mm ON mm.item_id = m.id
           WHERE m.superseded_by IS NULL
             AND m.valid_to IS NULL
             AND mm.deleted_at IS NULL
             AND m.kind = ?
             AND lower(COALESCE(m.subject, '')) = lower(?)
             AND lower(COALESCE(m.predicate, '')) = lower(?)
             AND COALESCE(mm.tenant_scope, 'personal') = ?
             AND COALESCE(mm.workspace_scope, '') = ?
           ORDER BY m.updated_at DESC
           LIMIT 1`,
          [
            normalized.kind,
            normalized.subject,
            normalized.predicate,
            tenantScope,
            workspaceScope,
          ],
        );

        if (existing) {
          const existingConf = existing.confidence ?? 0.5;
          if (existing.value.trim().toLowerCase() === normalized.value.trim().toLowerCase()) {
            this.db.run(
              `UPDATE memory_items SET confidence = MAX(COALESCE(confidence, 0.5), ?), updated_at = ? WHERE id = ?`,
              [normalized.confidence ?? 0.7, now, existing.id],
            );
            this.db.run(
              `INSERT INTO memory_metadata (
                 item_id, category, importance, access_count, last_accessed_at, last_verified_at,
                 privacy, expires_at, tenant_scope, workspace_scope, verification_state, version, deleted_at
               ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, 1, NULL)
               ON CONFLICT(item_id) DO UPDATE SET
                 importance = MAX(memory_metadata.importance, excluded.importance),
                 verification_state = CASE
                   WHEN excluded.verification_state = 'verified' THEN 'verified'
                   ELSE memory_metadata.verification_state
                 END,
                 last_verified_at = COALESCE(excluded.last_verified_at, memory_metadata.last_verified_at)`,
              [
                existing.id,
                normalized.category,
                normalized.importance ?? 0.5,
                normalized.verificationState === "verified" ? now : null,
                normalized.privacy ?? "workspace_private",
                normalized.expiresAt ?? null,
                tenantScope,
                workspaceScope,
                normalized.verificationState ?? "unverified",
              ],
            );
            item = this.memoryService.get(existing.id);
            version = existing.version ?? 1;
          } else if (
            normalized.source === "user_confirmed" ||
            (normalized.confidence ?? 0.7) >= existingConf
          ) {
            item = this.memoryService.correct(
              existing.id,
              normalized.value,
              normalized.origin ?? "memory_engine",
            );
            version = (existing.version ?? 1) + 1;
          }
        }
      }

      if (!item) {
        item = this.memoryService.remember({
          kind: normalized.kind,
          value: normalized.value,
          source: normalized.source,
          ...(normalized.subject === undefined ? {} : { subject: normalized.subject }),
          ...(normalized.predicate === undefined ? {} : { predicate: normalized.predicate }),
          ...(normalized.confidence === undefined ? {} : { confidence: normalized.confidence }),
          ...(normalized.origin === undefined ? {} : { origin: normalized.origin }),
        });
      }

      const importance = Math.max(0, Math.min(1, normalized.importance ?? 0.5));
      const privacy = normalized.privacy ?? "workspace_private";
      const verificationState = normalized.verificationState ?? "unverified";

      this.db.run(
        `INSERT INTO memory_metadata (
           item_id, category, importance, access_count, last_accessed_at, last_verified_at,
           privacy, expires_at, tenant_scope, workspace_scope, verification_state, version, deleted_at
         ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, ?, ?, NULL)
         ON CONFLICT(item_id) DO UPDATE SET
           category = excluded.category,
           importance = excluded.importance,
           privacy = excluded.privacy,
           expires_at = excluded.expires_at,
           tenant_scope = excluded.tenant_scope,
           workspace_scope = excluded.workspace_scope,
           verification_state = excluded.verification_state,
           version = excluded.version,
           deleted_at = NULL`,
        [
          item.id,
          normalized.category,
          importance,
          verificationState === "verified" ? now : null,
          privacy,
          normalized.expiresAt ?? null,
          tenantScope,
          workspaceScope,
          verificationState,
          version,
        ],
      );

      if (options?.embedding) {
        this.retrieval.storeEmbedding(item.id, options.embedding.spec, options.embedding.vector);
      }

      if (options?.entityName) {
        const ent = this.retrieval.upsertKnowledgeEntity({
          name: options.entityName,
          entityType: options.entityType ?? "concept",
          scope: tenantScope,
        });
        if (normalized.subject && normalized.subject.toLowerCase() !== ent.name.toLowerCase()) {
          const subjEnt = this.retrieval.upsertKnowledgeEntity({
            name: normalized.subject,
            entityType: "subject",
            scope: tenantScope,
          });
          this.retrieval.addRelationship({
            sourceEntityId: subjEnt.id,
            targetEntityId: ent.id,
            relationType: "related_to",
            memoryId: item.id,
            confidence: item.confidence ?? 0.7,
            provenance: `memory:${item.id}`,
          });
        }
      }

      const meta: MemoryMetadataRecord = {
        itemId: item.id,
        category: normalized.category,
        importance,
        accessCount: 0,
        lastAccessedAt: null,
        lastVerifiedAt: verificationState === "verified" ? now : null,
        privacy,
        expiresAt: normalized.expiresAt ?? null,
        tenantScope,
        workspaceScope,
        verificationState,
        version,
        deletedAt: null,
      };
      return { item, meta };
    });
  }

  correctMemory(
    id: string,
    newValue: string,
    origin = "user_correction",
  ): EnhancedMemoryRecord {
    const prevMeta = this.getMetadata(id);
    const updated = this.memoryService.correct(id, newValue, origin);
    const now = new Date().toISOString();
    const nextVersion = (prevMeta?.version ?? 1) + 1;

    this.db.run(
      `INSERT INTO memory_metadata (
         item_id, category, importance, access_count, last_accessed_at, last_verified_at,
         privacy, expires_at, tenant_scope, workspace_scope, verification_state, version, deleted_at
       ) VALUES (?, ?, ?, 0, NULL, ?, ?, ?, ?, ?, 'verified', ?, NULL)
       ON CONFLICT(item_id) DO UPDATE SET
         verification_state = 'verified',
         last_verified_at = excluded.last_verified_at,
         version = excluded.version`,
      [
        updated.id,
        prevMeta?.category ?? "personal",
        prevMeta?.importance ?? 0.8,
        now,
        prevMeta?.privacy ?? "workspace_private",
        prevMeta?.expiresAt ?? null,
        prevMeta?.tenantScope ?? "personal",
        prevMeta?.workspaceScope ?? "",
        nextVersion,
      ],
    );

    const meta = this.getMetadata(updated.id)!;
    return { item: updated, meta };
  }

  getMetadata(itemId: string): MemoryMetadataRecord | null {
    const row = this.db.get<{
      item_id: string;
      category: MemoryCategory;
      importance: number;
      access_count: number;
      last_accessed_at: string | null;
      last_verified_at: string | null;
      privacy: MemoryMetadataRecord["privacy"];
      expires_at: string | null;
      tenant_scope: string;
      workspace_scope: string;
      verification_state: MemoryMetadataRecord["verificationState"];
      version: number;
      deleted_at: string | null;
    }>(`SELECT * FROM memory_metadata WHERE item_id = ?`, [itemId]);
    if (!row) return null;
    return {
      itemId: row.item_id,
      category: row.category,
      importance: row.importance,
      accessCount: row.access_count,
      lastAccessedAt: row.last_accessed_at,
      lastVerifiedAt: row.last_verified_at,
      privacy: row.privacy,
      expiresAt: row.expires_at,
      tenantScope: row.tenant_scope,
      workspaceScope: row.workspace_scope,
      verificationState: row.verification_state,
      version: row.version,
      deletedAt: row.deleted_at,
    };
  }

  forget(
    id: string,
    options?: { readonly suppressRegeneration?: boolean; readonly reason?: string },
  ): boolean {
    const existing = this.memoryService.get(id);
    if (!existing) return false;

    const suppress = options?.suppressRegeneration !== false;
    const now = new Date().toISOString();

    return this.db.transaction(() => {
      if (suppress) {
        const patternHash = hashMemoryPattern(
          existing.kind,
          existing.subject,
          existing.predicate,
          existing.value,
        );
        this.db.run(
          `INSERT INTO memory_suppressions (pattern_hash, reason, created_at)
           VALUES (?, ?, ?)
           ON CONFLICT(pattern_hash) DO UPDATE SET reason = excluded.reason`,
          [patternHash, options?.reason ?? "user_forgotten", now],
        );
      }

      this.db.run(`DELETE FROM memory_relationships WHERE memory_id = ?`, [id]);
      return this.memoryService.delete(id);
    });
  }

  clearCategory(category: MemoryCategory): number {
    const rows = this.db.all<{ item_id: string }>(
      `SELECT item_id FROM memory_metadata WHERE category = ?`,
      [category],
    );
    let removed = 0;
    for (const r of rows) {
      if (this.forget(r.item_id, { suppressRegeneration: false })) {
        removed += 1;
      }
    }
    return removed;
  }

  retrieve(query: string, options?: HybridRetrieveOptions): HybridSearchResult[] {
    return this.retrieval.retrieve(query, options);
  }

  retrieveForContext(query: string, options?: HybridRetrieveOptions): MemoryCandidate[] {
    return this.retrieval.toMemoryCandidates(query, options);
  }

  async recordObservation(candidate: MemoryFormationCandidate): Promise<EnhancedMemoryRecord | null> {
    return this.rememberEnhanced(candidate);
  }

  async retrieveRelevant(
    query: string,
    options?: { limit?: number; tenantScope?: string; workspaceScope?: string },
  ): Promise<readonly EnhancedMemoryRecord[]> {
    return this.retrieval
      .retrieve(query, {
        ...(options?.limit === undefined ? {} : { limit: options.limit }),
        ...(options?.tenantScope === undefined ? {} : { tenantScope: options.tenantScope }),
        ...(options?.workspaceScope === undefined ? {} : { workspaceScope: options.workspaceScope }),
      })
      .map((r) => r.record);
  }

  async recordExperience(
    experience: Omit<ExperienceRecord, "id" | "createdAt">,
  ): Promise<ExperienceRecord> {
    const rec = this.learning.recordExperience(experience);
    this.learning.extractProcedure(rec);
    return rec;
  }

  async consolidate(options?: {
    readonly maxBatch?: number;
    readonly now?: Date;
  }): Promise<{ merged: number; expired: number }> {
    const nowIso = (options?.now ?? new Date()).toISOString();
    const maxBatch = Math.max(10, Math.min(1000, options?.maxBatch ?? 250));

    return this.db.transaction(() => {
      let expired = 0;
      let merged = 0;

      const expiredRows = this.db.all<{ item_id: string }>(
        `SELECT item_id FROM memory_metadata
         WHERE expires_at IS NOT NULL AND expires_at <= ?
         LIMIT ?`,
        [nowIso, maxBatch],
      );
      for (const r of expiredRows) {
        if (this.forget(r.item_id, { suppressRegeneration: false })) {
          expired += 1;
        }
      }

      const activeRows = this.db.all<{
        id: string;
        kind: string;
        subject: string | null;
        predicate: string | null;
        value: string;
        confidence: number | null;
        updated_at: string;
        tenant_scope: string | null;
        workspace_scope: string | null;
        verification_state: string | null;
      }>(
        `SELECT m.id, m.kind, m.subject, m.predicate, m.value, m.confidence, m.updated_at,
                mm.tenant_scope, mm.workspace_scope, mm.verification_state
         FROM memory_items m
         LEFT JOIN memory_metadata mm ON mm.item_id = m.id
         WHERE m.superseded_by IS NULL AND m.valid_to IS NULL AND mm.deleted_at IS NULL
         ORDER BY
           CASE WHEN mm.verification_state = 'verified' THEN 1 ELSE 0 END DESC,
           COALESCE(m.confidence, 0.5) DESC,
           m.updated_at DESC
         LIMIT ?`,
        [maxBatch],
      );

      const seen = new Map<string, string>();
      for (const row of activeRows) {
        const key = [
          row.kind,
          (row.subject ?? "").trim().toLowerCase(),
          (row.predicate ?? "").trim().toLowerCase(),
          row.value.trim().toLowerCase(),
          row.tenant_scope ?? "personal",
          row.workspace_scope ?? "",
        ].join("|");

        if (seen.has(key)) {
          if (this.forget(row.id, { suppressRegeneration: false })) {
            merged += 1;
          }
        } else {
          seen.set(key, row.id);
        }
      }

      this.db.run(
        `DELETE FROM memory_embeddings
         WHERE item_id IN (SELECT id FROM memory_items WHERE superseded_by IS NOT NULL)`,
      );

      return { merged, expired };
    });
  }
}
