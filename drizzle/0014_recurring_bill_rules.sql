-- 0014: Recurring Bill Rules & Override Precedence for 12-Month Cash-Flow Forecasting

CREATE TABLE IF NOT EXISTS "ft_recurring_bill_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"merchant_key" text NOT NULL UNIQUE,
	"display_name" text NOT NULL,
	"status" text NOT NULL DEFAULT 'active' CHECK ("status" IN ('active', 'ignored', 'lapsed')),
	"cadence" text CHECK ("cadence" IS NULL OR "cadence" IN ('weekly', 'fortnightly', 'four_weekly', 'monthly', 'quarterly', 'annual')),
	"amount_pence" integer CHECK ("amount_pence" IS NULL OR "amount_pence" >= 0),
	"due_day" integer CHECK ("due_day" IS NULL OR ("due_day" >= 1 AND "due_day" <= 31)),
	"anchor_date" date,
	"category" text,
	"flow_type" text NOT NULL DEFAULT 'Operating Expense',
	"is_fixed" boolean NOT NULL DEFAULT true,
	"notes" text NOT NULL DEFAULT '',
	"updated_by_user_id" text REFERENCES "user"("id") ON DELETE SET NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ft_recurring_bill_rules_status_idx" ON "ft_recurring_bill_rules" ("status");
