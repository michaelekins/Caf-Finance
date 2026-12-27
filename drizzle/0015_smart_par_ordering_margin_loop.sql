-- 0015: Smart Par Ordering & Margin Leakage Loop
-- Idempotent expand-only migration preserving existing inventory_items & org_suppliers data.

ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "storage_zone" text NOT NULL DEFAULT 'Dry Store';--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "sort_order" integer NOT NULL DEFAULT 0;--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "base_unit" text NOT NULL DEFAULT 'each';--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "pack_size" numeric(10, 3) NOT NULL DEFAULT '1';--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "pack_label" text NOT NULL DEFAULT '1 unit';--> statement-breakpoint
ALTER TABLE "inventory_items" ADD COLUMN IF NOT EXISTS "current_unit_cost_pence" integer NOT NULL DEFAULT 0;--> statement-breakpoint

UPDATE "inventory_items"
SET
	"current_unit_cost_pence" = ROUND(COALESCE("unit_cost_gbp", 0) * 100)::integer,
	"base_unit" = COALESCE(NULLIF("unit_of_measure", ''), 'each')
WHERE "current_unit_cost_pence" = 0 AND "unit_cost_gbp" IS NOT NULL;--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "inventory_items_branch_zone_sort_idx"
	ON "inventory_items" ("branch_id", "storage_zone", "sort_order", "name");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "inventory_par_targets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"item_id" uuid NOT NULL REFERENCES "inventory_items"("id") ON DELETE cascade,
	"window_key" text NOT NULL,
	"window_label" text NOT NULL,
	"target_par_units" numeric(10, 3) NOT NULL DEFAULT '0' CHECK ("target_par_units" >= 0),
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "inventory_par_targets_item_window_uidx" UNIQUE("item_id", "window_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_par_targets_item_idx"
	ON "inventory_par_targets" ("item_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "stock_order_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"supplier_id" uuid NOT NULL REFERENCES "org_suppliers"("id") ON DELETE restrict,
	"window_key" text NOT NULL,
	"window_label" text NOT NULL DEFAULT '',
	"status" text NOT NULL DEFAULT 'draft' CHECK ("status" IN ('draft', 'sent', 'received')),
	"ordered_at" timestamp,
	"received_at" timestamp,
	"notes" text NOT NULL DEFAULT '',
	"total_estimated_pence" integer NOT NULL DEFAULT 0 CHECK ("total_estimated_pence" >= 0),
	"stock_valuation_pence" integer NOT NULL DEFAULT 0 CHECK ("stock_valuation_pence" >= 0),
	"created_by" text REFERENCES "user"("id") ON DELETE set null,
	"created_by_name" text NOT NULL DEFAULT '',
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_sessions_branch_status_idx"
	ON "stock_order_sessions" ("branch_id", "status", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_sessions_branch_supplier_idx"
	ON "stock_order_sessions" ("branch_id", "supplier_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_sessions_supplier_idx"
	ON "stock_order_sessions" ("supplier_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_sessions_created_by_idx"
	ON "stock_order_sessions" ("created_by");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "stock_order_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL REFERENCES "stock_order_sessions"("id") ON DELETE cascade,
	"item_id" uuid NOT NULL REFERENCES "inventory_items"("id") ON DELETE cascade,
	"on_hand_units" numeric(10, 3) NOT NULL DEFAULT '0' CHECK ("on_hand_units" >= 0),
	"target_par_units_snapshot" numeric(10, 3) NOT NULL DEFAULT '0' CHECK ("target_par_units_snapshot" >= 0),
	"pack_size_snapshot" numeric(10, 3) NOT NULL DEFAULT '1' CHECK ("pack_size_snapshot" > 0),
	"suggested_packs" integer NOT NULL DEFAULT 0 CHECK ("suggested_packs" >= 0),
	"ordered_packs" integer NOT NULL DEFAULT 0 CHECK ("ordered_packs" >= 0),
	"unit_cost_pence_snapshot" integer NOT NULL DEFAULT 0 CHECK ("unit_cost_pence_snapshot" >= 0),
	"received_unit_cost_pence" integer CHECK ("received_unit_cost_pence" IS NULL OR "received_unit_cost_pence" >= 0),
	CONSTRAINT "stock_order_lines_session_item_uidx" UNIQUE("session_id", "item_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_lines_session_idx"
	ON "stock_order_lines" ("session_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_order_lines_item_idx"
	ON "stock_order_lines" ("item_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "inventory_price_history" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"item_id" uuid NOT NULL REFERENCES "inventory_items"("id") ON DELETE cascade,
	"supplier_id" uuid REFERENCES "org_suppliers"("id") ON DELETE set null,
	"unit_cost_pence" integer NOT NULL CHECK ("unit_cost_pence" >= 0),
	"previous_cost_pence" integer NOT NULL CHECK ("previous_cost_pence" >= 0),
	"pct_change" numeric(7, 2) NOT NULL,
	"source" text NOT NULL DEFAULT 'manual',
	"recorded_by" text REFERENCES "user"("id") ON DELETE set null,
	"recorded_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_price_history_branch_date_idx"
	ON "inventory_price_history" ("branch_id", "recorded_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_price_history_item_date_idx"
	ON "inventory_price_history" ("item_id", "recorded_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_price_history_supplier_idx"
	ON "inventory_price_history" ("supplier_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "till_category_sales" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"sale_date" date NOT NULL,
	"category_key" text NOT NULL,
	"units_sold" integer NOT NULL DEFAULT 0 CHECK ("units_sold" >= 0),
	"net_sales_pence" integer NOT NULL DEFAULT 0 CHECK ("net_sales_pence" >= 0),
	"source" text NOT NULL DEFAULT 'import',
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "till_category_sales_branch_date_cat_uidx" UNIQUE("branch_id", "sale_date", "category_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_category_sales_branch_date_idx"
	ON "till_category_sales" ("branch_id", "sale_date" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_category_sales_branch_cat_idx"
	ON "till_category_sales" ("branch_id", "category_key", "sale_date" DESC);
