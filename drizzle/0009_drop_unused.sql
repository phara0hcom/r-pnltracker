ALTER TABLE "exit_feed_deliveries" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "exit_feed_deliveries" CASCADE;--> statement-breakpoint
DROP INDEX "cash_user_date_idx";--> statement-breakpoint
DROP INDEX "notes_user_date_idx";--> statement-breakpoint
DROP INDEX "snapshot_user_asof_idx";--> statement-breakpoint
DROP INDEX "price_cache_fetched_idx";--> statement-breakpoint
DROP INDEX "trades_user_settle_date_idx";--> statement-breakpoint
DROP TYPE "public"."feed_delivery_outcome";