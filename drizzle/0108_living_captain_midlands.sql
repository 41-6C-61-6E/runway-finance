ALTER TABLE "transactions" ADD COLUMN "date_overridden" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "transactions" ADD COLUMN "accounting_month" text;--> statement-breakpoint
ALTER TABLE "recurring_transactions" ADD COLUMN "align_monthly_billing" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "transactions_user_accounting_month_idx" ON "transactions" USING btree ("user_id","accounting_month");