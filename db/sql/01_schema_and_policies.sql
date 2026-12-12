-- Mirqah (مِرقاة) Phase 1 — Complete PostgreSQL 16 + pgvector (>= 0.8.0) Schema, Functions, Triggers & FORCE RLS Policies
-- Execute as mirqah_migrator AFTER 00_bootstrap_admin.sql

-- Session identity helper
CREATE OR REPLACE FUNCTION app_current_user_id() RETURNS UUID
LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.current_user_id', true), '')::uuid;
$$;

-- System configuration
CREATE TABLE IF NOT EXISTS system_config (
  key        TEXT PRIMARY KEY,
  value_int  INTEGER NULL,
  value_text TEXT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO system_config (key, value_int)
VALUES ('max_tree_depth', 32)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION get_max_tree_depth() RETURNS INTEGER
LANGUAGE sql STABLE AS $$
  SELECT COALESCE(
    (SELECT value_int FROM system_config WHERE key = 'max_tree_depth' AND value_int BETWEEN 2 AND 128),
    32
  );
$$;

-- 1) users
CREATE TABLE users (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  auth_provider    TEXT NOT NULL CHECK (auth_provider IN ('firebase','oidc','local')),
  auth_subject     TEXT NOT NULL,
  email            TEXT NOT NULL,
  password_hash    TEXT NULL,
  display_name     TEXT NULL,
  preferred_locale TEXT NOT NULL DEFAULT 'ar' CHECK (preferred_locale IN ('ar','en')),
  preferred_theme  TEXT NOT NULL DEFAULT 'light' CHECK (preferred_theme IN ('light','dark')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (auth_provider, auth_subject)
);

CREATE INDEX idx_users_email ON users (lower(email));

-- 2) audit_logs
CREATE TABLE audit_logs (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_type  TEXT NOT NULL DEFAULT 'user_session'
    CHECK (actor_type IN ('user_session','system_worker','admin_reconciliation')),
  entity_type TEXT NOT NULL,
  entity_id   UUID NOT NULL,
  action      TEXT NOT NULL
    CHECK (action IN ('create','update','delete','approve_ai','reject_ai','reconcile_timeout','privacy_block','export','import')),
  diff_json   JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_audit_owner_time ON audit_logs (owner_id, created_at DESC);
CREATE INDEX idx_audit_entity     ON audit_logs (owner_id, entity_type, entity_id);

-- 3) academic_nodes
CREATE TABLE academic_nodes (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_id          UUID NULL,
  program_root_id    UUID NOT NULL,
  level_type         TEXT NOT NULL
    CHECK (level_type IN ('institution','discipline','branch','year','stage','course','unit','topic')),
  title              TEXT NOT NULL CHECK (length(trim(title)) > 0),
  title_en           TEXT NULL,
  description        TEXT NULL,
  sort_order         INTEGER NOT NULL DEFAULT 0,
  is_template_origin BOOLEAN NOT NULL DEFAULT false,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  FOREIGN KEY (owner_id, parent_id)
    REFERENCES academic_nodes (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, program_root_id)
    REFERENCES academic_nodes (owner_id, id) ON DELETE CASCADE,
  CHECK (parent_id IS DISTINCT FROM id),
  CHECK (
    (parent_id IS NULL AND program_root_id = id)
    OR (parent_id IS NOT NULL AND program_root_id <> id)
  )
);

CREATE INDEX idx_acad_parent  ON academic_nodes (owner_id, parent_id, sort_order);
CREATE INDEX idx_acad_program ON academic_nodes (owner_id, program_root_id);

-- 4) series
CREATE TABLE series (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         TEXT NOT NULL CHECK (length(trim(title)) > 0),
  author        TEXT NULL,
  publisher     TEXT NULL,
  total_volumes INTEGER NULL CHECK (total_volumes > 0),
  notes         TEXT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id)
);

CREATE INDEX idx_series_owner_title ON series (owner_id, title);

-- 5) sources
CREATE TABLE sources (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  series_id         UUID NULL,
  title             TEXT NOT NULL CHECK (length(trim(title)) > 0),
  subtitle          TEXT NULL,
  author            TEXT NULL,
  editor_verifier   TEXT NULL,
  publisher         TEXT NULL,
  edition           TEXT NULL,
  publication_year  TEXT NULL,
  language          TEXT NOT NULL DEFAULT 'ar',
  source_type       TEXT NOT NULL
    CHECK (source_type IN ('book','volume','article','slides','document','image_scan','audio_lecture','video_link','manual_entry')),
  volume_number     INTEGER NULL CHECK (volume_number > 0),
  volume_label      TEXT NULL,
  total_pages       INTEGER NULL CHECK (total_pages >= 0),
  duration_ms       BIGINT NULL CHECK (duration_ms >= 0),
  original_filename TEXT NULL,
  mime_type         TEXT NULL,
  file_size_bytes   BIGINT NULL CHECK (file_size_bytes >= 0),
  sha256_hash       TEXT NULL,
  storage_provider  TEXT NOT NULL DEFAULT 'none' CHECK (storage_provider IN ('none','r2','s3','b2','gcs')),
  storage_key       TEXT NULL,
  external_url      TEXT NULL,
  privacy_mode      TEXT NOT NULL DEFAULT 'standard' CHECK (privacy_mode IN ('standard','local_only_no_ai')),
  processing_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (processing_status IN ('pending','queued','extracting','chunking','embedding','analyzing','needs_review','completed','failed')),
  review_status     TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN ('pending','approved','edited')),
  ai_report_json    JSONB NULL,
  summary           TEXT NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  FOREIGN KEY (owner_id, series_id)
    REFERENCES series (owner_id, id) ON DELETE SET NULL (series_id)
);

CREATE UNIQUE INDEX uq_sources_owner_sha256 ON sources (owner_id, sha256_hash) WHERE sha256_hash IS NOT NULL;
CREATE INDEX idx_sources_owner_status ON sources (owner_id, processing_status, review_status);
CREATE INDEX idx_sources_owner_type   ON sources (owner_id, source_type, created_at DESC);

-- 6) source_academic_links
CREATE TABLE source_academic_links (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id        UUID NOT NULL,
  academic_node_id UUID NOT NULL,
  link_origin      TEXT NOT NULL CHECK (link_origin IN ('ai_suggested','user_confirmed')),
  confidence_score REAL NULL CHECK (confidence_score BETWEEN 0 AND 1),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, source_id, academic_node_id),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, academic_node_id)
    REFERENCES academic_nodes (owner_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_sal_node ON source_academic_links (owner_id, academic_node_id);

-- 7) collections
CREATE TABLE collections (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_collection_id UUID NULL,
  name                 TEXT NOT NULL CHECK (length(trim(name)) > 0),
  description          TEXT NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  FOREIGN KEY (owner_id, parent_collection_id)
    REFERENCES collections (owner_id, id) ON DELETE CASCADE,
  CHECK (parent_collection_id IS DISTINCT FROM id)
);

-- 8) collection_sources
CREATE TABLE collection_sources (
  owner_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  collection_id UUID NOT NULL,
  source_id     UUID NOT NULL,
  added_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, collection_id, source_id),
  FOREIGN KEY (owner_id, collection_id)
    REFERENCES collections (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_col_sources_owner_source ON collection_sources (owner_id, source_id);

-- 9) tags
CREATE TABLE tags (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL CHECK (length(trim(name)) > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id)
);

CREATE UNIQUE INDEX uq_tags_owner_lower_name ON tags (owner_id, lower(name));

-- 10) source_tags
CREATE TABLE source_tags (
  owner_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id UUID NOT NULL,
  tag_id    UUID NOT NULL,
  PRIMARY KEY (owner_id, source_id, tag_id),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, tag_id)
    REFERENCES tags (owner_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_source_tags_owner_tag ON source_tags (owner_id, tag_id);

-- 11) source_toc_entries
CREATE TABLE source_toc_entries (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id         UUID NOT NULL,
  parent_toc_id     UUID NULL,
  heading_level     SMALLINT NOT NULL CHECK (heading_level BETWEEN 1 AND 6),
  title             TEXT NOT NULL CHECK (length(trim(title)) > 0),
  volume_number     INTEGER NULL CHECK (volume_number > 0),
  page_number_start INTEGER NULL CHECK (page_number_start >= 0),
  page_number_end   INTEGER NULL CHECK (page_number_end IS NULL OR page_number_start IS NULL OR page_number_end >= page_number_start),
  pdf_page_index    INTEGER NULL CHECK (pdf_page_index >= 1),
  start_time_ms     BIGINT NULL CHECK (start_time_ms >= 0),
  end_time_ms       BIGINT NULL CHECK (end_time_ms IS NULL OR start_time_ms IS NULL OR end_time_ms >= start_time_ms),
  sort_order        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (owner_id, source_id, id),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id, parent_toc_id)
    REFERENCES source_toc_entries (owner_id, source_id, id) ON DELETE CASCADE,
  CHECK (parent_toc_id IS DISTINCT FROM id)
);

CREATE INDEX idx_toc_source ON source_toc_entries (owner_id, source_id, sort_order);

