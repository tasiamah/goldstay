-- An explicit Start Date for a management agreement.
--
-- The contract has always printed one, derived at render time from
-- sentAt ?? generatedAt — i.e. whenever we happened to generate it.
-- Landlords ask to start on a particular date ("19 Jan"), and there
-- was nowhere to record that.
--
-- Nullable with no default and no backfill, deliberately. Null keeps
-- the existing fallback, so every row already on file renders exactly
-- as it did before this column existed and no executed contract
-- changes meaning on deploy.

ALTER TABLE "ManagementAgreement" ADD COLUMN "startsOn" TIMESTAMP(3);
