-- Owners who arrange their own turnovers are charged nothing for
-- cleaning. Distinct from cleaningFeePerStay = 0, which the cleaning
-- rule reads as "no override" and falls back to the standard rate.
ALTER TABLE "Property" ADD COLUMN "ownCleaner" BOOLEAN NOT NULL DEFAULT false;
