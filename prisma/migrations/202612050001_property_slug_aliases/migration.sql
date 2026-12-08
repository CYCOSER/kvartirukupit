CREATE TABLE "PropertySlugAlias" (
    "slug" TEXT NOT NULL,
    "propertyId" TEXT NOT NULL,
    CONSTRAINT "PropertySlugAlias_pkey" PRIMARY KEY ("slug")
);

CREATE INDEX "PropertySlugAlias_propertyId_idx" ON "PropertySlugAlias"("propertyId");

ALTER TABLE "PropertySlugAlias" ADD CONSTRAINT "PropertySlugAlias_propertyId_fkey"
    FOREIGN KEY ("propertyId") REFERENCES "Property"("id") ON DELETE CASCADE ON UPDATE CASCADE;
