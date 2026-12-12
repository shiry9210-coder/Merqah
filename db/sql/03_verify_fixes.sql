-- Mirqah (مِرقاة) Phase 1 — PostgreSQL 16 Verification Suite (All 7 Rollback-Safe Tests)
-- Execute against a PostgreSQL 16 instance after 00_bootstrap_admin.sql, 01_schema_and_policies.sql, and 02_seed_reference.sql.

-- Test 1: Atomic quota FOR UPDATE by mirqah_metering + auto-provisioned quota + mirqah_app denied UPDATE
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '11111111-1111-4111-8111-111111111111', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('11111111-1111-4111-8111-111111111111', 'firebase', 'test_fix1_sub', 'fix1@example.com');
  SELECT quota_profile, daily_request_limit, enforcement_policy FROM ai_usage_quotas WHERE owner_id = app_current_user_id();
  DO $$
  BEGIN
    UPDATE ai_usage_quotas SET daily_request_limit = 999999 WHERE owner_id = app_current_user_id();
    RAISE EXCEPTION 'FAIL: mirqah_app unexpectedly updated ai_usage_quotas';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'EXPECTED_PASS [1a]: mirqah_app denied UPDATE (SQLSTATE=%)', SQLSTATE;
  END $$;
  RESET ROLE;
  SET LOCAL ROLE mirqah_metering;
  SELECT set_config('app.current_user_id', '11111111-1111-4111-8111-111111111111', true);
  SELECT owner_id, daily_request_limit FROM ai_usage_quotas WHERE owner_id = app_current_user_id() FOR UPDATE;
  DO $$
  BEGIN
    UPDATE ai_usage_quotas SET daily_request_limit = 999999 WHERE owner_id = app_current_user_id();
    RAISE EXCEPTION 'FAIL: mirqah_metering unexpectedly altered daily_request_limit';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'EXPECTED_PASS [1b]: mirqah_metering denied altering limits (SQLSTATE=%)', SQLSTATE;
  END $$;
ROLLBACK;

