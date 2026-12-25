ALTER TABLE "dividends" ADD COLUMN "foreign_tax_jpy" numeric(24, 8);--> statement-breakpoint
ALTER TABLE "dividends" ADD COLUMN "is_stated" boolean DEFAULT false NOT NULL;