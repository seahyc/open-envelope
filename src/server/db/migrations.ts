import type Database from 'better-sqlite3';
import { applyTenancyV13 } from './tenancy-migration.js';

export interface Migration {
  version: number;
  name: string;
  up: string;
}

export const migrations: Migration[] = [
  {
    version: 1,
    name: 'initial_schema',
    up: `
      CREATE TABLE IF NOT EXISTS raw_documents (
        hash TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        uploaded_at INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY,
        document_hash TEXT NOT NULL,
        account_hint TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        fx_amount_cents INTEGER,
        fx_currency TEXT,
        timestamp INTEGER NOT NULL,
        merchant_text TEXT NOT NULL,
        reference TEXT,
        kind TEXT NOT NULL,
        adapter_name TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (document_hash) REFERENCES raw_documents(hash)
      );

      CREATE INDEX IF NOT EXISTS idx_observations_document ON observations(document_hash);
      CREATE INDEX IF NOT EXISTS idx_observations_account ON observations(account_hint);
      CREATE INDEX IF NOT EXISTS idx_observations_timestamp ON observations(timestamp);

      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        aliases TEXT NOT NULL,
        account_group TEXT NOT NULL,
        opened_at INTEGER,
        closed_at INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        currency TEXT NOT NULL,
        fx_amount_cents INTEGER,
        fx_currency TEXT,
        timestamp INTEGER NOT NULL,
        merchant_text TEXT NOT NULL,
        normalized_merchant TEXT,
        state TEXT NOT NULL,
        category TEXT,
        envelope_id TEXT,
        linked_transaction_id TEXT,
        observation_ids TEXT NOT NULL,
        notes TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id),
        FOREIGN KEY (linked_transaction_id) REFERENCES transactions(id)
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_account ON transactions(account_id);
      CREATE INDEX IF NOT EXISTS idx_transactions_timestamp ON transactions(timestamp);
      CREATE INDEX IF NOT EXISTS idx_transactions_state ON transactions(state);

      CREATE TABLE IF NOT EXISTS statement_periods (
        id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        start_date INTEGER NOT NULL,
        end_date INTEGER NOT NULL,
        opening_balance_cents INTEGER NOT NULL,
        closing_balance_cents INTEGER NOT NULL,
        document_hash TEXT,
        reconciled_at INTEGER,
        discrepancy_cents INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (account_id) REFERENCES accounts(id),
        FOREIGN KEY (document_hash) REFERENCES raw_documents(hash)
      );

      CREATE INDEX IF NOT EXISTS idx_statement_periods_account ON statement_periods(account_id);

      CREATE TABLE IF NOT EXISTS merchant_rules (
        id TEXT PRIMARY KEY,
        pattern TEXT NOT NULL,
        category TEXT NOT NULL,
        envelope_id TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS envelopes (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner TEXT NOT NULL,
        monthly_target_cents INTEGER,
        color TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS budget_allocations (
        id TEXT PRIMARY KEY,
        envelope_id TEXT NOT NULL,
        month TEXT NOT NULL,
        allocated_cents INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (envelope_id) REFERENCES envelopes(id),
        UNIQUE(envelope_id, month)
      );

      CREATE INDEX IF NOT EXISTS idx_budget_allocations_month ON budget_allocations(month);

      CREATE TABLE IF NOT EXISTS adapter_configs (
        name TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        config TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        applied_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS review_queue (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT,
        resolved INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_review_queue_resolved 
      ON review_queue(resolved, created_at DESC);

      CREATE TABLE IF NOT EXISTS merchant_normalizations (
        id TEXT PRIMARY KEY,
        raw_merchant TEXT NOT NULL UNIQUE,
        normalized_name TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_merchant_normalizations_raw
      ON merchant_normalizations(raw_merchant);
    `,
  },
  {
    version: 2,
    name: 'review_queue_document_hash',
    up: `
      CREATE TABLE IF NOT EXISTS review_queue (
        id TEXT PRIMARY KEY,
        observation_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        detail TEXT,
        resolved INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_review_queue_resolved 
      ON review_queue(resolved, created_at DESC);

      CREATE TABLE IF NOT EXISTS merchant_normalizations (
        id TEXT PRIMARY KEY,
        raw_merchant TEXT NOT NULL UNIQUE,
        normalized_name TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_merchant_normalizations_raw
      ON merchant_normalizations(raw_merchant);

      CREATE TABLE review_queue_new (
        id TEXT PRIMARY KEY,
        observation_id TEXT,
        document_hash TEXT,
        reason TEXT NOT NULL,
        detail TEXT,
        resolved INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );

      INSERT INTO review_queue_new (id, observation_id, reason, detail, resolved, created_at, resolved_at)
      SELECT id, observation_id, reason, detail, resolved, created_at, resolved_at
      FROM review_queue
      WHERE EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_queue');

      DROP TABLE IF EXISTS review_queue;
      ALTER TABLE review_queue_new RENAME TO review_queue;

      CREATE INDEX IF NOT EXISTS idx_review_queue_resolved 
      ON review_queue(resolved, created_at DESC);
      
      CREATE INDEX IF NOT EXISTS idx_review_queue_observation
      ON review_queue(observation_id) WHERE observation_id IS NOT NULL;
      
      CREATE INDEX IF NOT EXISTS idx_review_queue_document
      ON review_queue(document_hash) WHERE document_hash IS NOT NULL;
    `,
  },
  {
    version: 3,
    name: 'ensure_normalized_merchant_column',
    up: `
      DROP TABLE IF EXISTS transactions_new;
      
      SELECT CASE
        WHEN NOT EXISTS (
          SELECT 1 FROM pragma_table_info('transactions') 
          WHERE name = 'normalized_merchant'
        )
        THEN (
          SELECT 'ALTER TABLE transactions ADD COLUMN normalized_merchant TEXT'
        )
        ELSE 'SELECT 1'
      END as sql;
    `,
  },
  {
    version: 4,
    name: 'statement_import_flags',
    up: `
      ALTER TABLE observations ADD COLUMN is_statement INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE statement_periods ADD COLUMN status TEXT NOT NULL DEFAULT 'balanced';
    `,
  },
  {
    version: 5,
    name: 'pipeline_run_tables',
    up: `
      CREATE TABLE IF NOT EXISTS pipeline_runs (
        id TEXT PRIMARY KEY,
        document_hash TEXT,
        filename TEXT,
        adapter_name TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL,
        observations_created INTEGER NOT NULL DEFAULT 0,
        transactions_created INTEGER NOT NULL DEFAULT 0,
        transactions_merged INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        flagged_count INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_pipeline_runs_started
      ON pipeline_runs(started_at DESC);

      CREATE TABLE IF NOT EXISTS stage_runs (
        id TEXT PRIMARY KEY,
        pipeline_run_id TEXT NOT NULL,
        stage_name TEXT NOT NULL,
        stage_version TEXT NOT NULL,
        adapter_name TEXT,
        started_at INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        input_count INTEGER NOT NULL DEFAULT 0,
        output_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        flagged_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL,
        error_message TEXT,
        FOREIGN KEY (pipeline_run_id) REFERENCES pipeline_runs(id)
      );

      CREATE INDEX IF NOT EXISTS idx_stage_runs_pipeline
      ON stage_runs(pipeline_run_id, started_at);
    `,
  },
  {
    version: 6,
    name: 'categoriser_memory',
    up: `
      CREATE TABLE IF NOT EXISTS merchant_memory (
        merchant_key TEXT NOT NULL,
        category_id TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        flag_ask INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (merchant_key, category_id)
      );

      CREATE TABLE IF NOT EXISTS category_exemplars (
        id TEXT PRIMARY KEY,
        merchant_key TEXT NOT NULL,
        account_id TEXT,
        amount_cents INTEGER NOT NULL,
        amount_band TEXT NOT NULL,
        memo TEXT,
        category_id TEXT NOT NULL,
        source TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_category_exemplars_category
      ON category_exemplars(category_id);

      CREATE VIRTUAL TABLE IF NOT EXISTS category_exemplars_fts USING fts5(
        merchant_key,
        account_id,
        memo,
        amount_band,
        category_id UNINDEXED,
        exemplar_id UNINDEXED
      );
    `,
  },
  {
    version: 7,
    name: 'household_members',
    up: `
      CREATE TABLE IF NOT EXISTS household_members (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL COLLATE NOCASE,
        email TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(name)
      );

      CREATE INDEX IF NOT EXISTS idx_household_members_name
      ON household_members(name);
    `,
  },
  {
    version: 8,
    name: 'review_undos',
    up: `
      CREATE TABLE IF NOT EXISTS review_undos (
        id TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_review_undos_created
      ON review_undos(created_at);
    `,
  },
  {
    version: 9,
    name: 'merchant_enrichments',
    up: `
      CREATE TABLE IF NOT EXISTS merchant_enrichments (
        merchant_key TEXT PRIMARY KEY,
        payee_name TEXT NOT NULL,
        uen TEXT,
        source TEXT NOT NULL,
        registered_name TEXT,
        entity_status TEXT,
        ssic_code TEXT,
        ssic_description TEXT,
        web_description TEXT,
        source_urls TEXT,
        fetched_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_merchant_enrichments_uen
      ON merchant_enrichments(uen);
    `,
  },
  {
    version: 10,
    name: 'context_signals',
    up: `
      CREATE TABLE IF NOT EXISTS location_devices (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        secret_salt TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );

      CREATE TABLE IF NOT EXISTS location_points (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy_m REAL,
        recorded_at INTEGER NOT NULL,
        received_at INTEGER NOT NULL,
        raw_json TEXT,
        FOREIGN KEY (member_id) REFERENCES household_members(id),
        FOREIGN KEY (device_id) REFERENCES location_devices(id)
      );
      CREATE INDEX IF NOT EXISTS idx_location_points_recorded
        ON location_points(recorded_at);
      CREATE INDEX IF NOT EXISTS idx_location_points_member
        ON location_points(member_id, recorded_at);

      CREATE TABLE IF NOT EXISTS place_visits (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        arrived_at INTEGER NOT NULL,
        left_at INTEGER NOT NULL,
        place_name TEXT,
        place_source TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_place_visits_member
        ON place_visits(member_id, arrived_at);

      CREATE TABLE IF NOT EXISTS geocode_cache (
        cache_key TEXT PRIMARY KEY,
        place_name TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS member_calendar_feeds (
        member_id TEXT PRIMARY KEY,
        ical_url_sealed TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );

      CREATE TABLE IF NOT EXISTS calendar_events (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        title TEXT NOT NULL,
        location TEXT,
        starts_at INTEGER NOT NULL,
        ends_at INTEGER NOT NULL,
        fetched_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_calendar_events_member
        ON calendar_events(member_id, starts_at);

      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        merchant TEXT NOT NULL,
        order_ref TEXT NOT NULL,
        member_id TEXT,
        total_cents INTEGER,
        currency TEXT NOT NULL DEFAULT 'SGD',
        ordered_at INTEGER,
        source_hash TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(merchant, order_ref),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );

      CREATE TABLE IF NOT EXISTS order_items (
        id TEXT PRIMARY KEY,
        order_id TEXT NOT NULL,
        name TEXT NOT NULL,
        qty REAL NOT NULL DEFAULT 1,
        unit_cents INTEGER,
        line_cents INTEGER,
        FOREIGN KEY (order_id) REFERENCES orders(id)
      );

      CREATE TABLE IF NOT EXISTS context_links (
        id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        source_id TEXT NOT NULL,
        confidence REAL,
        snippet TEXT NOT NULL,
        proposed_split TEXT,
        status TEXT NOT NULL DEFAULT 'proposed',
        created_at INTEGER NOT NULL,
        UNIQUE(transaction_id, kind, source_id),
        FOREIGN KEY (transaction_id) REFERENCES transactions(id)
      );
      CREATE INDEX IF NOT EXISTS idx_context_links_tx
        ON context_links(transaction_id);

      CREATE TABLE IF NOT EXISTS spent_attributions (
        transaction_id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        source TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'proposed',
        FOREIGN KEY (transaction_id) REFERENCES transactions(id),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
    `,
  },
  {
    version: 11,
    name: 'push_subscriptions',
    up: `
      CREATE TABLE IF NOT EXISTS push_subscriptions (
        id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `,
  },
  {
    version: 12,
    name: 'context_connections',
    up: `
      CREATE TABLE IF NOT EXISTS ingest_mailboxes (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL UNIQUE,
        local_part TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_received_at INTEGER,
        last_error TEXT,
        gmail_verify_code TEXT,
        gmail_verify_link TEXT,
        gmail_verify_at INTEGER,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_ingest_mailboxes_local
        ON ingest_mailboxes(local_part);

      CREATE TABLE IF NOT EXISTS inbound_mail (
        id TEXT PRIMARY KEY,
        member_id TEXT,
        document_hash TEXT NOT NULL,
        kind TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_inbound_mail_received
        ON inbound_mail(received_at);
      CREATE INDEX IF NOT EXISTS idx_inbound_mail_member
        ON inbound_mail(member_id, received_at);

      CREATE TABLE IF NOT EXISTS extension_tokens (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL,
        token_salt TEXT NOT NULL,
        token_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_used_at INTEGER,
        last_error TEXT,
        revoked_at INTEGER,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_extension_tokens_member
        ON extension_tokens(member_id);

      ALTER TABLE member_calendar_feeds ADD COLUMN last_error TEXT;
      ALTER TABLE member_calendar_feeds ADD COLUMN last_fetched_at INTEGER;
      ALTER TABLE orders ADD COLUMN source TEXT NOT NULL DEFAULT 'email';
    `,
  },
  {
    version: 13,
    name: 'household_tenancy',
    up: `-- applied in applyTenancyV13 (ADD COLUMN + UNIQUE rebuilds)`,
  },
  {
    version: 14,
    name: 'auth_sessions_invites',
    up: `
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL COLLATE NOCASE,
        name TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE(email)
      );

      CREATE TABLE IF NOT EXISTS oauth_accounts (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        provider_subject TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE(provider, provider_subject),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        household_id TEXT,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
      CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

      CREATE TABLE IF NOT EXISTS magic_link_tokens (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL COLLATE NOCASE,
        token_hash TEXT NOT NULL UNIQUE,
        expires_at INTEGER NOT NULL,
        consumed_at INTEGER,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_magic_email ON magic_link_tokens(email, created_at);

      CREATE TABLE IF NOT EXISTS household_invites (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        email TEXT COLLATE NOCASE,
        token_hash TEXT NOT NULL UNIQUE,
        invited_by_member_id TEXT,
        expires_at INTEGER NOT NULL,
        accepted_at INTEGER,
        declined_at INTEGER,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_invites_household ON household_invites(household_id);

      ALTER TABLE household_members ADD COLUMN user_id TEXT;
      ALTER TABLE household_members ADD COLUMN role TEXT NOT NULL DEFAULT 'partner';
    `,
  },
  {
    version: 15,
    name: 'payee_notes',
    up: `
      CREATE TABLE IF NOT EXISTS payee_notes (
        household_id TEXT NOT NULL,
        merchant_key TEXT NOT NULL,
        payee_label TEXT NOT NULL,
        project TEXT,
        category_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (household_id, merchant_key),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_payee_notes_household ON payee_notes(household_id);
    `,
  },
  {
    version: 16,
    name: 'ingest_hooks',
    up: `
      CREATE TABLE IF NOT EXISTS ingest_hooks (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        name TEXT NOT NULL,
        secret_enc TEXT NOT NULL,
        mapping TEXT,
        created_at INTEGER NOT NULL,
        last_received_at INTEGER,
        last_error TEXT,
        received_count INTEGER NOT NULL DEFAULT 0,
        error_count INTEGER NOT NULL DEFAULT 0,
        last_sample TEXT,
        FOREIGN KEY (member_id) REFERENCES household_members(id),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_ingest_hooks_member
        ON ingest_hooks(household_id, member_id);

      CREATE TABLE IF NOT EXISTS ingest_hook_events (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        hook_id TEXT NOT NULL,
        event_key TEXT NOT NULL,
        status TEXT NOT NULL,
        raw_json TEXT NOT NULL,
        mapped_json TEXT,
        error TEXT,
        received_at INTEGER NOT NULL,
        UNIQUE(hook_id, event_key),
        FOREIGN KEY (hook_id) REFERENCES ingest_hooks(id),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_ingest_hook_events_received
        ON ingest_hook_events(received_at);
      CREATE INDEX IF NOT EXISTS idx_ingest_hook_events_hook
        ON ingest_hook_events(hook_id, received_at);
    `,
  },
  {
    version: 17,
    name: 'merchant_enrichment_entity',
    up: `
      ALTER TABLE merchant_enrichments ADD COLUMN registered_address TEXT;
      ALTER TABLE merchant_enrichments ADD COLUMN incorporation_date TEXT;
    `,
  },
  {
    version: 18,
    name: 'alert_parse_confidence',
    up: `
      ALTER TABLE observations ADD COLUMN parse_confidence REAL;
      ALTER TABLE observations ADD COLUMN parse_method TEXT;
      ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_at INTEGER;
      ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_method TEXT;
      ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_confidence REAL;
      ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_status TEXT;
    `,
  },
  {
    version: 19,
    name: 'mail_poll_state',
    up: `
      CREATE TABLE IF NOT EXISTS mail_poll_state (
        source_key TEXT PRIMARY KEY,
        uid_validity TEXT,
        last_poll_at INTEGER,
        last_success_at INTEGER,
        last_error TEXT,
        last_ingested_at INTEGER,
        ingested_total INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS mail_poll_seen (
        source_key TEXT NOT NULL,
        uid INTEGER NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_key, uid)
      );
    `,
  },
  {
    // Merchant order enrichment: extends the existing orders/order_items tables (additive only)
    // so marketplace orders can be linked deterministically to the card/bank charge that paid them.
    version: 20,
    name: 'merchant_order_enrichment',
    up: `
      ALTER TABLE orders ADD COLUMN status TEXT;
      ALTER TABLE orders ADD COLUMN buyer_account TEXT;
      ALTER TABLE orders ADD COLUMN matched_transaction_id TEXT;
      ALTER TABLE orders ADD COLUMN match_method TEXT;
      ALTER TABLE orders ADD COLUMN matched_at INTEGER;
      ALTER TABLE orders ADD COLUMN raw_json TEXT;
      ALTER TABLE orders ADD COLUMN updated_at INTEGER;
      ALTER TABLE order_items ADD COLUMN sku TEXT;
      ALTER TABLE order_items ADD COLUMN url TEXT;
      ALTER TABLE order_items ADD COLUMN suggested_category TEXT;
      CREATE INDEX IF NOT EXISTS idx_orders_matched_tx
        ON orders(household_id, matched_transaction_id);
      CREATE INDEX IF NOT EXISTS idx_orders_merchant_placed
        ON orders(household_id, merchant, ordered_at);
      CREATE INDEX IF NOT EXISTS idx_order_items_order
        ON order_items(order_id);
      -- Health of an always-on order sync per shop (e.g. a headless sidecar), so an expired
      -- session shows up in the app as "re-auth needed" instead of silently stopping.
      CREATE TABLE IF NOT EXISTS order_sync_state (
        household_id TEXT NOT NULL,
        shop TEXT NOT NULL,
        state TEXT NOT NULL,
        detail TEXT,
        last_attempt_at INTEGER,
        last_success_at INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (household_id, shop)
      );
    `,
  },
  {
    // SMS ingest: a phone forwards matching texts (bank alerts) to POST /api/ingest/sms.
    // One-time codes are never stored; only a per-feed counter moves.
    version: 21,
    name: 'sms_ingest',
    up: `
      CREATE TABLE IF NOT EXISTS sms_feeds (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        secret_salt TEXT NOT NULL,
        secret_hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_received_at INTEGER,
        received_count INTEGER NOT NULL DEFAULT 0,
        duplicate_count INTEGER NOT NULL DEFAULT 0,
        otp_dropped_count INTEGER NOT NULL DEFAULT 0,
        last_otp_dropped_at INTEGER,
        FOREIGN KEY (member_id) REFERENCES household_members(id),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_sms_feeds_member
        ON sms_feeds(household_id, member_id);

      CREATE TABLE IF NOT EXISTS sms_messages (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        feed_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        body TEXT NOT NULL,
        received_at INTEGER NOT NULL,
        ingested_at INTEGER NOT NULL,
        dedupe_key TEXT NOT NULL,
        status TEXT NOT NULL,
        parse_method TEXT,
        parse_confidence REAL,
        document_hash TEXT,
        observation_id TEXT,
        FOREIGN KEY (feed_id) REFERENCES sms_feeds(id),
        FOREIGN KEY (household_id) REFERENCES households(id)
      );
      CREATE INDEX IF NOT EXISTS idx_sms_messages_dedupe
        ON sms_messages(feed_id, dedupe_key, received_at);
      CREATE INDEX IF NOT EXISTS idx_sms_messages_received
        ON sms_messages(received_at);
      CREATE INDEX IF NOT EXISTS idx_sms_messages_household
        ON sms_messages(household_id, received_at);
    `,
  },
  {
    // Phone app: push registration for a location device, questions the assistants ask
    // on the phone ("confirm, don't assume"), and places where they must not ask.
    // No foreign key to location_devices, so removing a device stays a plain delete.
    version: 22,
    name: 'phone_prompts',
    up: `
      CREATE TABLE IF NOT EXISTS phone_devices (
        device_id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        apns_token TEXT,
        apns_env TEXT,
        bundle_id TEXT,
        push_public_key TEXT,
        app_version TEXT,
        registered_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_phone_devices_member
        ON phone_devices(household_id, member_id, last_seen_at);

      CREATE TABLE IF NOT EXISTS phone_prompts (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        agent TEXT NOT NULL,
        title TEXT,
        body TEXT NOT NULL,
        options_json TEXT NOT NULL,
        allow_text INTEGER NOT NULL DEFAULT 0,
        require_unlock INTEGER NOT NULL DEFAULT 0,
        priority TEXT NOT NULL DEFAULT 'normal',
        place_lat REAL,
        place_lng REAL,
        place_label TEXT,
        dedupe_key TEXT,
        status TEXT NOT NULL,
        delivery TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        answered_at INTEGER,
        answer_kind TEXT,
        answer_option TEXT,
        answer_text TEXT,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_phone_prompts_member
        ON phone_prompts(member_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_phone_prompts_agent
        ON phone_prompts(agent, updated_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_phone_prompts_dedupe
        ON phone_prompts(agent, dedupe_key) WHERE dedupe_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS phone_quiet_places (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        radius_m REAL NOT NULL,
        label TEXT,
        prompt_id TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_phone_quiet_places_member
        ON phone_quiet_places(member_id);
    `,
  },  {
    // Training and body data that used to live in the Kratos engine's events.jsonl: sets, workouts
    // (the phone's Health workouts too), body metrics, the athlete profile, gym calibrations and the
    // planned session dates. Assistants read and write it through /api/agent/fitness (scopes fitness,
    // fitness-write). source + source_ref make every write idempotent.
    version: 23,
    name: 'fitness',
    up: `
      CREATE TABLE IF NOT EXISTS fitness_sets (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        performed_on TEXT NOT NULL,
        performed_at INTEGER,
        exercise TEXT NOT NULL,
        gym TEXT,
        weight_kg REAL NOT NULL,
        reps INTEGER NOT NULL,
        rir REAL,
        workout_id TEXT,
        notes TEXT,
        source TEXT NOT NULL,
        source_ref TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_fitness_sets_member ON fitness_sets(member_id, performed_on);
      CREATE INDEX IF NOT EXISTS idx_fitness_sets_exercise ON fitness_sets(member_id, exercise, performed_on);
      CREATE INDEX IF NOT EXISTS idx_fitness_sets_created ON fitness_sets(member_id, created_at, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fitness_sets_ref ON fitness_sets(member_id, source, source_ref)
        WHERE source_ref IS NOT NULL;

      CREATE TABLE IF NOT EXISTS fitness_workouts (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        activity TEXT NOT NULL,
        gym TEXT,
        energy_kcal REAL,
        distance_m REAL,
        avg_hr REAL,
        notes TEXT,
        source TEXT NOT NULL,
        source_ref TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_fitness_workouts_member ON fitness_workouts(member_id, started_at);
      CREATE INDEX IF NOT EXISTS idx_fitness_workouts_created ON fitness_workouts(member_id, created_at, id);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fitness_workouts_ref ON fitness_workouts(member_id, source, source_ref)
        WHERE source_ref IS NOT NULL;

      CREATE TABLE IF NOT EXISTS fitness_body_metrics (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        metric TEXT NOT NULL,
        value REAL NOT NULL,
        unit TEXT NOT NULL,
        measured_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
      CREATE INDEX IF NOT EXISTS idx_fitness_body_member ON fitness_body_metrics(member_id, metric, measured_at);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fitness_body_ref ON fitness_body_metrics(member_id, source, source_ref)
        WHERE source_ref IS NOT NULL;

      CREATE TABLE IF NOT EXISTS fitness_profile (
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (member_id, key),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );

      CREATE TABLE IF NOT EXISTS fitness_gym_calibrations (
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        gym TEXT NOT NULL,
        exercise TEXT NOT NULL,
        factor REAL NOT NULL,
        increment_kg REAL NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (member_id, gym, exercise),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );

      CREATE TABLE IF NOT EXISTS fitness_plan_sessions (
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        planned_on TEXT NOT NULL,
        label TEXT,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        PRIMARY KEY (member_id, planned_on),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
    `,
  },  {
    // Parsers for senders OE has no adapter for (receipts, wallets, remittance). An LLM drafts the spec
    // (regexes per mail template); it goes active only after reproducing every queued sample of that
    // sender. sender_parser_samples keeps the independent read each sample was checked against.
    version: 24,
    name: 'sender_parsers',
    up: `
      CREATE TABLE IF NOT EXISTS sender_parsers (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        sender TEXT NOT NULL,
        spec TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('draft', 'active', 'rejected', 'retired')),
        drafted_by TEXT,
        samples_total INTEGER NOT NULL DEFAULT 0,
        samples_passed INTEGER NOT NULL DEFAULT 0,
        failures TEXT,
        created_at INTEGER NOT NULL,
        activated_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_sender_parsers_sender ON sender_parsers(household_id, sender, status);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sender_parsers_active
        ON sender_parsers(household_id, sender) WHERE status = 'active';
      CREATE TABLE IF NOT EXISTS sender_parser_samples (
        parser_id TEXT NOT NULL,
        document_hash TEXT NOT NULL,
        expectation TEXT NOT NULL,
        passed INTEGER NOT NULL,
        mismatches TEXT,
        PRIMARY KEY (parser_id, document_hash),
        FOREIGN KEY (parser_id) REFERENCES sender_parsers(id)
      );
    `,
  },
  {
    // Personal data boundary: observations from any source, and who may read a person's data.
    version: 25,
    name: 'personal_sharing_and_observations',
    up: `
      CREATE TABLE IF NOT EXISTS personal_observations (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        value REAL,
        unit TEXT,
        observed_at INTEGER NOT NULL,
        ended_at INTEGER,
        received_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        device TEXT,
        accuracy REAL,
        original TEXT NOT NULL,
        key TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id),
        UNIQUE (member_id, source, key)
      );
      CREATE INDEX IF NOT EXISTS idx_personal_observations_time ON personal_observations(member_id, kind, observed_at);
      CREATE TABLE IF NOT EXISTS sharing_grants (
        member_id TEXT NOT NULL,
        consumer TEXT NOT NULL,
        kind TEXT NOT NULL,
        level TEXT NOT NULL,
        since INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (member_id, consumer, kind)
      );
      CREATE TABLE IF NOT EXISTS sharing_pauses (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        member_id TEXT NOT NULL,
        from_at INTEGER NOT NULL,
        to_at INTEGER
      );
    `,
  },
  {
    // Every place money sits, including those with no statements here (an insurer, a broker, CPF, a
    // loan), and the dated balances the owner enters for them. last_notice_at is when that place last
    // said a statement was ready, which is the evidence that the account exists and is behind.
    version: 26,
    name: 'wealth_places',
    up: `
      CREATE TABLE IF NOT EXISTS wealth_places (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('cash', 'invested', 'retirement', 'property', 'debt')),
        annual_rate_bps INTEGER,
        last_notice_at INTEGER,
        closed_at INTEGER,
        created_at INTEGER NOT NULL,
        UNIQUE (household_id, name)
      );
      CREATE TABLE IF NOT EXISTS wealth_balances (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        place_id TEXT NOT NULL,
        as_of INTEGER NOT NULL,
        balance_cents INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (place_id) REFERENCES wealth_places(id)
      );
      CREATE INDEX IF NOT EXISTS idx_wealth_balances_place ON wealth_balances(place_id, as_of);
    `,
  },
  {
    // Every automatic correction to derived rows, with the row before and after, so a run can be undone.
    version: 27,
    name: 'ledger_repairs',
    up: `
      CREATE TABLE IF NOT EXISTS ledger_repairs (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        tbl TEXT NOT NULL,
        row_key TEXT NOT NULL,
        before_json TEXT,
        after_json TEXT,
        cause TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        undone_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_repairs_run ON ledger_repairs(run_id, seq);
    `,
  },
  {
    // One person can hold several phone credentials, each revoked on its own. The row stays,
    // because stored points refer to the device that sent them.
    version: 28,
    name: 'device_revocation',
    up: `
      ALTER TABLE location_devices ADD COLUMN label TEXT;
      ALTER TABLE location_devices ADD COLUMN revoked_at INTEGER;
    `,
  },
  {
    // The owner's choices for the five levels: what each category counts as, the withdrawal rate, and the luxuries they name.
    // sort_later holds payees the owner is not sure about, so they are not asked again every visit.
    version: 29,
    name: 'plan_settings',
    up: `
      CREATE TABLE IF NOT EXISTS plan_settings (
        household_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sort_later (
        household_id TEXT NOT NULL,
        payee_key TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (household_id, payee_key)
      );
    `,
  },
  {
    // payslips: what a salary deposit was, and how much of it was the employer paying back costs. account_balances: a balance seen after the newest statement.
    // folder_checks: when the statement folder was last read, and which files were held back.
    version: 30,
    name: 'statement_folder',
    up: `
      CREATE TABLE IF NOT EXISTS payslips (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        month TEXT NOT NULL,
        paid_on INTEGER NOT NULL,
        net_cents INTEGER NOT NULL,
        reimbursed_cents INTEGER NOT NULL DEFAULT 0,
        transaction_id TEXT,
        created_at INTEGER NOT NULL,
        UNIQUE (household_id, paid_on, net_cents)
      );
      CREATE TABLE IF NOT EXISTS account_balances (
        account_id TEXT NOT NULL,
        household_id TEXT NOT NULL,
        as_of INTEGER NOT NULL,
        balance_cents INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, as_of),
        FOREIGN KEY (account_id) REFERENCES accounts(id)
      );
      CREATE TABLE IF NOT EXISTS folder_checks (
        household_id TEXT PRIMARY KEY,
        checked_at INTEGER NOT NULL,
        held TEXT NOT NULL DEFAULT '[]'
      );
    `,
  },
  {
    // A training program (what the person trains, as they wrote it) and the exercises it uses. A program
    // is one document per row: days, slots, alternatives and set targets are read and changed together.
    // On sets: warm-ups, timed holds, the session a set belonged to, and rows imported as history,
    // which are not news to anyone reading the event feed.
    version: 31,
    name: 'fitness_programs',
    up: `
      ALTER TABLE fitness_sets ADD COLUMN kind TEXT NOT NULL DEFAULT 'working';
      ALTER TABLE fitness_sets ADD COLUMN duration_s REAL;
      ALTER TABLE fitness_sets ADD COLUMN session TEXT;
      ALTER TABLE fitness_sets ADD COLUMN history INTEGER NOT NULL DEFAULT 0;
      CREATE TABLE IF NOT EXISTS fitness_programs (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        name TEXT NOT NULL,
        position INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('live', 'saved', 'archived')),
        days_json TEXT NOT NULL,
        source TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        updated_by TEXT NOT NULL,
        FOREIGN KEY (member_id) REFERENCES household_members(id),
        UNIQUE (member_id, source, source_ref)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_fitness_programs_live ON fitness_programs(member_id) WHERE status = 'live';
      CREATE TABLE IF NOT EXISTS fitness_exercises (
        household_id TEXT NOT NULL,
        member_id TEXT NOT NULL,
        exercise TEXT NOT NULL,
        name TEXT NOT NULL,
        equipment_json TEXT NOT NULL,
        primary_json TEXT NOT NULL,
        secondary_json TEXT NOT NULL,
        notes TEXT,
        source TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (member_id, exercise),
        FOREIGN KEY (member_id) REFERENCES household_members(id)
      );
    `,
  },
  {
    // A budget line is an envelope that says which categories it covers. Null: an envelope with no plan.
    version: 32,
    name: 'budget_lines',
    up: `
      CREATE TABLE IF NOT EXISTS budget_proposals (
        id TEXT PRIMARY KEY,
        household_id TEXT NOT NULL,
        proposed_by TEXT NOT NULL,
        reason TEXT NOT NULL,
        changes TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('open', 'accepted', 'dismissed', 'replaced')),
        created_at INTEGER NOT NULL,
        decided_at INTEGER
      );
    `,
  },
  {
    version: 33,
    name: 'exercise_load',
    // 'added' weight to lift, or 'assistance' from a machine, where less is harder.
    up: "ALTER TABLE fitness_exercises ADD COLUMN load TEXT NOT NULL DEFAULT 'added' CHECK (load IN ('added', 'assistance'));",
  },
  {
    version: 34,
    name: 'exercise_muscles',
    // {"primary": [], "secondary": []}: our own answer, which an import never writes. Null uses the import's.
    up: 'ALTER TABLE fitness_exercises ADD COLUMN muscles_json TEXT;',
  },
];

