export interface Migration {
  version: number;
  name: string;
  sql: string;
}

/**
 * Versioned schema history. Migrations are append-only: never edit an applied
 * migration, add a new one.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: "runtime_core",
    sql: `
      CREATE TABLE runs (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        input TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('running','waiting_for_approval','completed','failed','cancelled')),
        output TEXT,
        error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX runs_session_idx ON runs(session_id, created_at);

      CREATE TABLE run_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX run_events_run_idx ON run_events(run_id, seq);

      CREATE TABLE audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at TEXT NOT NULL,
        run_id TEXT,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        capability TEXT,
        resource TEXT,
        decision TEXT NOT NULL,
        detail TEXT NOT NULL
      );
      CREATE INDEX audit_log_at_idx ON audit_log(at);

      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('queued','running','completed','failed','cancelled','approval_blocked','retryable','interrupted','needs_reconciliation')),
        payload TEXT NOT NULL,
        idempotency_key TEXT UNIQUE,
        priority INTEGER NOT NULL DEFAULT 0,
        dependencies TEXT NOT NULL DEFAULT '[]',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 3,
        available_at TEXT NOT NULL,
        locked_by TEXT,
        effect_uncertain INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX tasks_status_idx ON tasks(status, available_at, priority);

      CREATE TABLE task_steps (
        id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        position INTEGER NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','running','completed','failed','skipped')),
        result TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX task_steps_task_idx ON task_steps(task_id, position);

      CREATE TABLE schedules (
        id TEXT PRIMARY KEY,
        task_kind TEXT NOT NULL,
        payload TEXT NOT NULL,
        next_run_at TEXT NOT NULL,
        every_seconds INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_task_id TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX schedules_due_idx ON schedules(enabled, next_run_at);
    `,
  },
  {
    version: 2,
    name: "personal_memory",
    sql: `
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY,
        title TEXT,
        summary TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (role IN ('user','assistant','tool','system')),
        content TEXT NOT NULL,
        created_at TEXT NOT NULL,
        metadata TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX messages_session_idx ON messages(session_id, id);

      CREATE TABLE memory_items (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('fact','preference','goal','commitment','outcome','note','project')),
        subject TEXT NOT NULL DEFAULT '',
        predicate TEXT NOT NULL DEFAULT '',
        value TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('user_confirmed','inferred','imported','execution')),
        confidence REAL,
        scope TEXT NOT NULL DEFAULT 'personal',
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        superseded_by TEXT REFERENCES memory_items(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX memory_items_active_idx ON memory_items(kind, subject, predicate, scope, valid_to);
      CREATE INDEX memory_items_created_idx ON memory_items(created_at);

      CREATE VIRTUAL TABLE memory_fts USING fts5(item_id UNINDEXED, text, tokenize = 'unicode61');

      CREATE TABLE memory_provenance (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id TEXT NOT NULL REFERENCES memory_items(id) ON DELETE CASCADE,
        origin TEXT NOT NULL,
        detail TEXT NOT NULL,
        at TEXT NOT NULL
      );
    `,
  },
  {
    version: 3,
    name: "credential_metadata",
    sql: `
      CREATE TABLE credential_metadata (
        name TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 4,
    name: "recovery_checkpoints",
    sql: `
      CREATE TABLE recovery_checkpoints (
        id TEXT PRIMARY KEY,
        scope_id TEXT NOT NULL,
        label TEXT NOT NULL,
        state TEXT NOT NULL,
        state_hash TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX recovery_checkpoints_scope_idx ON recovery_checkpoints(scope_id, created_at);
    `,
  },
  {
    version: 5,
    name: "credential_lifecycle",
    sql: `
      ALTER TABLE credential_metadata ADD COLUMN credential_type TEXT NOT NULL DEFAULT 'api_key';
      ALTER TABLE credential_metadata ADD COLUMN label TEXT NOT NULL DEFAULT '';
      ALTER TABLE credential_metadata ADD COLUMN created_at TEXT NOT NULL DEFAULT '';
      ALTER TABLE credential_metadata ADD COLUMN last_used_at TEXT;
      ALTER TABLE credential_metadata ADD COLUMN usage_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE credential_metadata ADD COLUMN expires_at TEXT;
      ALTER TABLE credential_metadata ADD COLUMN is_valid INTEGER NOT NULL DEFAULT 1;
    `,
  },
  {
    version: 6,
    name: "hybrid_memory_and_learning",
    sql: `
      CREATE TABLE IF NOT EXISTS memory_metadata (
        item_id TEXT PRIMARY KEY REFERENCES memory_items(id) ON DELETE CASCADE,
        category TEXT NOT NULL DEFAULT 'semantic'
          CHECK (category IN ('semantic','episodic','procedural','personal','working','failure')),
        importance REAL NOT NULL DEFAULT 0.5,
        access_count INTEGER NOT NULL DEFAULT 0,
        last_accessed_at TEXT,
        last_verified_at TEXT,
        privacy TEXT NOT NULL DEFAULT 'workspace_private'
          CHECK (privacy IN ('public','workspace_private','local_only','credential_excluded')),
        expires_at TEXT,
        tenant_scope TEXT NOT NULL DEFAULT 'personal',
        workspace_scope TEXT NOT NULL DEFAULT '',
        verification_state TEXT NOT NULL DEFAULT 'unverified'
          CHECK (verification_state IN ('unverified','verified','disputed')),
        version INTEGER NOT NULL DEFAULT 1,
        deleted_at TEXT
      );
      CREATE INDEX IF NOT EXISTS memory_metadata_cat_idx
        ON memory_metadata(category, tenant_scope, deleted_at, expires_at);

      CREATE TABLE IF NOT EXISTS memory_embeddings (
        item_id TEXT PRIMARY KEY REFERENCES memory_items(id) ON DELETE CASCADE,
        model_id TEXT NOT NULL,
        dimensions INTEGER NOT NULL,
        model_version TEXT NOT NULL DEFAULT '1',
        vector_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_entities (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]',
        scope TEXT NOT NULL DEFAULT 'personal',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_entities_name_idx ON memory_entities(name, scope);

      CREATE TABLE IF NOT EXISTS memory_relationships (
        id TEXT PRIMARY KEY,
        source_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
        target_entity_id TEXT NOT NULL REFERENCES memory_entities(id) ON DELETE CASCADE,
        relation_type TEXT NOT NULL,
        memory_id TEXT REFERENCES memory_items(id) ON DELETE SET NULL,
        confidence REAL NOT NULL DEFAULT 0.7,
        provenance TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        valid_to TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_rel_src_idx ON memory_relationships(source_entity_id, relation_type, valid_to);
      CREATE INDEX IF NOT EXISTS memory_rel_tgt_idx ON memory_relationships(target_entity_id, relation_type, valid_to);

      CREATE TABLE IF NOT EXISTS memory_experiences (
        id TEXT PRIMARY KEY,
        objective_category TEXT NOT NULL,
        environment_summary TEXT NOT NULL,
        plan_structure_json TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        verification_outcome TEXT NOT NULL,
        failure_category TEXT,
        recovery_action TEXT,
        recovery_succeeded INTEGER,
        completed INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        evidence_ref TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_exp_cat_idx ON memory_experiences(objective_category, created_at);

      CREATE TABLE IF NOT EXISTS memory_procedures (
        id TEXT PRIMARY KEY,
        task_category TEXT NOT NULL,
        preconditions_json TEXT NOT NULL,
        required_capabilities_json TEXT NOT NULL,
        tools_json TEXT NOT NULL,
        verification_reqs_json TEXT NOT NULL,
        recovery_strategies_json TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        scope TEXT NOT NULL DEFAULT 'personal',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_proc_cat_idx ON memory_procedures(task_category, scope);

      CREATE TABLE IF NOT EXISTS memory_user_model (
        key TEXT PRIMARY KEY,
        trait_type TEXT NOT NULL,
        value TEXT NOT NULL,
        source TEXT NOT NULL,
        confidence REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS memory_suppressions (
        pattern_hash TEXT PRIMARY KEY,
        reason TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 7,
    name: "autonomous_objectives_and_scheduling",
    sql: `
      CREATE TABLE IF NOT EXISTS objectives (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL DEFAULT 'user',
        tenant_scope TEXT NOT NULL DEFAULT 'personal',
        workspace_scope TEXT NOT NULL DEFAULT '',
        goal TEXT NOT NULL,
        requirements_json TEXT NOT NULL DEFAULT '[]',
        success_conditions_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 50,
        authorized_resources_json TEXT NOT NULL DEFAULT '[]',
        allowed_actions_json TEXT NOT NULL DEFAULT '[]',
        requires_approval INTEGER NOT NULL DEFAULT 0,
        trigger_config_json TEXT NOT NULL,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        missed_run_policy TEXT NOT NULL DEFAULT 'execute_once',
        deadline_at TEXT,
        next_run_at TEXT,
        budget_json TEXT NOT NULL,
        standing_auth_json TEXT,
        checkpoint_ref TEXT,
        memory_refs_json TEXT NOT NULL DEFAULT '[]',
        retention_days INTEGER NOT NULL DEFAULT 90,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS objectives_state_next_idx ON objectives(state, next_run_at);

      CREATE TABLE IF NOT EXISTS objective_occurrences (
        id TEXT PRIMARY KEY,
        objective_id TEXT NOT NULL REFERENCES objectives(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL,
        scheduled_for TEXT NOT NULL,
        state TEXT NOT NULL,
        worker_id TEXT,
        lease_epoch INTEGER NOT NULL DEFAULT 0,
        lease_expires_at TEXT,
        heartbeat_at TEXT,
        idempotency_key TEXT UNIQUE,
        task_id TEXT,
        checkpoint_id TEXT,
        effect_uncertain INTEGER NOT NULL DEFAULT 0,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        error TEXT,
        started_at TEXT,
        completed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS obj_occ_obj_idx ON objective_occurrences(objective_id, state);

      CREATE TABLE IF NOT EXISTS notifications (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        objective_id TEXT,
        dedup_key TEXT UNIQUE,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        urgency TEXT NOT NULL DEFAULT 'normal',
        delivered INTEGER NOT NULL DEFAULT 0,
        acknowledged INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS notifications_ack_idx ON notifications(acknowledged, created_at);
    `,
  },
  {
    version: 8,
    name: "mcp_ecosystem",
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_servers (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        transport_type TEXT NOT NULL
          CHECK (transport_type IN ('streamable_http','modern_stateless_http','legacy_sse','stdio')),
        endpoint_or_command TEXT NOT NULL,
        args_json TEXT NOT NULL DEFAULT '[]',
        protocol_version TEXT NOT NULL DEFAULT '2025-11-25',
        auth_mode TEXT NOT NULL DEFAULT 'none'
          CHECK (auth_mode IN ('none','api_key','bearer','oauth')),
        credential_ref TEXT,
        tenant_scope TEXT NOT NULL DEFAULT 'personal',
        workspace_scope TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        trust_level TEXT NOT NULL DEFAULT 'sandboxed'
          CHECK (trust_level IN ('trusted','verified','sandboxed','quarantined','blocked')),
        allowed_capabilities_json TEXT NOT NULL DEFAULT '["tools"]',
        allowed_tools_json TEXT,
        approved_scopes_json TEXT NOT NULL DEFAULT '[]',
        config_version INTEGER NOT NULL DEFAULT 1,
        catalog_hash TEXT,
        last_verified_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_discovery_cache (
        cache_key TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
        tools_json TEXT NOT NULL DEFAULT '[]',
        resources_json TEXT NOT NULL DEFAULT '[]',
        resource_templates_json TEXT NOT NULL DEFAULT '[]',
        prompts_json TEXT NOT NULL DEFAULT '[]',
        expires_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_audit_trust (
        id TEXT PRIMARY KEY,
        server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
        from_trust TEXT NOT NULL,
        to_trust TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mcp_reliability (
        tool_key TEXT PRIMARY KEY,
        server_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        total_duration_ms INTEGER NOT NULL DEFAULT 0,
        last_schema_hash TEXT,
        last_error TEXT,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 9,
    name: "personal_productivity",
    sql: `
      CREATE TABLE IF NOT EXISTS productivity_accounts (
        account_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL CHECK (provider IN ('local','google','microsoft','mcp')),
        display_name TEXT NOT NULL,
        tenant_id TEXT NOT NULL DEFAULT 'personal',
        workspace_scope TEXT NOT NULL DEFAULT 'default',
        credential_ref TEXT NOT NULL,
        scopes_json TEXT NOT NULL DEFAULT '[]',
        capabilities_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','expired','revoked','error')),
        token_expires_at TEXT,
        last_verified_at TEXT,
        config_version INTEGER NOT NULL DEFAULT 1,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS prod_accounts_provider_idx ON productivity_accounts(provider, status);

      CREATE TABLE IF NOT EXISTS productivity_sync_cursors (
        account_id TEXT NOT NULL REFERENCES productivity_accounts(account_id) ON DELETE CASCADE,
        resource_type TEXT NOT NULL,
        cursor TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (account_id, resource_type)
      );

      CREATE TABLE IF NOT EXISTS personal_tasks (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL DEFAULT 'local',
        title TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','in_progress','completed','cancelled')),
        priority INTEGER NOT NULL DEFAULT 2 CHECK (priority BETWEEN 1 AND 5),
        importance INTEGER NOT NULL DEFAULT 2 CHECK (importance BETWEEN 1 AND 5),
        due_at TEXT,
        effort_minutes INTEGER NOT NULL DEFAULT 30,
        dependencies_json TEXT NOT NULL DEFAULT '[]',
        reminder_at TEXT,
        external_id TEXT,
        revision TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS personal_tasks_status_idx ON personal_tasks(account_id, status, due_at);

      CREATE TABLE IF NOT EXISTS productivity_cache (
        cache_key TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        resource_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        revision TEXT,
        expires_at TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS prod_cache_account_idx ON productivity_cache(account_id, resource_type, expires_at);

      CREATE TABLE IF NOT EXISTS external_mutations (
        mutation_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        target_hash TEXT NOT NULL,
        certainty TEXT NOT NULL CHECK (certainty IN ('not_dispatched','dispatched','confirmed_success','confirmed_failed','partial','uncertain','cancelled_local','cancelled_remote')),
        external_id TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ext_mut_hash_idx ON external_mutations(account_id, operation, target_hash);
    `,
  },
  {
    version: 10,
    name: "productivity_reminders_and_rotation",
    sql: `
      -- Rotation bookkeeping only. Secrets stay in the OS-backed credential
      -- store; these columns carry non-secret state and fencing counters.
      ALTER TABLE productivity_accounts ADD COLUMN rotation_generation INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE productivity_accounts ADD COLUMN rotation_required INTEGER NOT NULL DEFAULT 0;

      -- Binds a personal task reminder or recurring briefing to the single M08
      -- objective that owns its schedule. No separate timer authority exists.
      CREATE TABLE IF NOT EXISTS productivity_schedule_bindings (
        binding_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('reminder','briefing')),
        source_id TEXT NOT NULL,
        objective_id TEXT NOT NULL,
        spec_hash TEXT NOT NULL,
        spec_json TEXT NOT NULL DEFAULT '{}',
        last_dispatched_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (kind, source_id)
      );
      CREATE INDEX IF NOT EXISTS prod_bindings_objective_idx ON productivity_schedule_bindings(objective_id);
    `,
  },
];