-- Test 2: promote_backfilling_embedding_profile rejects incomplete backfill and deindexes old profile at 100%
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '22222222-2222-4222-8222-222222222222', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('22222222-2222-4222-8222-222222222222', 'firebase', 'test_fix2_sub', 'fix2@example.com');
  INSERT INTO sources (id, owner_id, title, source_type)
  VALUES ('22222222-0000-4000-8000-000000000001', app_current_user_id(), 'كتاب اختبار التضمين', 'book');
  INSERT INTO source_chunks (id, owner_id, source_id, chunk_index, locator_display, original_text, normalized_text) VALUES
    ('22222222-0000-4000-8000-000000000011', app_current_user_id(), '22222222-0000-4000-8000-000000000001', 0, 'ص 1', 'نص أول', 'نص اول'),
    ('22222222-0000-4000-8000-000000000012', app_current_user_id(), '22222222-0000-4000-8000-000000000001', 1, 'ص 2', 'نص ثان', 'نص ثان');
  RESET ROLE;
  SET LOCAL ROLE mirqah_migrator;
  UPDATE embedding_profiles SET status = 'deprecated', is_default_search = false WHERE status IN ('active','backfilling');
  INSERT INTO embedding_profiles (id, provider, model_id, model_version, dimensions, status, is_default_search) VALUES
    ('22222222-0000-4000-8000-000000000101', 'gemini', 'gemini-embedding-2', 'test_v1', 768,  'active',      true),
    ('22222222-0000-4000-8000-000000000102', 'gemini', 'gemini-embedding-2', 'test_v2', 1536, 'backfilling', false);
  RESET ROLE;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '22222222-2222-4222-8222-222222222222', true);
  INSERT INTO chunk_embeddings (owner_id, source_id, chunk_id, profile_id, dimensions, embedding) VALUES
    (app_current_user_id(), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000011', '22222222-0000-4000-8000-000000000101', 768,  array_fill(0.1::real, ARRAY[768])::vector),
    (app_current_user_id(), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000012', '22222222-0000-4000-8000-000000000101', 768,  array_fill(0.1::real, ARRAY[768])::vector),
    (app_current_user_id(), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000011', '22222222-0000-4000-8000-000000000102', 1536, array_fill(0.2::real, ARRAY[1536])::vector);
  RESET ROLE;
  SET LOCAL ROLE mirqah_migrator;
  DO $$
  BEGIN
    PERFORM * FROM promote_backfilling_embedding_profile('22222222-0000-4000-8000-000000000102');
    RAISE EXCEPTION 'FAIL: promotion unexpectedly succeeded with 1 missing chunk';
  EXCEPTION WHEN check_violation THEN
    RAISE NOTICE 'EXPECTED_PASS [2a]: % (SQLSTATE=%)', SQLERRM, SQLSTATE;
  END $$;
  RESET ROLE;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '22222222-2222-4222-8222-222222222222', true);
  INSERT INTO chunk_embeddings (owner_id, source_id, chunk_id, profile_id, dimensions, embedding)
  VALUES (app_current_user_id(), '22222222-0000-4000-8000-000000000001', '22222222-0000-4000-8000-000000000012', '22222222-0000-4000-8000-000000000102', 1536, array_fill(0.2::real, ARRAY[1536])::vector);
  RESET ROLE;
  SET LOCAL ROLE mirqah_migrator;
  SELECT * FROM promote_backfilling_embedding_profile('22222222-0000-4000-8000-000000000102');
ROLLBACK;

-- Test 3: program_root_id propagation across 4-level academic tree
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '33333333-3333-4333-8333-333333333333', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('33333333-3333-4333-8333-333333333333', 'firebase', 'test_fix3_sub', 'fix3@example.com');
  INSERT INTO academic_nodes (id, owner_id, parent_id, program_root_id, level_type, title) VALUES
    ('33333333-0000-4000-8000-000000000001', app_current_user_id(), NULL,                                   '33333333-0000-4000-8000-000000000001', 'institution', 'البرنامج الأول R1'),
    ('33333333-0000-4000-8000-000000000002', app_current_user_id(), NULL,                                   '33333333-0000-4000-8000-000000000002', 'institution', 'البرنامج الثاني R2'),
    ('33333333-0000-4000-8000-000000000020', app_current_user_id(), '33333333-0000-4000-8000-000000000001', '33333333-0000-4000-8000-000000000001', 'discipline',  'المستوى 2 (N2)'),
    ('33333333-0000-4000-8000-000000000030', app_current_user_id(), '33333333-0000-4000-8000-000000000020', '33333333-0000-4000-8000-000000000001', 'course',      'المستوى 3 (N3)'),
    ('33333333-0000-4000-8000-000000000040', app_current_user_id(), '33333333-0000-4000-8000-000000000030', '33333333-0000-4000-8000-000000000001', 'topic',       'المستوى 4 (N4)');
  UPDATE academic_nodes SET parent_id = '33333333-0000-4000-8000-000000000002' WHERE id = '33333333-0000-4000-8000-000000000020';
  SELECT title, parent_id, program_root_id FROM academic_nodes WHERE id IN ('33333333-0000-4000-8000-000000000020','33333333-0000-4000-8000-000000000030','33333333-0000-4000-8000-000000000040') ORDER BY title;
ROLLBACK;

-- Test 4: Atomic audit_logs via write_audit_log + block direct INSERT & actor spoofing
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '44444444-4444-4444-8444-444444444444', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('44444444-4444-4444-8444-444444444444', 'firebase', 'test_fix4_sub', 'fix4@example.com');
  SELECT write_audit_log('user_session', 'source', '44444444-0000-4000-8000-000000000001', 'create', '{"via":"fn"}'::jsonb) AS audit_id;
  DO $$
  BEGIN
    INSERT INTO audit_logs (owner_id, actor_type, entity_type, entity_id, action) VALUES (app_current_user_id(), 'user_session', 'source', gen_random_uuid(), 'create');
    RAISE EXCEPTION 'FAIL: mirqah_app unexpectedly inserted directly into audit_logs';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'EXPECTED_PASS [4a]: direct INSERT blocked (SQLSTATE=%)', SQLSTATE;
  END $$;
  DO $$
  BEGIN
    PERFORM write_audit_log('admin_reconciliation', 'ai_operation', gen_random_uuid(), 'reconcile_timeout', '{}'::jsonb);
    RAISE EXCEPTION 'FAIL: admin_reconciliation actor_type unexpectedly accepted';
  EXCEPTION WHEN insufficient_privilege THEN
    RAISE NOTICE 'EXPECTED_PASS [4b]: admin_reconciliation spoof blocked (SQLSTATE=%)', SQLSTATE;
  END $$;
ROLLBACK;

-- Test 5: reconcile_uncertain_ai_operation (fixed RETURNS TABLE out_* column names)
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '55555555-5555-4555-8555-555555555555', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('55555555-5555-4555-8555-555555555555', 'firebase', 'test_fix5_sub', 'fix5@example.com');
  RESET ROLE;
  SET LOCAL ROLE mirqah_metering;
  SELECT set_config('app.current_user_id', '55555555-5555-4555-8555-555555555555', true);
  INSERT INTO ai_operations (id, owner_id, logical_key, operation_type, status)
  VALUES ('55555555-0000-4000-8000-000000000001', app_current_user_id(), 'op:test:timeout:1', 'classify', 'needs_reconciliation');
  INSERT INTO ai_operation_attempts (id, owner_id, operation_id, attempt_no, provider, model_id, service_tier, status)
  VALUES ('55555555-0000-4000-8000-000000000002', app_current_user_id(), '55555555-0000-4000-8000-000000000001', 1, 'gemini', 'gemini-3.5-flash-lite', 'free_tier', 'timeout_unknown_outcome');
  INSERT INTO ai_quota_reservations (id, owner_id, operation_id, attempt_id, quota_day_utc, quota_month_utc, reserved_tokens, status, expires_at)
  VALUES ('55555555-0000-4000-8000-000000000003', app_current_user_id(), '55555555-0000-4000-8000-000000000001', '55555555-0000-4000-8000-000000000002', CURRENT_DATE, date_trunc('month', CURRENT_DATE)::date, 4500, 'uncertain_hold', NULL);
  RESET ROLE;
  SET LOCAL ROLE mirqah_migrator;
  SELECT * FROM reconcile_uncertain_ai_operation(
    '55555555-5555-4555-8555-555555555555',
    '55555555-0000-4000-8000-000000000001',
    'reconciled_consumed',
    'ops_admin@mirqah',
    'Verified billed request in provider logs',
    false
  );
ROLLBACK;

-- Test 6: paused_privacy included in uq_jobs_one_active_per_source
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '66666666-6666-4666-8666-666666666666', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('66666666-6666-4666-8666-666666666666', 'firebase', 'test_fix6_sub', 'fix6@example.com');
  INSERT INTO sources (id, owner_id, title, source_type, privacy_mode)
  VALUES ('66666666-0000-4000-8000-000000000001', app_current_user_id(), 'مخطوط خاص', 'document', 'local_only_no_ai');
  INSERT INTO ingestion_jobs (owner_id, source_id, status)
  VALUES (app_current_user_id(), '66666666-0000-4000-8000-000000000001', 'paused_privacy');
  DO $$
  BEGIN
    INSERT INTO ingestion_jobs (owner_id, source_id, status)
    VALUES (app_current_user_id(), '66666666-0000-4000-8000-000000000001', 'queued');
    RAISE EXCEPTION 'FAIL: duplicate active job allowed alongside paused_privacy';
  EXCEPTION WHEN unique_violation THEN
    RAISE NOTICE 'EXPECTED_PASS [6]: duplicate job rejected by uq_jobs_one_active_per_source (SQLSTATE=%)', SQLSTATE;
  END $$;
ROLLBACK;

-- Test 7: preview_source_deletion_impact + delete_source_with_edge_cleanup
BEGIN;
  SET LOCAL ROLE mirqah_app;
  SELECT set_config('app.current_user_id', '77777777-7777-4777-8777-777777777777', true);
  INSERT INTO users (id, auth_provider, auth_subject, email)
  VALUES ('77777777-7777-4777-8777-777777777777', 'firebase', 'test_fix7_sub', 'fix7@example.com');
  INSERT INTO sources (id, owner_id, title, source_type) VALUES
    ('77777777-0000-4000-8000-000000000001', app_current_user_id(), 'المصدر الأول S1', 'book'),
    ('77777777-0000-4000-8000-000000000002', app_current_user_id(), 'المصدر الثاني S2', 'book');
  INSERT INTO source_chunks (id, owner_id, source_id, chunk_index, locator_display, original_text, normalized_text) VALUES
    ('77777777-0000-4000-8000-000000000011', app_current_user_id(), '77777777-0000-4000-8000-000000000001', 0, 'ص 10', 'دليل من S1', 'دليل من S1'),
    ('77777777-0000-4000-8000-000000000012', app_current_user_id(), '77777777-0000-4000-8000-000000000002', 0, 'ص 20', 'دليل من S2', 'دليل من S2');
  INSERT INTO topics (id, owner_id, canonical_name, slug) VALUES
    ('77777777-0000-4000-8000-000000000101', app_current_user_id(), 'الموضوع 1', 't1'),
    ('77777777-0000-4000-8000-000000000102', app_current_user_id(), 'الموضوع 2', 't2'),
    ('77777777-0000-4000-8000-000000000103', app_current_user_id(), 'الموضوع 3', 't3');
  INSERT INTO topic_edges (id, owner_id, from_topic_id, to_topic_id, relation_type, directionality, rationale) VALUES
    ('77777777-0000-4000-8000-000000000201', app_current_user_id(), '77777777-0000-4000-8000-000000000101', '77777777-0000-4000-8000-000000000102', 'related_topic', 'undirected', 'علاقة بدليل وحيد من S1'),
    ('77777777-0000-4000-8000-000000000202', app_current_user_id(), '77777777-0000-4000-8000-000000000102', '77777777-0000-4000-8000-000000000103', 'related_topic', 'undirected', 'علاقة مشتركة بين S1 و S2');
  INSERT INTO topic_edge_evidence (owner_id, edge_id, source_id, chunk_id) VALUES
    (app_current_user_id(), '77777777-0000-4000-8000-000000000201', '77777777-0000-4000-8000-000000000001', '77777777-0000-4000-8000-000000000011'),
    (app_current_user_id(), '77777777-0000-4000-8000-000000000202', '77777777-0000-4000-8000-000000000001', '77777777-0000-4000-8000-000000000011'),
    (app_current_user_id(), '77777777-0000-4000-8000-000000000202', '77777777-0000-4000-8000-000000000002', '77777777-0000-4000-8000-000000000012');
  SET CONSTRAINTS ALL IMMEDIATE;
  SELECT edge_id, rationale FROM preview_source_deletion_impact('77777777-0000-4000-8000-000000000001');
  SET CONSTRAINTS ALL DEFERRED;
  SELECT * FROM delete_source_with_edge_cleanup('77777777-0000-4000-8000-000000000001');
  SET CONSTRAINTS ALL IMMEDIATE;
ROLLBACK;