export function runMigrations(
  db: Database.Database,
  options: { quiet?: boolean; throughVersion?: number } = {}
): void {
  const log = options.quiet ? () => {} : console.log;
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )
  `);

  const currentVersion = (db.prepare('SELECT MAX(version) as version FROM schema_migrations').get() as { version: number | null })?.version || 0;
  const cap = options.throughVersion ?? Number.POSITIVE_INFINITY;

  for (const migration of migrations) {
    if (migration.version > currentVersion && migration.version <= cap) {
      log(`[migrations] Applying migration ${migration.version}: ${migration.name}`);

      if (migration.version === 13) {
        // PRAGMA foreign_keys is a no-op inside a SQLite transaction; rebuilds need it off.
        db.pragma('foreign_keys = OFF');
        applyTenancyV13(db);
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          Date.now()
        );
        db.pragma('foreign_keys = ON');
        log(`[migrations] Migration ${migration.version} applied successfully`);
        continue;
      }
      
      const applyMigration = db.transaction(() => {
        if (migration.version === 14) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS users (
              id TEXT PRIMARY KEY,
              email TEXT NOT NULL COLLATE NOCASE,
              name TEXT,
              created_at INTEGER NOT NULL,
              UNIQUE(email)
            );
            CREATE TABLE IF NOT EXISTS oauth_accounts (
              id TEXT PRIMARY KEY,
              user_id TEXT NOT NULL,
              provider TEXT NOT NULL,
              provider_subject TEXT NOT NULL,
              created_at INTEGER NOT NULL,
              UNIQUE(provider, provider_subject),
              FOREIGN KEY (user_id) REFERENCES users(id)
            );
            CREATE TABLE IF NOT EXISTS sessions (
              id TEXT PRIMARY KEY,
              user_id TEXT NOT NULL,
              household_id TEXT,
              token_hash TEXT NOT NULL UNIQUE,
              expires_at INTEGER NOT NULL,
              created_at INTEGER NOT NULL,
              last_seen_at INTEGER NOT NULL,
              FOREIGN KEY (user_id) REFERENCES users(id)
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_token ON sessions(token_hash);
            CREATE TABLE IF NOT EXISTS magic_link_tokens (
              id TEXT PRIMARY KEY,
              email TEXT NOT NULL COLLATE NOCASE,
              token_hash TEXT NOT NULL UNIQUE,
              expires_at INTEGER NOT NULL,
              consumed_at INTEGER,
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS household_invites (
              id TEXT PRIMARY KEY,
              household_id TEXT NOT NULL,
              email TEXT COLLATE NOCASE,
              token_hash TEXT NOT NULL UNIQUE,
              invited_by_member_id TEXT,
              expires_at INTEGER NOT NULL,
              accepted_at INTEGER,
              declined_at INTEGER,
              created_at INTEGER NOT NULL
            );
          `);
          const memberCols = db.prepare('PRAGMA table_info(household_members)').all() as Array<{ name: string }>;
          if (memberCols.length > 0 && !memberCols.some((c) => c.name === 'user_id')) {
            db.exec('ALTER TABLE household_members ADD COLUMN user_id TEXT');
          }
          if (memberCols.length > 0 && !memberCols.some((c) => c.name === 'role')) {
            db.exec("ALTER TABLE household_members ADD COLUMN role TEXT NOT NULL DEFAULT 'partner'");
          }
        } else if (migration.version === 3) {
          db.exec('DROP TABLE IF EXISTS transactions_new');
          
          const columns = db.prepare('PRAGMA table_info(transactions)').all() as Array<{ name: string }>;
          const hasColumn = columns.some(col => col.name === 'normalized_merchant');
          
          if (!hasColumn) {
            db.exec('ALTER TABLE transactions ADD COLUMN normalized_merchant TEXT');
          }
        } else if (migration.version === 18) {
          const tables = db.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('observations', 'ingest_mailboxes')"
          ).all() as Array<{ name: string }>;
          const tableNames = new Set(tables.map((row) => row.name));
          if (tableNames.has('observations')) {
            const columns = db.prepare('PRAGMA table_info(observations)').all() as Array<{ name: string }>;
            if (!columns.some((col) => col.name === 'parse_confidence')) {
              db.exec('ALTER TABLE observations ADD COLUMN parse_confidence REAL');
            }
            if (!columns.some((col) => col.name === 'parse_method')) {
              db.exec('ALTER TABLE observations ADD COLUMN parse_method TEXT');
            }
          }
          if (tableNames.has('ingest_mailboxes')) {
            const columns = db.prepare('PRAGMA table_info(ingest_mailboxes)').all() as Array<{ name: string }>;
            if (!columns.some((col) => col.name === 'last_parse_at')) {
              db.exec('ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_at INTEGER');
            }
            if (!columns.some((col) => col.name === 'last_parse_method')) {
              db.exec('ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_method TEXT');
            }
            if (!columns.some((col) => col.name === 'last_parse_confidence')) {
              db.exec('ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_confidence REAL');
            }
            if (!columns.some((col) => col.name === 'last_parse_status')) {
              db.exec('ALTER TABLE ingest_mailboxes ADD COLUMN last_parse_status TEXT');
            }
          }
        } else if (migration.version === 4) {
          const tables = db.prepare(
            "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('observations', 'statement_periods')"
          ).all() as Array<{ name: string }>;
          const tableNames = new Set(tables.map((row) => row.name));

          if (tableNames.has('observations')) {
            const columns = db.prepare('PRAGMA table_info(observations)').all() as Array<{ name: string }>;
            if (!columns.some((col) => col.name === 'is_statement')) {
              db.exec('ALTER TABLE observations ADD COLUMN is_statement INTEGER NOT NULL DEFAULT 0');
            }
          }

          if (tableNames.has('statement_periods')) {
            const columns = db.prepare('PRAGMA table_info(statement_periods)').all() as Array<{ name: string }>;
            if (!columns.some((col) => col.name === 'status')) {
              db.exec("ALTER TABLE statement_periods ADD COLUMN status TEXT NOT NULL DEFAULT 'balanced'");
            }
          }
        } else if (migration.version === 32) {
          if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'envelopes'").get()) {
            db.exec('ALTER TABLE envelopes ADD COLUMN budget TEXT');
          }
          db.exec(migration.up);
        } else {
          db.exec(migration.up);
        }
        
        db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
          migration.version,
          migration.name,
          Date.now()
        );
      });
      
      applyMigration();
      log(`[migrations] Migration ${migration.version} applied successfully`);
    }
  }
}