-- 12) source_chunks
CREATE TABLE source_chunks (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id         UUID NOT NULL,
  toc_entry_id      UUID NULL,
  chunk_index       INTEGER NOT NULL CHECK (chunk_index >= 0),
  volume_number     INTEGER NULL CHECK (volume_number > 0),
  volume_label      TEXT NULL,
  part_title        TEXT NULL,
  chapter_title     TEXT NULL,
  section_title     TEXT NULL,
  page_number_start INTEGER NULL CHECK (page_number_start >= 0),
  page_number_end   INTEGER NULL CHECK (page_number_end IS NULL OR page_number_start IS NULL OR page_number_end >= page_number_start),
  pdf_page_index    INTEGER NULL CHECK (pdf_page_index >= 1),
  paragraph_index   INTEGER NULL CHECK (paragraph_index >= 0),
  char_offset_start INTEGER NULL CHECK (char_offset_start >= 0),
  char_offset_end   INTEGER NULL CHECK (char_offset_end IS NULL OR char_offset_start IS NULL OR char_offset_end >= char_offset_start),
  start_time_ms     BIGINT NULL CHECK (start_time_ms >= 0),
  end_time_ms       BIGINT NULL CHECK (end_time_ms IS NULL OR start_time_ms IS NULL OR end_time_ms >= start_time_ms),
  locator_display   TEXT NOT NULL,
  original_text     TEXT NOT NULL,
  normalized_text   TEXT NOT NULL,
  token_count       INTEGER NULL CHECK (token_count >= 0),
  quality_score     SMALLINT NULL CHECK (quality_score BETWEEN 0 AND 100),
  quality_flags     JSONB NOT NULL DEFAULT '[]'::jsonb,
  extraction_method TEXT NOT NULL DEFAULT 'text_layer' CHECK (extraction_method IN ('text_layer','page_image_ocr','manual')),
  content_tsv       TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', normalized_text)) STORED,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, source_id, id),
  UNIQUE (owner_id, source_id, chunk_index),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id, toc_entry_id)
    REFERENCES source_toc_entries (owner_id, source_id, id) ON DELETE SET NULL (toc_entry_id)
);

CREATE INDEX idx_chunks_owner_tsv        ON source_chunks USING GIN (owner_id, content_tsv);
CREATE INDEX idx_chunks_owner_source_tsv ON source_chunks USING GIN (owner_id, source_id, content_tsv);
CREATE INDEX idx_chunks_source_page      ON source_chunks (owner_id, source_id, volume_number, page_number_start);

-- 13) embedding_profiles
CREATE TABLE embedding_profiles (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider          TEXT NOT NULL CHECK (provider IN ('gemini','openai','local')),
  model_id          TEXT NOT NULL,
  model_version     TEXT NOT NULL,
  dimensions        SMALLINT NOT NULL CHECK (dimensions IN (768, 1536, 3072)),
  status            TEXT NOT NULL CHECK (status IN ('active','backfilling','deprecated')),
  is_default_search BOOLEAN NOT NULL DEFAULT false,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  activated_at      TIMESTAMPTZ NULL,
  deprecated_at     TIMESTAMPTZ NULL,
  UNIQUE (provider, model_id, model_version, dimensions),
  UNIQUE (id, dimensions),
  CHECK (is_default_search = (status = 'active'))
);

CREATE UNIQUE INDEX uq_emb_profiles_one_active      ON embedding_profiles (status) WHERE status = 'active';
CREATE UNIQUE INDEX uq_emb_profiles_one_backfilling ON embedding_profiles (status) WHERE status = 'backfilling';

-- 14) chunk_embeddings
CREATE TABLE chunk_embeddings (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source_id  UUID NOT NULL,
  chunk_id   UUID NOT NULL,
  profile_id UUID NOT NULL,
  dimensions SMALLINT NOT NULL CHECK (dimensions IN (768, 1536, 3072)),
  is_indexed BOOLEAN NOT NULL DEFAULT true,
  embedding  VECTOR NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (vector_dims(embedding) = dimensions),
  UNIQUE (owner_id, chunk_id, profile_id),
  FOREIGN KEY (owner_id, source_id, chunk_id)
    REFERENCES source_chunks (owner_id, source_id, id) ON DELETE CASCADE,
  FOREIGN KEY (profile_id, dimensions)
    REFERENCES embedding_profiles (id, dimensions) ON DELETE RESTRICT
);

CREATE INDEX idx_chunk_emb_hnsw_768
  ON chunk_embeddings USING hnsw ((embedding::vector(768)) vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE (dimensions = 768 AND is_indexed = true);

CREATE INDEX idx_chunk_emb_hnsw_1536
  ON chunk_embeddings USING hnsw ((embedding::vector(1536)) vector_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE (dimensions = 1536 AND is_indexed = true);

CREATE INDEX idx_chunk_emb_hnsw_3072
  ON chunk_embeddings USING hnsw ((embedding::halfvec(3072)) halfvec_cosine_ops)
  WITH (m = 16, ef_construction = 64)
  WHERE (dimensions = 3072 AND is_indexed = true);

CREATE INDEX idx_chunk_emb_owner_profile
  ON chunk_embeddings (owner_id, profile_id, dimensions) WHERE is_indexed = true;

-- 15) topics
CREATE TABLE topics (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  parent_topic_id      UUID NULL,
  canonical_name       TEXT NOT NULL CHECK (length(trim(canonical_name)) > 0),
  slug                 TEXT NOT NULL CHECK (length(trim(slug)) > 0),
  definition           TEXT NULL,
  grounded_summary     TEXT NULL,
  agreements_summary   TEXT NULL,
  differences_summary  TEXT NULL,
  embedding_profile_id UUID NULL REFERENCES embedding_profiles(id) ON DELETE SET NULL,
  embedding_dims       SMALLINT NULL CHECK (embedding_dims IN (768, 1536, 3072)),
  embedding            VECTOR NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, slug),
  FOREIGN KEY (owner_id, parent_topic_id)
    REFERENCES topics (owner_id, id) ON DELETE SET NULL (parent_topic_id),
  CHECK (parent_topic_id IS DISTINCT FROM id),
  CHECK (
    (embedding IS NULL AND embedding_dims IS NULL AND embedding_profile_id IS NULL)
    OR (embedding IS NOT NULL AND embedding_dims IS NOT NULL AND embedding_profile_id IS NOT NULL AND vector_dims(embedding) = embedding_dims)
  )
);

CREATE INDEX idx_topics_hnsw_768
  ON topics USING hnsw ((embedding::vector(768)) vector_cosine_ops)
  WHERE (embedding IS NOT NULL AND embedding_dims = 768);

-- 16) topic_source_mentions
CREATE TABLE topic_source_mentions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  topic_id            UUID NOT NULL,
  source_id           UUID NOT NULL,
  chunk_id            UUID NOT NULL,
  sub_axis            TEXT NULL,
  verbatim_quote      TEXT NOT NULL CHECK (length(trim(verbatim_quote)) > 0),
  ai_explanation      TEXT NULL,
  stance_type         TEXT NOT NULL
    CHECK (stance_type IN ('definition','agreement','elaboration','divergence','evidence','neutral')),
  volume_number       INTEGER NULL,
  page_number_start   INTEGER NULL,
  page_number_end     INTEGER NULL,
  pdf_page_index      INTEGER NULL,
  start_time_ms       BIGINT NULL,
  end_time_ms         BIGINT NULL,
  locator_display     TEXT NOT NULL,
  verification_status TEXT NOT NULL DEFAULT 'ai_extracted'
    CHECK (verification_status IN ('ai_extracted','user_verified','rejected')),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, topic_id, chunk_id, stance_type),
  FOREIGN KEY (owner_id, topic_id)
    REFERENCES topics (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id, chunk_id)
    REFERENCES source_chunks (owner_id, source_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_tsm_topic  ON topic_source_mentions (owner_id, topic_id, stance_type);
CREATE INDEX idx_tsm_source ON topic_source_mentions (owner_id, source_id);

-- 17) topic_edges
CREATE TABLE topic_edges (
  id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_topic_id    UUID NOT NULL,
  to_topic_id      UUID NOT NULL,
  relation_type    TEXT NOT NULL
    CHECK (relation_type IN ('topic_match','concept_similarity','related_topic','apparent_divergence')),
  directionality   TEXT NOT NULL DEFAULT 'undirected'
    CHECK (directionality IN ('undirected','directed')),
  confidence_score REAL NULL CHECK (confidence_score BETWEEN 0 AND 1),
  rationale        TEXT NOT NULL CHECK (length(trim(rationale)) > 0),
  is_user_verified BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, from_topic_id, to_topic_id, relation_type),
  FOREIGN KEY (owner_id, from_topic_id)
    REFERENCES topics (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, to_topic_id)
    REFERENCES topics (owner_id, id) ON DELETE CASCADE,
  CHECK (
    (relation_type IN ('topic_match','concept_similarity','related_topic','apparent_divergence')
      AND directionality = 'undirected' AND from_topic_id < to_topic_id)
    OR (directionality = 'directed' AND from_topic_id <> to_topic_id)
  )
);

