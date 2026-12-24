ALTER TABLE "dividends" ADD CONSTRAINT "dividends_fx_rate_positive" CHECK ("dividends"."fx_rate" > 0);--> statement-breakpoint
ALTER TABLE "exit_rules" ADD CONSTRAINT "exit_rules_entry_facts_positive" CHECK ("exit_rules"."entry_price" > 0 and "exit_rules"."total_shares" > 0 and "exit_rules"."support_level" > 0 and "exit_rules"."lot_size" > 0);--> statement-breakpoint
ALTER TABLE "fx_rates" ADD CONSTRAINT "fx_rates_rate_positive" CHECK ("fx_rates"."rate" > 0);--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_account_matches_kind" CHECK (("journal_entries"."kind" = 'PAPER') = ("journal_entries"."account_type" is null));--> statement-breakpoint
ALTER TABLE "journal_entries" ADD CONSTRAINT "journal_entries_risk_rating_range" CHECK ("journal_entries"."risk_rating_override" between 1 and 10);--> statement-breakpoint
ALTER TABLE "journal_legs" ADD CONSTRAINT "journal_legs_rating_range" CHECK ("journal_legs"."rating" between 1 and 10);--> statement-breakpoint
ALTER TABLE "journal_legs" ADD CONSTRAINT "journal_legs_fill_positive" CHECK ("journal_legs"."price" > 0 and "journal_legs"."quantity" > 0);--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_mood_range" CHECK ("notes"."mood" between 1 and 5);--> statement-breakpoint
ALTER TABLE "notes" ADD CONSTRAINT "notes_motivation_range" CHECK ("notes"."motivation" between 1 and 5);--> statement-breakpoint
ALTER TABLE "price_cache" ADD CONSTRAINT "price_cache_price_positive" CHECK ("price_cache"."price" > 0);--> statement-breakpoint
ALTER TABLE "price_overrides" ADD CONSTRAINT "price_overrides_price_positive" CHECK ("price_overrides"."price" > 0);--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_quantity_positive" CHECK ("trades"."quantity" > 0);--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_unit_price_not_negative" CHECK ("trades"."unit_price" >= 0);--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_fx_rate_valid" CHECK ("trades"."fx_rate" > 0 and ("trades"."currency" <> 'JPY' or "trades"."fx_rate" = 1));--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_settle_not_before_trade" CHECK ("trades"."settle_date" >= "trades"."trade_date");--> statement-breakpoint
ALTER TABLE "trades" ADD CONSTRAINT "trades_motivation_range" CHECK ("trades"."motivation" between 1 and 5);