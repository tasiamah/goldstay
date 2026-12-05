-- The Airbnb listing name is the only thing the earnings export uses
-- to say which property a row of money belongs to.
ALTER TABLE "Property" ADD COLUMN "airbnbListingName" TEXT;

CREATE UNIQUE INDEX "Property_airbnbListingName_key" ON "Property"("airbnbListingName");