-- 18) topic_edge_evidence
CREATE TABLE topic_edge_evidence (
  owner_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  edge_id    UUID NOT NULL,
  source_id  UUID NOT NULL,
  chunk_id   UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (owner_id, edge_id, chunk_id),
  FOREIGN KEY (owner_id, edge_id)
    REFERENCES topic_edges (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id, chunk_id)
    REFERENCES source_chunks (owner_id, source_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_edge_ev_chunk ON topic_edge_evidence (owner_id, source_id, chunk_id);

-- 19) concepts_glossary
CREATE TABLE concepts_glossary (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id        UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  term            TEXT NOT NULL CHECK (length(trim(term)) > 0),
  definition_text TEXT NOT NULL CHECK (length(trim(definition_text)) > 0),
  source_id       UUID NOT NULL,
  chunk_id        UUID NULL,
  topic_id        UUID NULL,
  locator_display TEXT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  FOREIGN KEY (owner_id, source_id, chunk_id)
    REFERENCES source_chunks (owner_id, source_id, id) ON DELETE SET NULL (chunk_id),
  FOREIGN KEY (owner_id, topic_id)
    REFERENCES topics (owner_id, id) ON DELETE SET NULL (topic_id)
);

CREATE INDEX idx_glossary_owner_term ON concepts_glossary (owner_id, lower(term));

-- 20) ingestion_batches
CREATE TABLE ingestion_batches (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  label       TEXT NULL,
  total_files INTEGER NOT NULL DEFAULT 0 CHECK (total_files >= 0),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id)
);

-- 21) ingestion_jobs
CREATE TABLE ingestion_jobs (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  batch_id             UUID NULL,
  source_id            UUID NOT NULL,
  status               TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued','running','paused_quota','paused_user','paused_privacy','needs_reconciliation','completed','failed')),
  current_stage        TEXT NOT NULL DEFAULT 'extract'
    CHECK (current_stage IN ('extract','chunk','embed','analyze','link_graph','done')),
  progress_pct         SMALLINT NOT NULL DEFAULT 0 CHECK (progress_pct BETWEEN 0 AND 100),
  stage_cursor_json    JSONB NOT NULL DEFAULT '{}'::jsonb,
  claimed_by_worker_id TEXT NULL,
  lease_token          UUID NULL,
  lease_expires_at     TIMESTAMPTZ NULL,
  last_heartbeat_at    TIMESTAMPTZ NULL,
  next_run_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  retry_count          SMALLINT NOT NULL DEFAULT 0 CHECK (retry_count >= 0),
  recovery_count       SMALLINT NOT NULL DEFAULT 0 CHECK (recovery_count >= 0),
  error_message        TEXT NULL,
  started_at           TIMESTAMPTZ NULL,
  finished_at          TIMESTAMPTZ NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, source_id, id),
  FOREIGN KEY (owner_id, batch_id)
    REFERENCES ingestion_batches (owner_id, id) ON DELETE SET NULL (batch_id),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE CASCADE,
  CHECK (
    (status = 'running' AND claimed_by_worker_id IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL)
    OR (status <> 'running' AND claimed_by_worker_id IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL)
  )
);

CREATE UNIQUE INDEX uq_jobs_one_active_per_source
  ON ingestion_jobs (owner_id, source_id)
  WHERE status IN ('queued','running','paused_quota','paused_user','paused_privacy','needs_reconciliation');

CREATE INDEX idx_jobs_claimable
  ON ingestion_jobs (next_run_at, lease_expires_at)
  WHERE status IN ('queued','running');

CREATE INDEX idx_jobs_owner_status
  ON ingestion_jobs (owner_id, status, updated_at DESC);

-- 22) ai_model_pricing
CREATE TABLE ai_model_pricing (
  id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  provider                TEXT NOT NULL CHECK (provider IN ('gemini','openai','anthropic','local')),
  api_surface             TEXT NOT NULL,
  model_id                TEXT NOT NULL,
  model_version           TEXT NOT NULL DEFAULT 'default',
  service_tier            TEXT NOT NULL CHECK (service_tier IN ('free_tier','standard','batch')),
  input_text_per_1m_usd   NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (input_text_per_1m_usd >= 0),
  output_text_per_1m_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (output_text_per_1m_usd >= 0),
  cached_input_per_1m_usd NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (cached_input_per_1m_usd >= 0),
  input_audio_per_1m_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (input_audio_per_1m_usd >= 0),
  input_image_per_1m_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (input_image_per_1m_usd >= 0),
  input_video_per_1m_usd  NUMERIC(12,6) NOT NULL DEFAULT 0 CHECK (input_video_per_1m_usd >= 0),
  effective_from          TIMESTAMPTZ NOT NULL,
  effective_to            TIMESTAMPTZ NULL,
  official_source_url     TEXT NOT NULL,
  verified_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from)
);

CREATE INDEX idx_pricing_lookup
  ON ai_model_pricing (provider, model_id, service_tier, effective_from DESC);

-- 23) ai_usage_quotas
CREATE TABLE ai_usage_quotas (
  id                             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                       UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  quota_profile                  TEXT NOT NULL DEFAULT 'foundation_default',
  daily_request_limit            INTEGER NOT NULL DEFAULT 150 CHECK (daily_request_limit >= 0),
  monthly_request_limit          INTEGER NOT NULL DEFAULT 2500 CHECK (monthly_request_limit >= 0),
  daily_token_limit              BIGINT NOT NULL DEFAULT 250000 CHECK (daily_token_limit >= 0),
  monthly_token_limit            BIGINT NOT NULL DEFAULT 3000000 CHECK (monthly_token_limit >= 0),
  monthly_estimated_cost_cap_usd NUMERIC(10,4) NOT NULL DEFAULT 5.0000 CHECK (monthly_estimated_cost_cap_usd >= 0),
  warn_threshold_pct             SMALLINT NOT NULL DEFAULT 80 CHECK (warn_threshold_pct BETWEEN 50 AND 99),
  enforcement_policy             TEXT NOT NULL DEFAULT 'hard_block' CHECK (enforcement_policy IN ('warn_only','hard_block')),
  is_suspended                   BOOLEAN NOT NULL DEFAULT false,
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 24) user_ai_providers
CREATE TABLE user_ai_providers (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           UUID UNIQUE NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  preferred_provider TEXT NOT NULL DEFAULT 'gemini' CHECK (preferred_provider = 'gemini'),
  key_source_mode    TEXT NOT NULL DEFAULT 'platform' CHECK (key_source_mode = 'platform'),
  allow_cloud_ai     BOOLEAN NOT NULL DEFAULT true,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 25) ai_operations
CREATE TABLE ai_operations (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  logical_key    TEXT NOT NULL,
  operation_type TEXT NOT NULL
    CHECK (operation_type IN ('extract','ocr','classify','summarize','embed','transcribe','graph_link','search_synthesis')),
  source_id      UUID NULL,
  job_id         UUID NULL,
  status         TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','in_progress','succeeded','failed_terminal','needs_reconciliation','aborted_quota','aborted_privacy')),
  max_attempts   SMALLINT NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 5),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, logical_key),
  CHECK (job_id IS NULL OR source_id IS NOT NULL),
  FOREIGN KEY (owner_id, source_id)
    REFERENCES sources (owner_id, id) ON DELETE SET NULL (source_id),
  FOREIGN KEY (owner_id, source_id, job_id)
    REFERENCES ingestion_jobs (owner_id, source_id, id) ON DELETE SET NULL (job_id)
);

CREATE INDEX idx_ai_ops_owner_status ON ai_operations (owner_id, status, created_at DESC);

-- 26) ai_operation_attempts
CREATE TABLE ai_operation_attempts (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id            UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id        UUID NOT NULL,
  attempt_no          SMALLINT NOT NULL CHECK (attempt_no >= 1),
  provider            TEXT NOT NULL,
  model_id            TEXT NOT NULL,
  service_tier        TEXT NOT NULL CHECK (service_tier IN ('free_tier','standard','batch')),
  status              TEXT NOT NULL DEFAULT 'dispatched'
    CHECK (status IN ('dispatched','succeeded','failed_pre_call','failed_provider_4xx','failed_provider_5xx','rate_limited_429','timeout_unknown_outcome','quota_blocked')),
  provider_request_id TEXT NULL,
  error_code          TEXT NULL,
  latency_ms          INTEGER NULL CHECK (latency_ms >= 0),
  dispatched_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ NULL,
  UNIQUE (owner_id, id),
  UNIQUE (owner_id, operation_id, id),
  UNIQUE (owner_id, operation_id, attempt_no),
  FOREIGN KEY (owner_id, operation_id)
    REFERENCES ai_operations (owner_id, id) ON DELETE CASCADE
);

-- 27) ai_quota_reservations
CREATE TABLE ai_quota_reservations (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id                UUID NOT NULL,
  attempt_id                  UUID NOT NULL,
  quota_day_utc               DATE NOT NULL,
  quota_month_utc             DATE NOT NULL,
  reserved_requests           SMALLINT NOT NULL DEFAULT 1 CHECK (reserved_requests = 1),
  reserved_tokens             BIGINT NOT NULL CHECK (reserved_tokens >= 0),
  reserved_estimated_cost_usd NUMERIC(14,8) NOT NULL DEFAULT 0 CHECK (reserved_estimated_cost_usd >= 0),
  status                      TEXT NOT NULL DEFAULT 'reserved'
    CHECK (status IN ('reserved','settled','released','expired','uncertain_hold','reconciled_consumed','reconciled_released')),
  expires_at                  TIMESTAMPTZ NULL,
  created_at                  TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at                  TIMESTAMPTZ NULL,
  reconciled_by               TEXT NULL,
  reconciliation_note         TEXT NULL,
  UNIQUE (owner_id, attempt_id),
  FOREIGN KEY (owner_id, operation_id, attempt_id)
    REFERENCES ai_operation_attempts (owner_id, operation_id, id) ON DELETE CASCADE,
  CHECK (
    (status = 'reserved' AND expires_at IS NOT NULL)
    OR (status = 'uncertain_hold' AND expires_at IS NULL)
    OR (status IN ('reconciled_consumed','reconciled_released') AND reconciled_by IS NOT NULL AND reconciliation_note IS NOT NULL)
    OR (status IN ('settled','released','expired'))
  )
);

