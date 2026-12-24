ALTER TABLE "dividends" ADD COLUMN "fx_rate" numeric(24, 8);--> statement-breakpoint
ALTER TABLE "dividends" ADD COLUMN "income_tax_jpy" numeric(24, 8);--> statement-breakpoint
ALTER TABLE "dividends" ADD COLUMN "local_tax_jpy" numeric(24, 8);