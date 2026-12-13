ALTER TABLE "net_worth_snapshots" ADD COLUMN "currency" text DEFAULT 'USD' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_settings" ADD COLUMN "enable_roth_conversions" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_settings" ADD COLUMN "roth_conversion_target_ceiling" text DEFAULT '22' NOT NULL;--> statement-breakpoint
ALTER TABLE "plan_settings" ADD COLUMN "avoid_irmaa_cliffs" boolean DEFAULT false NOT NULL;