CREATE INDEX idx_res_active_window
  ON ai_quota_reservations (owner_id, quota_month_utc, quota_day_utc, status)
  WHERE status IN ('reserved','uncertain_hold','reconciled_consumed');

-- 28) ai_usage_logs
CREATE TABLE ai_usage_logs (
  id                          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id                    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  operation_id                UUID NOT NULL,
  attempt_id                  UUID NOT NULL,
  provider                    TEXT NOT NULL,
  model_id                    TEXT NOT NULL,
  model_version               TEXT NOT NULL DEFAULT 'default',
  operation_type              TEXT NOT NULL,
  key_source                  TEXT NOT NULL DEFAULT 'platform' CHECK (key_source = 'platform'),
  usage_certainty             TEXT NOT NULL CHECK (usage_certainty IN (
    'confirmed_provider',
    'confirmed_count_api',
    'estimated_local',
    'unknown_timeout',
    'provider_rejected_unconfirmed_zero',
    'confirmed_zero_unbilled'
  )),
  input_tokens_total          INTEGER NULL CHECK (input_tokens_total >= 0),
  output_tokens_total         INTEGER NULL CHECK (output_tokens_total >= 0),
  total_tokens_billed_basis   INTEGER GENERATED ALWAYS AS (
    CASE WHEN input_tokens_total IS NOT NULL AND output_tokens_total IS NOT NULL
         THEN input_tokens_total + output_tokens_total ELSE NULL END
  ) STORED,
  unconfirmed_reserved_tokens INTEGER NULL CHECK (unconfirmed_reserved_tokens >= 0),
  input_text_tokens           INTEGER NULL CHECK (input_text_tokens >= 0),
  input_audio_tokens          INTEGER NULL CHECK (input_audio_tokens >= 0),
  input_image_tokens          INTEGER NULL CHECK (input_image_tokens >= 0),
  input_video_tokens          INTEGER NULL CHECK (input_video_tokens >= 0),
  cached_input_tokens         INTEGER NULL CHECK (cached_input_tokens >= 0),
  output_candidates_tokens    INTEGER NULL CHECK (output_candidates_tokens >= 0),
  thinking_tokens             INTEGER NULL CHECK (thinking_tokens >= 0),
  pricing_snapshot_id         UUID NULL REFERENCES ai_model_pricing(id) ON DELETE SET NULL,
  service_tier_at_call        TEXT NOT NULL CHECK (service_tier_at_call IN ('free_tier','standard','batch')),
  estimated_cost_usd          NUMERIC(14,8) NULL CHECK (estimated_cost_usd >= 0),
  reference_paid_cost_usd     NUMERIC(14,8) NULL CHECK (reference_paid_cost_usd >= 0),
  provider_usage_raw_json     JSONB NULL,
  status                      TEXT NOT NULL
    CHECK (status IN ('succeeded','failed_pre_call','failed_provider_error','rate_limited_429','timeout_unknown_outcome','quota_blocked')),
  executed_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (owner_id, attempt_id),
  FOREIGN KEY (owner_id, operation_id, attempt_id)
    REFERENCES ai_operation_attempts (owner_id, operation_id, id) ON DELETE CASCADE,
  CHECK (
    (usage_certainty = 'unknown_timeout'
      AND input_tokens_total IS NULL AND output_tokens_total IS NULL
      AND estimated_cost_usd IS NULL AND unconfirmed_reserved_tokens IS NOT NULL)
    OR (usage_certainty = 'provider_rejected_unconfirmed_zero'
      AND input_tokens_total IS NULL AND output_tokens_total IS NULL
      AND estimated_cost_usd IS NULL)
    OR (usage_certainty = 'confirmed_zero_unbilled'
      AND input_tokens_total = 0 AND output_tokens_total = 0 AND estimated_cost_usd = 0)
    OR (usage_certainty IN ('confirmed_provider','confirmed_count_api','estimated_local')
      AND input_tokens_total IS NOT NULL AND output_tokens_total IS NOT NULL AND estimated_cost_usd IS NOT NULL)
  ),
  CHECK (input_tokens_total IS NULL OR COALESCE(cached_input_tokens, 0) <= input_tokens_total),
  CHECK (input_tokens_total IS NULL OR (
    COALESCE(input_text_tokens,0) + COALESCE(input_audio_tokens,0) +
    COALESCE(input_image_tokens,0) + COALESCE(input_video_tokens,0) <= input_tokens_total
  )),
  CHECK (output_tokens_total IS NULL OR (
    COALESCE(output_candidates_tokens,0) + COALESCE(thinking_tokens,0) <= output_tokens_total
  ))
);

CREATE INDEX idx_usage_owner_time      ON ai_usage_logs (owner_id, executed_at DESC);
CREATE INDEX idx_usage_owner_certainty ON ai_usage_logs (owner_id, usage_certainty, executed_at DESC);

-- ==================== FUNCTIONS & TRIGGERS ====================

CREATE OR REPLACE FUNCTION trg_fn_provision_default_user_quota() RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  INSERT INTO ai_usage_quotas (owner_id) VALUES (NEW.id) ON CONFLICT (owner_id) DO NOTHING;
  INSERT INTO user_ai_providers (owner_id) VALUES (NEW.id) ON CONFLICT (owner_id) DO NOTHING;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_users_provision_defaults
  AFTER INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION trg_fn_provision_default_user_quota();

CREATE OR REPLACE FUNCTION prevent_tree_cycle_and_sync_root() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_parent_id   UUID;
  v_parent_root UUID;
  v_max_depth   INTEGER := get_max_tree_depth();
  v_cycle_found BOOLEAN;
  v_lock_key    TEXT;
BEGIN
  IF TG_TABLE_NAME = 'academic_nodes'        THEN v_parent_id := NEW.parent_id;            v_lock_key := NEW.owner_id::text || ':academic_nodes';
  ELSIF TG_TABLE_NAME = 'collections'        THEN v_parent_id := NEW.parent_collection_id; v_lock_key := NEW.owner_id::text || ':collections';
  ELSIF TG_TABLE_NAME = 'topics'             THEN v_parent_id := NEW.parent_topic_id;      v_lock_key := NEW.owner_id::text || ':topics';
  ELSIF TG_TABLE_NAME = 'source_toc_entries' THEN v_parent_id := NEW.parent_toc_id;        v_lock_key := NEW.owner_id::text || ':toc:' || NEW.source_id::text;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended(v_lock_key, 0));

  IF v_parent_id IS NULL THEN
    IF TG_TABLE_NAME = 'academic_nodes' THEN NEW.program_root_id := NEW.id; END IF;
    RETURN NEW;
  END IF;

  IF v_parent_id = NEW.id THEN
    RAISE EXCEPTION 'Tree cycle detected: self-reference in %', TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;

  IF TG_TABLE_NAME = 'source_toc_entries' THEN
    WITH RECURSIVE ancestors(nid, pid, depth) AS (
      SELECT id, parent_toc_id, 1 FROM source_toc_entries
      WHERE owner_id = NEW.owner_id AND source_id = NEW.source_id AND id = v_parent_id
      UNION ALL
      SELECT t.id, t.parent_toc_id, a.depth + 1
      FROM source_toc_entries t JOIN ancestors a
        ON t.owner_id = NEW.owner_id AND t.source_id = NEW.source_id AND t.id = a.pid
      WHERE a.pid IS NOT NULL AND a.depth <= v_max_depth
    )
    SELECT EXISTS (SELECT 1 FROM ancestors WHERE nid = NEW.id OR depth >= v_max_depth)
    INTO v_cycle_found;
  ELSE
    EXECUTE format($q$
      WITH RECURSIVE ancestors(nid, pid, depth) AS (
        SELECT id, %I, 1 FROM %I WHERE owner_id = $1 AND id = $2
        UNION ALL
        SELECT t.id, t.%I, a.depth + 1
        FROM %I t JOIN ancestors a ON t.owner_id = $1 AND t.id = a.pid
        WHERE a.pid IS NOT NULL AND a.depth <= $4
      )
      SELECT EXISTS (SELECT 1 FROM ancestors WHERE nid = $3 OR depth >= $4)
    $q$, TG_ARGV[0], TG_TABLE_NAME, TG_ARGV[0], TG_TABLE_NAME)
    INTO v_cycle_found
    USING NEW.owner_id, v_parent_id, NEW.id, v_max_depth;
  END IF;

  IF v_cycle_found THEN
    RAISE EXCEPTION 'Tree cycle or max depth (%) exceeded in %', v_max_depth, TG_TABLE_NAME USING ERRCODE = '23514';
  END IF;

  IF TG_TABLE_NAME = 'academic_nodes' THEN
    SELECT program_root_id INTO v_parent_root
    FROM academic_nodes WHERE owner_id = NEW.owner_id AND id = v_parent_id;
    IF v_parent_root IS NULL THEN
      RAISE EXCEPTION 'Parent academic_node % not found', v_parent_id USING ERRCODE = '23503';
    END IF;
    NEW.program_root_id := v_parent_root;
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_acad_no_cycle
  BEFORE INSERT OR UPDATE OF parent_id, program_root_id ON academic_nodes
  FOR EACH ROW EXECUTE FUNCTION prevent_tree_cycle_and_sync_root('parent_id');

