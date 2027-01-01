ALTER TABLE "financial_goals" ALTER COLUMN "allocated_amount" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "financial_goals" ALTER COLUMN "allocated_amount" TYPE text USING "allocated_amount"::text;--> statement-breakpoint
UPDATE "financial_goals" SET "allocated_amount" = '0' WHERE "allocated_amount" IS NULL;--> statement-breakpoint
ALTER TABLE "financial_goals" ALTER COLUMN "allocated_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "financial_goals" ALTER COLUMN "allocated_amount" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "account_balance" TYPE text USING "account_balance"::text;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "allocated_amount" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "allocated_amount" TYPE text USING "allocated_amount"::text;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "allocated_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "desired_amount" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "desired_amount" TYPE text USING "desired_amount"::text;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "desired_amount" SET DEFAULT '0';--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "percentage" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "percentage" TYPE text USING "percentage"::text;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "percentage" SET DEFAULT '100';--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "remaining_on_account" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "remaining_on_account" TYPE text USING "remaining_on_account"::text;--> statement-breakpoint
ALTER TABLE "goal_allocation_history" ALTER COLUMN "remaining_on_account" SET DEFAULT '0';
