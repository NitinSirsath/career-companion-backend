-- The one thing to know besides the next step, from the detailed read (owner, 30 Nov 2026).
-- Existing rows: none, as reads before extraction/v12 have no detail.
ALTER TABLE "ai_processing_results" ADD COLUMN "actionDetail" TEXT;