CREATE TRIGGER trg_toc_no_cycle
  BEFORE INSERT OR UPDATE OF parent_toc_id ON source_toc_entries
  FOR EACH ROW EXECUTE FUNCTION prevent_tree_cycle_and_sync_root('parent_toc_id');

CREATE TRIGGER trg_collections_no_cycle
  BEFORE INSERT OR UPDATE OF parent_collection_id ON collections
  FOR EACH ROW EXECUTE FUNCTION prevent_tree_cycle_and_sync_root('parent_collection_id');

CREATE TRIGGER trg_topics_no_cycle
  BEFORE INSERT OR UPDATE OF parent_topic_id ON topics
  FOR EACH ROW EXECUTE FUNCTION prevent_tree_cycle_and_sync_root('parent_topic_id');

CREATE OR REPLACE FUNCTION propagate_academic_program_root() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE academic_nodes
    SET program_root_id = NEW.program_root_id, updated_at = now()
    WHERE owner_id = NEW.owner_id
      AND parent_id = NEW.id
      AND program_root_id IS DISTINCT FROM NEW.program_root_id;
  RETURN NULL;
END;
$$;

CREATE TRIGGER trg_acad_propagate_root
  AFTER UPDATE ON academic_nodes
  FOR EACH ROW
  WHEN (OLD.program_root_id IS DISTINCT FROM NEW.program_root_id)
  EXECUTE FUNCTION propagate_academic_program_root();

CREATE OR REPLACE FUNCTION enforce_edge_has_evidence() RETURNS TRIGGER
LANGUAGE plpgsql AS $$
DECLARE
  v_owner UUID;
  v_edge  UUID;
BEGIN
  IF TG_TABLE_NAME = 'topic_edges' THEN
    v_owner := NEW.owner_id; v_edge := NEW.id;
    IF NOT EXISTS (SELECT 1 FROM topic_edge_evidence WHERE owner_id = v_owner AND edge_id = v_edge) THEN
      RAISE EXCEPTION 'Knowledge edge % must have at least one traceable evidence chunk at COMMIT', v_edge
        USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
  END IF;

  v_owner := OLD.owner_id; v_edge := OLD.edge_id;
  IF EXISTS (SELECT 1 FROM topic_edges WHERE owner_id = v_owner AND id = v_edge) THEN
    IF NOT EXISTS (SELECT 1 FROM topic_edge_evidence WHERE owner_id = v_owner AND edge_id = v_edge) THEN
      RAISE EXCEPTION 'Cannot remove or reassign last evidence of active knowledge edge %', v_edge
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_edge_require_evidence_ins
  AFTER INSERT ON topic_edges DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_edge_has_evidence();

CREATE CONSTRAINT TRIGGER trg_edge_ev_require_on_upd_del
  AFTER UPDATE OF owner_id, edge_id OR DELETE ON topic_edge_evidence DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_edge_has_evidence();

CREATE OR REPLACE FUNCTION promote_backfilling_embedding_profile(p_target_profile_id UUID)
RETURNS TABLE (
  promoted_profile_id   UUID,
  deprecated_profile_id UUID,
  deindexed_chunk_count BIGINT
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_missing_count   BIGINT;
  v_old_profile_id  UUID;
  v_deindexed_count BIGINT := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('embedding_profiles:cutover', 0));

  IF NOT EXISTS (
    SELECT 1 FROM embedding_profiles ep
    WHERE ep.id = p_target_profile_id AND ep.status = 'backfilling'
  ) THEN
    RAISE EXCEPTION 'Target profile % is not in backfilling status', p_target_profile_id
      USING ERRCODE = '23514';
  END IF;

  SELECT ep.id INTO v_old_profile_id
  FROM embedding_profiles ep
  WHERE ep.status = 'active'
  FOR UPDATE;

  SELECT COUNT(*) INTO v_missing_count
  FROM source_chunks sc
  JOIN sources s ON s.owner_id = sc.owner_id AND s.id = sc.source_id
  WHERE s.privacy_mode <> 'local_only_no_ai'
    AND NOT EXISTS (
      SELECT 1 FROM chunk_embeddings ce
      WHERE ce.owner_id = sc.owner_id
        AND ce.chunk_id = sc.id
        AND ce.profile_id = p_target_profile_id
    );

  IF v_missing_count > 0 THEN
    RAISE EXCEPTION 'Cannot promote profile %: % eligible chunks still lack embeddings',
      p_target_profile_id, v_missing_count
      USING ERRCODE = '23514';
  END IF;

  IF v_old_profile_id IS NOT NULL THEN
    UPDATE embedding_profiles ep
      SET status = 'deprecated', is_default_search = false, deprecated_at = now()
      WHERE ep.id = v_old_profile_id;
  END IF;

  UPDATE embedding_profiles ep
    SET status = 'active', is_default_search = true, activated_at = now()
    WHERE ep.id = p_target_profile_id;

  IF v_old_profile_id IS NOT NULL THEN
    UPDATE chunk_embeddings ce
      SET is_indexed = false
      WHERE ce.profile_id = v_old_profile_id
        AND ce.is_indexed = true;
    GET DIAGNOSTICS v_deindexed_count = ROW_COUNT;
  END IF;

  RETURN QUERY SELECT p_target_profile_id, v_old_profile_id, v_deindexed_count;
END;
$$;

ALTER FUNCTION promote_backfilling_embedding_profile(UUID) OWNER TO mirqah_maintenance;

CREATE OR REPLACE FUNCTION claim_next_ingestion_job(
  p_worker_id     TEXT,
  p_lease_seconds INTEGER DEFAULT 180
) RETURNS TABLE (
  job_id            UUID,
  owner_id          UUID,
  source_id         UUID,
  lease_token       UUID,
  current_stage     TEXT,
  stage_cursor_json JSONB,
  was_recovered     BOOLEAN
) LANGUAGE plpgsql AS $$
DECLARE
  v_new_token UUID := gen_random_uuid();
BEGIN
  RETURN QUERY
  WITH candidate AS (
    SELECT j.id, (j.status = 'running') AS is_stale_recovery
    FROM ingestion_jobs j
    WHERE (j.status = 'queued'  AND j.next_run_at <= now())
       OR (j.status = 'running' AND j.lease_expires_at < now())
    ORDER BY (j.status = 'running') DESC, j.next_run_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1
  ),
  claimed AS (
    UPDATE ingestion_jobs j
    SET status               = 'running',
        claimed_by_worker_id = p_worker_id,
        lease_token          = v_new_token,
        lease_expires_at     = now() + make_interval(secs => p_lease_seconds),
        last_heartbeat_at    = now(),
        started_at           = COALESCE(j.started_at, now()),
        recovery_count       = j.recovery_count + CASE WHEN c.is_stale_recovery THEN 1 ELSE 0 END,
        updated_at           = now()
    FROM candidate c
    WHERE j.id = c.id
    RETURNING j.id, j.owner_id, j.source_id, j.lease_token, j.current_stage, j.stage_cursor_json, c.is_stale_recovery
  )
  SELECT * FROM claimed;
END;
$$;

