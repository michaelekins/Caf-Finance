-- 0016: Till PLU Ingestion Engine, Demand Links & Inventory Onboarding
-- Idempotent expand-only migration matching 0001-0015 conventions.

CREATE TABLE IF NOT EXISTS "till_plu_mappings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"raw_plu_name" text NOT NULL,
	"normalized_plu_name" text NOT NULL,
	"match_mode" text NOT NULL DEFAULT 'exact' CHECK ("match_mode" IN ('exact', 'contains')),
	"category_key" text NOT NULL CHECK ("category_key" IN ('coffee_dairy', 'coffee_alt_milk', 'coffee_black', 'tea_soft', 'pastries_bakery', 'hot_kitchen', 'retail_packaged', 'ignore')),
	"milk_multiplier" numeric(5, 2) NOT NULL DEFAULT '1.00' CHECK ("milk_multiplier" >= 0),
	"is_auto_matched" boolean NOT NULL DEFAULT false,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "till_plu_mappings_branch_plu_uidx" UNIQUE("branch_id", "normalized_plu_name")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_plu_mappings_branch_cat_idx"
	ON "till_plu_mappings" ("branch_id", "category_key");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "till_import_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"source_type" text NOT NULL DEFAULT 'csv_upload' CHECK ("source_type" IN ('csv_upload', 'cli_script', 'z_report_hook')),
	"filename" text NOT NULL DEFAULT '',
	"file_sha256" text NOT NULL,
	"date_range_start" date,
	"date_range_end" date,
	"rows_processed" integer NOT NULL DEFAULT 0 CHECK ("rows_processed" >= 0),
	"unmapped_plu_count" integer NOT NULL DEFAULT 0 CHECK ("unmapped_plu_count" >= 0),
	"status" text NOT NULL DEFAULT 'completed' CHECK ("status" IN ('completed', 'needs_mapping', 'duplicate_skipped')),
	"imported_by" text REFERENCES "user"("id") ON DELETE set null,
	"imported_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "till_import_runs_branch_sha_uidx" UNIQUE("branch_id", "file_sha256")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_import_runs_branch_date_idx"
	ON "till_import_runs" ("branch_id", "imported_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_import_runs_imported_by_idx"
	ON "till_import_runs" ("imported_by");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "till_raw_plu_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"sale_date" date NOT NULL,
	"raw_plu_name" text NOT NULL,
	"normalized_plu_name" text NOT NULL,
	"units_sold" integer NOT NULL DEFAULT 0 CHECK ("units_sold" >= 0),
	"net_sales_pence" integer NOT NULL DEFAULT 0 CHECK ("net_sales_pence" >= 0),
	"import_run_id" uuid REFERENCES "till_import_runs"("id") ON DELETE set null,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "till_raw_plu_daily_branch_date_plu_uidx" UNIQUE("branch_id", "sale_date", "normalized_plu_name")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_raw_plu_daily_branch_date_idx"
	ON "till_raw_plu_daily" ("branch_id", "sale_date" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_raw_plu_daily_branch_plu_idx"
	ON "till_raw_plu_daily" ("branch_id", "normalized_plu_name");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_raw_plu_daily_run_idx"
	ON "till_raw_plu_daily" ("import_run_id");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "till_unmapped_plus" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"raw_plu_name" text NOT NULL,
	"normalized_plu_name" text NOT NULL,
	"total_units_seen" integer NOT NULL DEFAULT 0 CHECK ("total_units_seen" >= 0),
	"last_seen_date" date,
	"suggested_category_key" text,
	"resolved_at" timestamp,
	CONSTRAINT "till_unmapped_plus_branch_plu_uidx" UNIQUE("branch_id", "normalized_plu_name")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "till_unmapped_plus_branch_open_idx"
	ON "till_unmapped_plus" ("branch_id", "resolved_at", "total_units_seen" DESC);--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "inventory_item_demand_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"branch_id" text NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"item_id" uuid NOT NULL REFERENCES "inventory_items"("id") ON DELETE cascade,
	"category_key" text NOT NULL,
	"benchmark_units_per_100_sales_min" numeric(8, 2) NOT NULL DEFAULT '0' CHECK ("benchmark_units_per_100_sales_min" >= 0),
	"benchmark_units_per_100_sales_max" numeric(8, 2) NOT NULL DEFAULT '0' CHECK ("benchmark_units_per_100_sales_max" >= 0),
	"servings_per_pack" numeric(8, 2) NOT NULL DEFAULT '10' CHECK ("servings_per_pack" > 0),
	CONSTRAINT "inventory_item_demand_links_branch_item_cat_uidx" UNIQUE("branch_id", "item_id", "category_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_item_demand_links_item_idx"
	ON "inventory_item_demand_links" ("item_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inventory_item_demand_links_branch_cat_idx"
	ON "inventory_item_demand_links" ("branch_id", "category_key");--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "branch_inventory_settings" (
	"branch_id" text PRIMARY KEY NOT NULL REFERENCES "branches"("id") ON DELETE cascade,
	"cafe_volume_tier" text NOT NULL DEFAULT 'steady' CHECK ("cafe_volume_tier" IN ('quiet', 'steady', 'busy')),
	"inventory_onboarding_completed_at" timestamp,
	"target_gross_margin_pct" numeric(5, 2) NOT NULL DEFAULT '70.00' CHECK ("target_gross_margin_pct" >= 0 AND "target_gross_margin_pct" <= 100),
	"updated_at" timestamp DEFAULT now() NOT NULL
);
