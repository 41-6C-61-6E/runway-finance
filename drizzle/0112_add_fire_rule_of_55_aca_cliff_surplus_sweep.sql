ALTER TABLE "plan_accounts" ADD COLUMN "rule_of_55_eligible" boolean;--> statement-breakpoint
ALTER TABLE "plan_settings" ADD COLUMN "enforce_aca_cliff" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_settings" ADD COLUMN "sweep_accumulation_surplus" boolean DEFAULT false NOT NULL;