CREATE OR REPLACE FUNCTION renew_ingestion_job_lease(
  p_job_id        UUID,
  p_lease_token   UUID,
  p_lease_seconds INTEGER DEFAULT 180
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ingestion_jobs
  SET lease_expires_at  = now() + make_interval(secs => p_lease_seconds),
      last_heartbeat_at = now(),
      updated_at        = now()
  WHERE owner_id    = app_current_user_id()
    AND id          = p_job_id
    AND lease_token = p_lease_token
    AND status      = 'running'
    AND lease_expires_at > now();
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION advance_ingestion_job_checkpoint(
  p_job_id        UUID,
  p_lease_token   UUID,
  p_next_stage    TEXT,
  p_progress_pct  SMALLINT,
  p_cursor_json   JSONB
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ingestion_jobs
  SET current_stage     = p_next_stage,
      progress_pct      = p_progress_pct,
      stage_cursor_json = p_cursor_json,
      last_heartbeat_at = now(),
      updated_at        = now()
  WHERE owner_id    = app_current_user_id()
    AND id          = p_job_id
    AND lease_token = p_lease_token
    AND status      = 'running';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION finalize_ingestion_job_turn(
  p_job_id          UUID,
  p_lease_token     UUID,
  p_new_status      TEXT,
  p_error_message   TEXT DEFAULT NULL,
  p_retry_after_sec INTEGER DEFAULT NULL
) RETURNS BOOLEAN LANGUAGE plpgsql AS $$
BEGIN
  UPDATE ingestion_jobs
  SET status               = p_new_status,
      claimed_by_worker_id = NULL,
      lease_token          = NULL,
      lease_expires_at     = NULL,
      error_message        = p_error_message,
      retry_count          = retry_count + CASE WHEN p_new_status = 'queued' THEN 1 ELSE 0 END,
      next_run_at          = CASE WHEN p_retry_after_sec IS NOT NULL
                                  THEN now() + make_interval(secs => p_retry_after_sec)
                                  ELSE next_run_at END,
      finished_at          = CASE WHEN p_new_status IN ('completed','failed') THEN now() ELSE finished_at END,
      updated_at           = now()
  WHERE owner_id    = app_current_user_id()
    AND id          = p_job_id
    AND lease_token = p_lease_token
    AND status      = 'running';
  RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION write_audit_log(
  p_actor_type  TEXT,
  p_entity_type TEXT,
  p_entity_id   UUID,
  p_action      TEXT,
  p_diff_json   JSONB DEFAULT '{}'::jsonb
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner_id UUID := app_current_user_id();
  v_audit_id UUID := gen_random_uuid();
BEGIN
  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'app.current_user_id must be set in the current transaction to write audit_logs'
      USING ERRCODE = '42501';
  END IF;

  IF p_actor_type NOT IN ('user_session', 'system_worker') THEN
    RAISE EXCEPTION 'Invalid actor_type % for write_audit_log (allowed: user_session, system_worker)', p_actor_type
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO audit_logs (id, owner_id, actor_type, entity_type, entity_id, action, diff_json)
  VALUES (v_audit_id, v_owner_id, p_actor_type, p_entity_type, p_entity_id, p_action, COALESCE(p_diff_json, '{}'::jsonb));

  RETURN v_audit_id;
END;
$$;

ALTER FUNCTION write_audit_log(TEXT, TEXT, UUID, TEXT, JSONB) OWNER TO mirqah_audit_writer;

CREATE OR REPLACE FUNCTION write_admin_audit_log(
  p_owner_id    UUID,
  p_entity_type TEXT,
  p_entity_id   UUID,
  p_action      TEXT,
  p_diff_json   JSONB DEFAULT '{}'::jsonb
) RETURNS UUID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_audit_id UUID := gen_random_uuid();
BEGIN
  IF p_owner_id IS NULL OR app_current_user_id() IS DISTINCT FROM p_owner_id THEN
    RAISE EXCEPTION 'app.current_user_id must match p_owner_id for admin audit logging'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO audit_logs (id, owner_id, actor_type, entity_type, entity_id, action, diff_json)
  VALUES (v_audit_id, p_owner_id, 'admin_reconciliation', p_entity_type, p_entity_id, p_action, COALESCE(p_diff_json, '{}'::jsonb));

  RETURN v_audit_id;
END;
$$;

ALTER FUNCTION write_admin_audit_log(UUID, TEXT, UUID, TEXT, JSONB) OWNER TO mirqah_audit_writer;

DROP FUNCTION IF EXISTS reconcile_uncertain_ai_operation(UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN);

CREATE OR REPLACE FUNCTION reconcile_uncertain_ai_operation(
  p_owner_id            UUID,
  p_operation_id        UUID,
  p_resolution          TEXT,
  p_reconciled_by       TEXT,
  p_reconciliation_note TEXT,
  p_resume_operation    BOOLEAN DEFAULT false
) RETURNS TABLE (
  out_operation_id           UUID,
  out_reservation_id         UUID,
  out_new_reservation_status TEXT,
  out_new_operation_status   TEXT,
  out_audit_log_id           UUID
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_prev_uid      TEXT := current_setting('app.current_user_id', true);
  v_op            RECORD;
  v_res           RECORD;
  v_attempt_count SMALLINT;
  v_new_op_status TEXT;
  v_new_max_att   SMALLINT;
  v_audit_id      UUID;
BEGIN
  IF p_owner_id IS NULL OR p_operation_id IS NULL THEN
    RAISE EXCEPTION 'p_owner_id and p_operation_id are required' USING ERRCODE = '22023';
  END IF;

  IF p_resolution NOT IN ('reconciled_consumed', 'reconciled_released') THEN
    RAISE EXCEPTION 'Invalid resolution %: must be reconciled_consumed or reconciled_released', p_resolution
      USING ERRCODE = '22023';
  END IF;

  IF length(trim(COALESCE(p_reconciled_by, ''))) = 0
     OR length(trim(COALESCE(p_reconciliation_note, ''))) = 0 THEN
    RAISE EXCEPTION 'reconciled_by and reconciliation_note must be non-empty'
      USING ERRCODE = '22023';
  END IF;

  PERFORM set_config('app.current_user_id', p_owner_id::text, true);

  SELECT op.id, op.status, op.job_id, op.max_attempts
    INTO v_op
    FROM ai_operations op
    WHERE op.owner_id = p_owner_id
      AND op.id       = p_operation_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'AI operation % not found for owner %', p_operation_id, p_owner_id
      USING ERRCODE = 'P0002';
  END IF;

  IF v_op.status <> 'needs_reconciliation' THEN
    RAISE EXCEPTION 'AI operation % has status %, expected needs_reconciliation', p_operation_id, v_op.status
      USING ERRCODE = '23514';
  END IF;

  SELECT res.id, res.attempt_id, res.reserved_tokens, res.reserved_estimated_cost_usd
    INTO v_res
    FROM ai_quota_reservations res
    WHERE res.owner_id     = p_owner_id
      AND res.operation_id = p_operation_id
      AND res.status       = 'uncertain_hold'
    ORDER BY res.created_at DESC
    LIMIT 1
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No uncertain_hold reservation found for operation %', p_operation_id
      USING ERRCODE = 'P0002';
  END IF;

  SELECT COUNT(*)::SMALLINT INTO v_attempt_count
    FROM ai_operation_attempts att
    WHERE att.owner_id     = p_owner_id
      AND att.operation_id = p_operation_id;

  UPDATE ai_quota_reservations res
    SET status              = p_resolution,
        settled_at          = now(),
        reconciled_by       = trim(p_reconciled_by),
        reconciliation_note = trim(p_reconciliation_note)
    WHERE res.owner_id = p_owner_id
      AND res.id       = v_res.id;

  IF p_resume_operation THEN
    v_new_op_status := 'pending';
    v_new_max_att   := LEAST(5, GREATEST(1, v_attempt_count + 1));
  ELSE
    v_new_op_status := 'failed_terminal';
    v_new_max_att   := v_op.max_attempts;
  END IF;

  UPDATE ai_operations op
    SET status       = v_new_op_status,
        max_attempts = v_new_max_att,
        updated_at   = now()
    WHERE op.owner_id = p_owner_id
      AND op.id       = p_operation_id;

  IF p_resume_operation AND v_op.job_id IS NOT NULL THEN
    UPDATE ingestion_jobs j
      SET status        = 'queued',
          next_run_at   = now(),
          error_message = NULL,
          updated_at    = now()
      WHERE j.owner_id = p_owner_id
        AND j.id       = v_op.job_id
        AND j.status   = 'needs_reconciliation';
  END IF;

  v_audit_id := write_admin_audit_log(
    p_owner_id,
    'ai_operation',
    p_operation_id,
    'reconcile_timeout',
    jsonb_build_object(
      'reservation_id', v_res.id,
      'attempt_id', v_res.attempt_id,
      'resolution', p_resolution,
      'reserved_tokens', v_res.reserved_tokens,
      'reserved_estimated_cost_usd', v_res.reserved_estimated_cost_usd,
      'reconciled_by', trim(p_reconciled_by),
      'reconciliation_note', trim(p_reconciliation_note),
      'resume_operation', p_resume_operation,
      'new_operation_status', v_new_op_status
    )
  );

  PERFORM set_config('app.current_user_id', COALESCE(v_prev_uid, ''), true);

  RETURN QUERY SELECT p_operation_id, v_res.id, p_resolution, v_new_op_status, v_audit_id;
END;
$$;

CREATE OR REPLACE FUNCTION preview_source_deletion_impact(p_source_id UUID)
RETURNS TABLE (
  edge_id       UUID,
  from_topic_id UUID,
  to_topic_id   UUID,
  relation_type TEXT,
  rationale     TEXT
)
LANGUAGE sql
STABLE
AS $$
  SELECT te.id, te.from_topic_id, te.to_topic_id, te.relation_type, te.rationale
  FROM topic_edges te
  WHERE te.owner_id = app_current_user_id()
    AND EXISTS (
      SELECT 1 FROM topic_edge_evidence ev
      WHERE ev.owner_id = te.owner_id AND ev.edge_id = te.id AND ev.source_id = p_source_id
    )
    AND NOT EXISTS (
      SELECT 1 FROM topic_edge_evidence ev2
      WHERE ev2.owner_id = te.owner_id AND ev2.edge_id = te.id AND ev2.source_id <> p_source_id
    );
$$;

CREATE OR REPLACE FUNCTION delete_source_with_edge_cleanup(p_source_id UUID)
RETURNS TABLE (
  deleted_source_id           UUID,
  deleted_orphaned_edge_count INTEGER,
  deleted_orphaned_edge_ids   UUID[],
  source_audit_log_id         UUID
)
LANGUAGE plpgsql
SECURITY INVOKER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_owner_id          UUID := app_current_user_id();
  v_source_title      TEXT;
  v_orphaned_edge_ids UUID[];
  v_edge_id           UUID;
  v_source_audit_id   UUID;
BEGIN
  IF v_owner_id IS NULL THEN
    RAISE EXCEPTION 'app.current_user_id must be set before deleting a source'
      USING ERRCODE = '42501';
  END IF;

  SELECT title INTO v_source_title
    FROM sources
    WHERE owner_id = v_owner_id AND id = p_source_id
    FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Source % not found for current user', p_source_id
      USING ERRCODE = 'P0002';
  END IF;

  WITH candidate_edges AS (
    SELECT te.id
    FROM topic_edges te
    WHERE te.owner_id = v_owner_id
      AND EXISTS (
        SELECT 1 FROM topic_edge_evidence ev
        WHERE ev.owner_id = v_owner_id AND ev.edge_id = te.id AND ev.source_id = p_source_id
      )
      AND NOT EXISTS (
        SELECT 1 FROM topic_edge_evidence ev2
        WHERE ev2.owner_id = v_owner_id AND ev2.edge_id = te.id AND ev2.source_id <> p_source_id
      )
    FOR UPDATE
  )
  SELECT COALESCE(array_agg(id), ARRAY[]::uuid[])
    INTO v_orphaned_edge_ids
    FROM candidate_edges;

  IF cardinality(v_orphaned_edge_ids) > 0 THEN
    DELETE FROM topic_edges
      WHERE owner_id = v_owner_id AND id = ANY(v_orphaned_edge_ids);

    FOREACH v_edge_id IN ARRAY v_orphaned_edge_ids LOOP
      PERFORM write_audit_log(
        'user_session',
        'topic_edge',
        v_edge_id,
        'delete',
        jsonb_build_object(
          'reason', 'sole_evidence_source_deleted',
          'triggering_source_id', p_source_id,
          'triggering_source_title', v_source_title
        )
      );
    END LOOP;
  END IF;

  -- Clear ingestion_jobs first so ai_operations' ON DELETE SET NULL (job_id) runs
  -- before sources' ON DELETE SET NULL (source_id), preserving CHECK (job_id IS NULL OR source_id IS NOT NULL).
  DELETE FROM ingestion_jobs
    WHERE owner_id = v_owner_id AND source_id = p_source_id;

  DELETE FROM sources
    WHERE owner_id = v_owner_id AND id = p_source_id;

  v_source_audit_id := write_audit_log(
    'user_session',
    'source',
    p_source_id,
    'delete',
    jsonb_build_object(
      'title', v_source_title,
      'deleted_orphaned_edge_count', cardinality(v_orphaned_edge_ids),
      'deleted_orphaned_edge_ids', v_orphaned_edge_ids
    )
  );

  RETURN QUERY SELECT
    p_source_id,
    cardinality(v_orphaned_edge_ids),
    v_orphaned_edge_ids,
    v_source_audit_id;
END;
$$;

-- ==================== FORCE RLS & GRANTS ====================

ALTER TABLE users                  ENABLE ROW LEVEL SECURITY; ALTER TABLE users                  FORCE ROW LEVEL SECURITY;
ALTER TABLE audit_logs             ENABLE ROW LEVEL SECURITY; ALTER TABLE audit_logs             FORCE ROW LEVEL SECURITY;
ALTER TABLE academic_nodes         ENABLE ROW LEVEL SECURITY; ALTER TABLE academic_nodes         FORCE ROW LEVEL SECURITY;
ALTER TABLE series                 ENABLE ROW LEVEL SECURITY; ALTER TABLE series                 FORCE ROW LEVEL SECURITY;
ALTER TABLE sources                ENABLE ROW LEVEL SECURITY; ALTER TABLE sources                FORCE ROW LEVEL SECURITY;
ALTER TABLE source_academic_links  ENABLE ROW LEVEL SECURITY; ALTER TABLE source_academic_links  FORCE ROW LEVEL SECURITY;
ALTER TABLE collections            ENABLE ROW LEVEL SECURITY; ALTER TABLE collections            FORCE ROW LEVEL SECURITY;
ALTER TABLE collection_sources     ENABLE ROW LEVEL SECURITY; ALTER TABLE collection_sources     FORCE ROW LEVEL SECURITY;
ALTER TABLE tags                   ENABLE ROW LEVEL SECURITY; ALTER TABLE tags                   FORCE ROW LEVEL SECURITY;
ALTER TABLE source_tags            ENABLE ROW LEVEL SECURITY; ALTER TABLE source_tags            FORCE ROW LEVEL SECURITY;
ALTER TABLE source_toc_entries     ENABLE ROW LEVEL SECURITY; ALTER TABLE source_toc_entries     FORCE ROW LEVEL SECURITY;
ALTER TABLE source_chunks          ENABLE ROW LEVEL SECURITY; ALTER TABLE source_chunks          FORCE ROW LEVEL SECURITY;
ALTER TABLE chunk_embeddings       ENABLE ROW LEVEL SECURITY; ALTER TABLE chunk_embeddings       FORCE ROW LEVEL SECURITY;
ALTER TABLE topics                 ENABLE ROW LEVEL SECURITY; ALTER TABLE topics                 FORCE ROW LEVEL SECURITY;
ALTER TABLE topic_source_mentions  ENABLE ROW LEVEL SECURITY; ALTER TABLE topic_source_mentions  FORCE ROW LEVEL SECURITY;
ALTER TABLE topic_edges            ENABLE ROW LEVEL SECURITY; ALTER TABLE topic_edges            FORCE ROW LEVEL SECURITY;
ALTER TABLE topic_edge_evidence    ENABLE ROW LEVEL SECURITY; ALTER TABLE topic_edge_evidence    FORCE ROW LEVEL SECURITY;
ALTER TABLE concepts_glossary      ENABLE ROW LEVEL SECURITY; ALTER TABLE concepts_glossary      FORCE ROW LEVEL SECURITY;
ALTER TABLE ingestion_batches      ENABLE ROW LEVEL SECURITY; ALTER TABLE ingestion_batches      FORCE ROW LEVEL SECURITY;
ALTER TABLE ingestion_jobs         ENABLE ROW LEVEL SECURITY; ALTER TABLE ingestion_jobs         FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_usage_quotas        ENABLE ROW LEVEL SECURITY; ALTER TABLE ai_usage_quotas        FORCE ROW LEVEL SECURITY;
ALTER TABLE user_ai_providers      ENABLE ROW LEVEL SECURITY; ALTER TABLE user_ai_providers      FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_operations          ENABLE ROW LEVEL SECURITY; ALTER TABLE ai_operations          FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_operation_attempts  ENABLE ROW LEVEL SECURITY; ALTER TABLE ai_operation_attempts  FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_quota_reservations  ENABLE ROW LEVEL SECURITY; ALTER TABLE ai_quota_reservations  FORCE ROW LEVEL SECURITY;
ALTER TABLE ai_usage_logs          ENABLE ROW LEVEL SECURITY; ALTER TABLE ai_usage_logs          FORCE ROW LEVEL SECURITY;

REVOKE ALL ON ALL TABLES IN SCHEMA public
  FROM PUBLIC, mirqah_app, mirqah_metering, mirqah_audit_writer, mirqah_worker_claimer, mirqah_maintenance;

GRANT SELECT ON system_config, embedding_profiles, ai_model_pricing
  TO mirqah_app, mirqah_metering;
GRANT SELECT, UPDATE ON embedding_profiles TO mirqah_maintenance;

GRANT SELECT, INSERT, UPDATE ON users TO mirqah_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  academic_nodes, series, sources, source_academic_links,
  collections, collection_sources, tags, source_tags,
  source_toc_entries, source_chunks, chunk_embeddings,
  topics, topic_source_mentions, topic_edges, topic_edge_evidence,
  concepts_glossary, ingestion_batches, ingestion_jobs
  TO mirqah_app;
GRANT SELECT, INSERT ON user_ai_providers TO mirqah_app;
GRANT UPDATE (allow_cloud_ai, updated_at) ON user_ai_providers TO mirqah_app;

GRANT SELECT ON audit_logs, ai_usage_quotas, ai_operations, ai_operation_attempts, ai_quota_reservations, ai_usage_logs
  TO mirqah_app;

GRANT SELECT ON sources, user_ai_providers, ai_model_pricing TO mirqah_metering;
GRANT SELECT, UPDATE (updated_at) ON ai_usage_quotas TO mirqah_metering;
GRANT SELECT, INSERT, UPDATE ON ai_operations, ai_operation_attempts, ai_quota_reservations TO mirqah_metering;
GRANT SELECT, INSERT ON ai_usage_logs TO mirqah_metering;

GRANT INSERT ON audit_logs TO mirqah_audit_writer;

GRANT SELECT, UPDATE (status, claimed_by_worker_id, lease_token, lease_expires_at, last_heartbeat_at, started_at, recovery_count, updated_at)
  ON ingestion_jobs TO mirqah_worker_claimer;

GRANT SELECT ON sources, source_chunks TO mirqah_maintenance;
GRANT SELECT, UPDATE (is_indexed) ON chunk_embeddings TO mirqah_maintenance;

REVOKE ALL ON FUNCTION trg_fn_provision_default_user_quota() FROM PUBLIC;
REVOKE ALL ON FUNCTION promote_backfilling_embedding_profile(UUID) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION promote_backfilling_embedding_profile(UUID) TO mirqah_migrator;
REVOKE ALL ON FUNCTION write_audit_log(TEXT, TEXT, UUID, TEXT, JSONB) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION write_audit_log(TEXT, TEXT, UUID, TEXT, JSONB) TO mirqah_app, mirqah_metering, mirqah_migrator;
REVOKE ALL ON FUNCTION write_admin_audit_log(UUID, TEXT, UUID, TEXT, JSONB) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION write_admin_audit_log(UUID, TEXT, UUID, TEXT, JSONB) TO mirqah_migrator;
REVOKE ALL ON FUNCTION reconcile_uncertain_ai_operation(UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION reconcile_uncertain_ai_operation(UUID, UUID, TEXT, TEXT, TEXT, BOOLEAN) TO mirqah_migrator;
REVOKE ALL ON FUNCTION claim_next_ingestion_job(TEXT, INTEGER) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION claim_next_ingestion_job(TEXT, INTEGER) TO mirqah_worker_claimer, mirqah_migrator;
REVOKE ALL ON FUNCTION renew_ingestion_job_lease(UUID, UUID, INTEGER) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION renew_ingestion_job_lease(UUID, UUID, INTEGER) TO mirqah_app, mirqah_migrator;
REVOKE ALL ON FUNCTION advance_ingestion_job_checkpoint(UUID, UUID, TEXT, SMALLINT, JSONB) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION advance_ingestion_job_checkpoint(UUID, UUID, TEXT, SMALLINT, JSONB) TO mirqah_app, mirqah_migrator;
REVOKE ALL ON FUNCTION finalize_ingestion_job_turn(UUID, UUID, TEXT, TEXT, INTEGER) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION finalize_ingestion_job_turn(UUID, UUID, TEXT, TEXT, INTEGER) TO mirqah_app, mirqah_migrator;
REVOKE ALL ON FUNCTION preview_source_deletion_impact(UUID) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION preview_source_deletion_impact(UUID) TO mirqah_app;
REVOKE ALL ON FUNCTION delete_source_with_edge_cleanup(UUID) FROM PUBLIC;
GRANT  EXECUTE ON FUNCTION delete_source_with_edge_cleanup(UUID) TO mirqah_app;

CREATE POLICY users_self_rw ON users FOR ALL TO mirqah_app
  USING (id = app_current_user_id()) WITH CHECK (id = app_current_user_id());
CREATE POLICY audit_logs_app_select ON audit_logs FOR SELECT TO mirqah_app
  USING (owner_id = app_current_user_id());
CREATE POLICY audit_logs_writer_insert ON audit_logs FOR INSERT TO mirqah_audit_writer
  WITH CHECK (owner_id = app_current_user_id());

CREATE POLICY academic_nodes_app_all        ON academic_nodes        FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY series_app_all                ON series                FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY sources_app_all               ON sources               FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY sources_metering_select       ON sources               FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY source_academic_links_app_all ON source_academic_links FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY collections_app_all           ON collections           FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY collection_sources_app_all    ON collection_sources    FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY tags_app_all                  ON tags                  FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY source_tags_app_all           ON source_tags           FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY source_toc_entries_app_all    ON source_toc_entries    FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY source_chunks_app_all         ON source_chunks         FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY chunk_embeddings_app_all      ON chunk_embeddings      FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY topics_app_all                ON topics                FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY topic_source_mentions_app_all ON topic_source_mentions FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY topic_edges_app_all           ON topic_edges           FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY topic_edge_evidence_app_all   ON topic_edge_evidence   FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY concepts_glossary_app_all     ON concepts_glossary     FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ingestion_batches_app_all     ON ingestion_batches     FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ingestion_jobs_app_all        ON ingestion_jobs        FOR ALL TO mirqah_app USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ingestion_jobs_claimer_select ON ingestion_jobs        FOR SELECT TO mirqah_worker_claimer USING (status IN ('queued','running'));
CREATE POLICY ingestion_jobs_claimer_update ON ingestion_jobs        FOR UPDATE TO mirqah_worker_claimer USING (status IN ('queued','running')) WITH CHECK (status = 'running');
CREATE POLICY ingestion_jobs_migrator_sel   ON ingestion_jobs        FOR SELECT TO mirqah_migrator USING (owner_id = app_current_user_id());
CREATE POLICY ingestion_jobs_migrator_upd   ON ingestion_jobs        FOR UPDATE TO mirqah_migrator USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());

CREATE POLICY sources_maintenance_select        ON sources          FOR SELECT TO mirqah_maintenance USING (true);
CREATE POLICY source_chunks_maintenance_select  ON source_chunks    FOR SELECT TO mirqah_maintenance USING (true);
CREATE POLICY chunk_embeddings_maintenance_sel  ON chunk_embeddings FOR SELECT TO mirqah_maintenance USING (true);
CREATE POLICY chunk_embeddings_maintenance_upd  ON chunk_embeddings FOR UPDATE TO mirqah_maintenance USING (true) WITH CHECK (is_indexed = false);

CREATE POLICY user_ai_providers_app_all        ON user_ai_providers FOR ALL    TO mirqah_app      USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY user_ai_providers_metering_sel   ON user_ai_providers FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY user_ai_providers_migrator_sel   ON user_ai_providers FOR SELECT TO mirqah_migrator USING (true);
CREATE POLICY user_ai_providers_migrator_ins   ON user_ai_providers FOR INSERT TO mirqah_migrator WITH CHECK (true);

CREATE POLICY ai_usage_quotas_app_select       ON ai_usage_quotas   FOR SELECT TO mirqah_app      USING (owner_id = app_current_user_id());
CREATE POLICY ai_usage_quotas_metering_select  ON ai_usage_quotas   FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY ai_usage_quotas_metering_update  ON ai_usage_quotas   FOR UPDATE TO mirqah_metering USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_usage_quotas_migrator_select  ON ai_usage_quotas   FOR SELECT TO mirqah_migrator USING (true);
CREATE POLICY ai_usage_quotas_migrator_insert  ON ai_usage_quotas   FOR INSERT TO mirqah_migrator WITH CHECK (true);
CREATE POLICY ai_usage_quotas_migrator_update  ON ai_usage_quotas   FOR UPDATE TO mirqah_migrator USING (true) WITH CHECK (true);

CREATE POLICY ai_operations_app_select       ON ai_operations FOR SELECT TO mirqah_app      USING (owner_id = app_current_user_id());
CREATE POLICY ai_operations_metering_select  ON ai_operations FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY ai_operations_metering_insert  ON ai_operations FOR INSERT TO mirqah_metering WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_operations_metering_update  ON ai_operations FOR UPDATE TO mirqah_metering USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_operations_migrator_select  ON ai_operations FOR SELECT TO mirqah_migrator USING (owner_id = app_current_user_id());
CREATE POLICY ai_operations_migrator_update  ON ai_operations FOR UPDATE TO mirqah_migrator USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());

CREATE POLICY ai_attempts_app_select         ON ai_operation_attempts FOR SELECT TO mirqah_app      USING (owner_id = app_current_user_id());
CREATE POLICY ai_attempts_metering_select    ON ai_operation_attempts FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY ai_attempts_metering_insert    ON ai_operation_attempts FOR INSERT TO mirqah_metering WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_attempts_metering_update    ON ai_operation_attempts FOR UPDATE TO mirqah_metering USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_attempts_migrator_select    ON ai_operation_attempts FOR SELECT TO mirqah_migrator USING (owner_id = app_current_user_id());

CREATE POLICY ai_reservations_app_select     ON ai_quota_reservations FOR SELECT TO mirqah_app      USING (owner_id = app_current_user_id());
CREATE POLICY ai_reservations_metering_sel   ON ai_quota_reservations FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY ai_reservations_metering_ins   ON ai_quota_reservations FOR INSERT TO mirqah_metering WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_reservations_metering_upd   ON ai_quota_reservations FOR UPDATE TO mirqah_metering USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());
CREATE POLICY ai_reservations_migrator_sel   ON ai_quota_reservations FOR SELECT TO mirqah_migrator USING (owner_id = app_current_user_id());
CREATE POLICY ai_reservations_migrator_upd   ON ai_quota_reservations FOR UPDATE TO mirqah_migrator USING (owner_id = app_current_user_id()) WITH CHECK (owner_id = app_current_user_id());

CREATE POLICY ai_usage_logs_app_select       ON ai_usage_logs FOR SELECT TO mirqah_app      USING (owner_id = app_current_user_id());
CREATE POLICY ai_usage_logs_metering_select  ON ai_usage_logs FOR SELECT TO mirqah_metering USING (owner_id = app_current_user_id());
CREATE POLICY ai_usage_logs_metering_insert  ON ai_usage_logs FOR INSERT TO mirqah_metering WITH CHECK (owner_id = app_current_user_id());

CREATE POLICY users_migrator_auth_select     ON users         FOR SELECT TO mirqah_migrator USING (true);

CREATE OR REPLACE FUNCTION auth_find_user_by_email(p_email TEXT)
RETURNS TABLE (
  out_id               UUID,
  out_auth_provider    TEXT,
  out_auth_subject     TEXT,
  out_email            TEXT,
  out_password_hash    TEXT,
  out_display_name     TEXT,
  out_preferred_locale TEXT,
  out_preferred_theme  TEXT,
  out_created_at       TIMESTAMPTZ,
  out_updated_at       TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT
    u.id,
    u.auth_provider,
    u.auth_subject,
    u.email,
    u.password_hash,
    u.display_name,
    u.preferred_locale,
    u.preferred_theme,
    u.created_at,
    u.updated_at
  FROM users u
  WHERE lower(u.email) = lower(trim(p_email))
  LIMIT 1;
$$;

REVOKE ALL ON FUNCTION auth_find_user_by_email(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth_find_user_by_email(TEXT) TO mirqah_app;

