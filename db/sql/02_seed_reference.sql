-- Mirqah (مِرقاة) Phase 1 — Reference Data Seed (embedding_profiles + ai_model_pricing)
-- Execute as mirqah_migrator AFTER 01_schema_and_policies.sql

INSERT INTO embedding_profiles (provider, model_id, model_version, dimensions, status, is_default_search, activated_at)
VALUES ('gemini', 'gemini-embedding-2', 'default', 768, 'active', true, now())
ON CONFLICT (provider, model_id, model_version, dimensions) DO NOTHING;

INSERT INTO ai_model_pricing (
  provider, api_surface, model_id, model_version, service_tier,
  input_text_per_1m_usd, output_text_per_1m_usd, cached_input_per_1m_usd,
  input_audio_per_1m_usd, input_image_per_1m_usd, input_video_per_1m_usd,
  effective_from, official_source_url
)
VALUES
  ('gemini', 'generateContent', 'gemini-4-hydrogen', 'default', 'free_tier',
   0, 0, 0, 0, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'generateContent', 'gemini-4-hydrogen', 'default', 'standard',
   0.30, 2.50, 0.03, 1.00, 0.30, 0.30,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'generateContent', 'gemini-3.5-flash-lite', 'default', 'free_tier',
   0, 0, 0, 0, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'generateContent', 'gemini-3.5-flash-lite', 'default', 'standard',
   0.10, 0.40, 0.01, 0.30, 0.10, 0.10,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'embedContent', 'gemini-embedding-2', 'default', 'free_tier',
   0, 0, 0, 0, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'embedContent', 'gemini-embedding-2', 'default', 'standard',
   0.15, 0, 0, 0, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'generateContent', 'gemini-3.5-transcribe', 'default', 'free_tier',
   0, 0, 0, 0, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing'),
  ('gemini', 'generateContent', 'gemini-3.5-transcribe', 'default', 'standard',
   0.30, 1.00, 0, 0.30, 0, 0,
   '2026-01-01T00:00:00Z', 'https://ai.google.dev/gemini-api/docs/pricing')
ON CONFLICT DO NOTHING;
