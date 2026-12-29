# Spill The Beans Portal — Exhaustive Application & User Journey Audit

> **Audit Scope:** Read-only, end-to-end inspection of the entire SvelteKit 3 / Svelte 5 + Drizzle ORM (PostgreSQL) + Better Auth repository (`c:\source\Caf-Finance`).  
> **Audit Date:** 2026-12-29  
> **Purpose:** Establish 100% visibility into every role, database table, route, modal, form action, API endpoint, persistence path, silent failure risk, and dead/experimental feature prior to building the Playwright E2E test suite.

---

## Executive Summary & Scorecard

| Metric | Count | Notes |
| :--- | ---: | :--- |
| **Application Roles** | **3** (+ Anonymous & Till Device) | `admin` (`owner` alias), `manager`, `staff`, plus unauthenticated & machine-to-machine `Bearer stb_till_...` tokens |
| **Permission Resources** | **16** | 9 configurable in `CONFIGURABLE_PERMISSION_GROUPS`; 7 excluded from UI editor |
| **PostgreSQL Tables** | **72** | 71 active, **1 orphaned** (`duty_feedback` has 0 references outside `schema.ts`) |
| **Non-DB Storage Mechanisms** | **6** | Cookies (`stb_branch`, Better Auth), `localStorage` (1 file), Supabase Storage + inline Postgres base64, Service Worker cache, in-memory rate limiters |
| **Page Routes** | **37** | Including 3 print routes, 4 auth routes, 12 finance sub-routes |
| **API Route Handlers** | **21** | Including `/api/export/[resource]` covering 15 exportable datasets |
| **Total User Journeys Audited** | **134** | Across 14 feature domains |
| ↳ `VERIFIED_WIRED` | **100** | End-to-end UI → server → DB write → reload fetch verified (some with minor UX caveats noted) |
| ↳ `SUSPECT_PERSISTENCE` | **21** | Silent data loss, tab/state wipes, non-atomic writes, dropped fields, ignored errors, or downstream desync |
| ↳ `PARTIAL / STUB` | **10** | Incomplete UI/backend, unpersisted AI scanners, write-only saved data, or broken inline editors |
| ↳ `ORPHANED / DEAD` | **3** | Unreachable server actions/modals (`?/verifyCompletion`, `?/updateOrderStatus`, `?/updateUser` PermissionEditor) |

### Fridge Temperature Data-Loss Investigation Verdict
Both temperature logging entry points (`/fridge` → `?/logReading` and `/checks` → `?/logColdStorageTask`) are **currently wired end-to-end to PostgreSQL `temp_readings`** via `fridgeStore.logTempReading()` (`src/lib/server/stores/fridge.store.ts`) with no client-side optimistic state that could display unsaved values. **However, 5 subtle bugs remain** that can cause apparent data loss, silent failures, or duplicate compliance records:
1. **Errors hidden behind open modal** (`src/routes/fridge/+page.svelte:510-518`): `form?.error` renders on the main page *behind* `<Dialog.Root>`, so validation/server errors inside Modal 1 (`logReading`) or Modal 2 (`updateUnits`) are invisible while the modal stays open.
2. **Duplicate `corrective_actions` on re-edit** (`src/lib/server/stores/fridge.store.ts:235-255`): `temp_readings` upserts on `temp_readings_slot_uidx`, but `corrective_actions` always performs an unconditional `tx.insert(...)`, creating duplicate corrective actions when editing a Caution/Critical reading.
3. **Server UTC vs UK BST timezone drift** (`src/routes/fridge/+page.server.ts:74-90`, `src/lib/domain/calculations.ts:62-97`): `snapToMondayISO()`, `getTodayDayKey()`, and `initialShift` (`new Date().getHours() < 13`) execute in server timezone (UTC in production), causing default day/week/shift to drift by 1 slot around 23:00–00:00 UTC or 12:00–13:00 BST.
4. **Non-atomic multi-unit writes in `/checks`** (`src/routes/checks/+page.server.ts:299-347`): `?/logColdStorageTask` loops `fridgeStore.logTempReading()` in separate transactions before `checksStore.logCheckCompletion()`, risking partial persistence if a later unit or completion fails, and fails with 403 for users with `checks:log` but without `fridge:log`.
5. **One-shot query param sync** (`src/routes/fridge/+page.svelte:55-64`): `syncedWeekKey` only syncs `initialTab`/`initialDay`/`initialShift` on initial mount.

---

## Phase 1: Complete Surface Area Discovery

### 1.1 User Roles, Permissions & Access Control

#### Roles & Auth States (`src/lib/permissions.ts`, `src/lib/server/db/schema.ts`, `src/hooks.server.ts`)
- **Unauthenticated (Anonymous)**: Can access `/auth/sign-in`, `/auth/sign-up`, `/login`, `/api/auth/*`, `/favicon.ico`, `/_app/*`. All other page routes redirect `303` to `/auth/sign-in`; `/api/*` returns `401` JSON.
- **Machine-to-Machine Till Device (`Bearer stb_till_...` or `TILL_API_TOKEN`)**: Exempt from session auth in `src/hooks.server.ts` for `/api/integrations/till/*` and exact `/api/inventory/till-plu-import` (only when a non-empty Bearer header is present; validated via SHA-256 hash in `till_devices` or `src/lib/server/auth/till-ingest-auth.ts`).
- **`staff` (Rank 1 — "Team Staff", default on `/auth/sign-up`)**:
  - Granted: `fridge: [read, log, export]`, `checks: [read, log]`, `manual: [read, takeQuiz]`, `signoff: [read, submit]`, `rota: [view]`, `branches: [read]`, `settings: [read]`, `andon: [read]`, `procurement: [read, receiveDelivery]`.
  - Denied (`[]`): `wdb`, `finance`, `team`, `auditLog`, `inventory`, `commitments`, `marketIntel`.
- **`manager` (Rank 2 — "Café Manager")**:
  - Granted: `fridge: [read, log, verify, manageUnits, export]`, `checks: [read, log, verify, inspect, manageTemplates]`, `manual: [read, takeQuiz]`, `signoff: [read, submit, verify]`, `rota: [view, manage, export]`, `wdb: [read, edit, reset, export]`, `finance: [wdbAnalytics, export]`, `team: [read, createStaff, editStaff]`, `branches: [read]`, `settings: [read]`, `andon: [read, resolve]`, `inventory: [readQty, count, managePar]`, `procurement: [read, receiveDelivery, verifyInvoice, createOrder, approveOrder, manageCatalogue]`.
  - Denied (`[]`): `auditLog`, `commitments`, `marketIntel`, `inventory: [readCost, manageSuppliers]`, `procurement: [importHistory]`, all other `finance` tabs (unless granted via `customPermissions`, except `bookkeepingPost` and `importBankCsv` which are hard-blocked for non-admins).
- **`admin` (Rank 3 — "Owner / Admin"; `owner` normalises to `admin`)**: Full access to all 16 custom resources and Better Auth `adminAc.statements`.

#### Tenant, Organisation & Branch Boundaries
- **Architecture**: Single-organisation (`organisation_settings` singleton `id = 'default'`), multi-branch (`branches` table keyed by slug, e.g. `battlefield`, `shawlands`).
- **Branch Scoping**:
  - `user.branchAccess === 'all'`: Can switch active branch via `POST /api/branch` (`stb_branch` cookie).
  - `user.branchAccess === '<branchId>'`: Locked to that branch; `resolveActiveBranch()` ignores the `stb_branch` cookie.
  - **Operational tables** (`cold_units`, `temp_readings`, `wdb_*`, `rota_entries`, `check_completions`, `task_issues`, `inventory_*`, `purchase_orders`, `supplier_invoices`, `till_*`) are branch-scoped via `branch_id`.
  - **Company-wide finance & catalogue tables** (`bank_statements`, `bank_transactions`, `journal_*`, `payroll_*`, `company_debts`, `menu_items`, `forecast_*`, `org_suppliers`, `manual_*`) are **not** branch-scoped.

#### Enforcement Layers & Critical Authorisation Gaps
| Layer | File(s) | What Is Enforced | Known Gaps / Mismatches |
| :--- | :--- | :--- | :--- |
| **Request Hook** | `src/hooks.server.ts`, `src/lib/server/auth/session.ts` | Validates Better Auth session + re-checks `user.active && !user.banned` (deletes session if deactivated). Sets `locals.user`, `locals.session`, `locals.activeBranch`. | Does **not** enforce route RBAC (`canAccessRoute()` in `src/lib/permissions.ts` has 0 call sites). |
| **Route Guards** | `src/lib/server/auth/guards.ts` | `requireAuth`, `requireApiAuth`, `requireRole`, `requirePermission`, `requireBranchAccess`, `requireActiveBranch`. | 1. `/import` and `/resources` `load()` only call `requireAuth()` (staff can open empty/unauthorised shells).<br>2. `/api/procurement/*` (all 4) and `/api/wdb/scan-invoice`/`scan-receipt` use `requirePermission` (303 redirect) instead of `requireApiAuth` (401 JSON).<br>3. `/orders` and `/api/procurement/*` hardcode `locals.activeBranch \|\| 'battlefield'` instead of `requireActiveBranch`.<br>4. `/wdb` and `/rota` actions omit `requireActiveBranch`. |
| **Store Layer** | `src/lib/server/stores/*.store.ts` | `assertStoreAccess(actor, { roles, resource, action, branchId })` provides defence-in-depth at the DB boundary. | 1. **Manager `team:editStaff` contradiction**: `canManageTargetUser()` returns `actor.role === 'admin'`, so Managers get 403 on `?/updateContractProfile` despite UI enabling it; conversely, `staff-profile.store.ts` omits `assertCanManageTargetUser()`, letting Managers upload/apply contracts to Admin accounts, and `retryStaffDocumentExtraction` has **no branch check**.<br>2. `POST /api/staff-documents/process-queue` only requires `team:read` and processes jobs globally across all branches.<br>3. `createOrder(markAsSent: true)` sets `status='sent'` and `approvedByUserId` without checking `procurement:approveOrder`.<br>4. `getSuppliersAnalytics` reads `wdb_goods_received` without `wdbAnalytics` or branch scoping.<br>5. `POST /auth/sign-up` allows unauthenticated open self-registration of active `staff` accounts for any branch. |
| **UI Layer** | `AppShell.svelte`, route `+page.svelte` | Conditional rendering based on `data.permissions` / `navPermissions`. | 1. `AppShell.svelte:90` checks `user.role === 'admin' \|\| 'manager'` for the Issues Bell, whereas backend checks `checks:inspect`.<br>2. `financePermissions.canExport` is never checked in any Finance UI (client-side CSV buttons always visible).<br>3. `/resources` renders stock count & add forms even when `canInventory` is false, and renders commitment/intel forms on `read` rather than `manage`.<br>4. `/team` "Add Team Member" button shown on `team:read` (not `team:createStaff`); Manager `<PermissionEditor>` shown but silently discarded by server. |

---

### 1.2 Database & Persistence Layer

#### PostgreSQL Tables (72 Tables in `src/lib/server/db/schema.ts`, `src/lib/server/db/index.ts`)
| Domain | Table Name (SQL) | Key Columns / Unique Constraints | Branch Scope | Status |
| :--- | :--- | :--- | :--- | :--- |
| Auth | `user` | `id` PK, `email` unique, `role`, `branch_access`, `active`, `banned`, `custom_permissions` (jsonb), `scheduling_profile` | `branch_access` | Active |
| Auth | `session` | `id` PK, `token` unique, `user_id` FK, `expires_at`, `impersonated_by` | None | Active |
| Auth | `account` | `id` PK, `(provider_id, account_id)` unique, `user_id` FK, `password` | None | Active |
| Auth | `verification` | `id` PK, `identifier`, `value`, `expires_at` | None | Active |
| Core | `branches` | `id` PK (slug), `name`, `company_name`, `premises`, emergency contacts | Self (PK) | Active |
| Core | `audit_logs` | `id` PK, `occurred_at`, `event_type`, `severity`, `actor_user_id`, `branch`, `detail` | `branch` | Active |
| Core | `organisation_settings` | `id` PK (`'default'`), `org_name`, `currency_*`, `andon_thresholds`, `skill_grade_config`, `default_forecast_levers` | Org-wide | Active |
| H&S / Fridge | `cold_units` | `id` UUID, `(branch_id, unit_slug)` unique, `type`, `target_min/max`, `critical_limit` | `branch_id` FK | Active |
| H&S / Fridge | `temp_readings` | `id` UUID, `(branch_id, week_commencing, day_key, shift, unit_id)` unique, `temp_c`, `status` | `branch_id` FK | Active |
| H&S / Fridge | `corrective_actions` | `id` UUID, `branch_id`, `temp_reading_id`, `unit_id`, `action_taken`, `food_discarded` | `branch_id` FK | Active |
| H&S / Fridge | `weekly_temp_verifications` | `id` UUID, `(branch_id, week_commencing)` unique, `manager_user_id`, `probe_calibrated` | `branch_id` FK | Active |
| H&S / Manual | `manual_sections` | `id` PK, `code` unique, `title`, `pass_mark`, `mandatory_roles` | Org-wide | Active |
| H&S / Manual | `manual_chapters` | `id` PK, `section_id` FK, `specs`, `steps`, `callout` | Org-wide | Active |
| H&S / Manual | `manual_quiz_questions` | `id` UUID, `(section_id, question_index)` unique, `options`, `correct_option_index` | Org-wide | Active |
| H&S / Manual | `quiz_attempts` | `id` UUID, `user_id` FK, `section_id` FK, `score`, `pct`, `passed` | User-scoped | Active |
| H&S / Signoff | `staff_signoffs` | `id` UUID, `(branch_id, staff_name, declared_at)` unique, `verified_at`, `expires_at` | `branch_id` FK | Active |
| WDB & Rota | `wdb_weeks` | `id` UUID, `(branch_id, week_ending)` unique, `gross_sales`, `cash_variance`, `food_gp_pct`, JSONB daily/cat/hourly | `branch_id` FK | Active |
| WDB | `wdb_petty_cash` | `id` UUID, `wdb_week_id` FK, `branch_id`, `cost`, `source_row_hash` unique | `branch_id` FK | Active |
| WDB | `wdb_wastage` | `id` UUID, `wdb_week_id` FK, `product`, `sales_value`, `ops_cost` | Via `wdb_week_id` | Active |
| WDB | `wdb_refunds` | `id` UUID, `wdb_week_id` FK, `receipt_ref`, `value`, `authorised_by` | Via `wdb_week_id` | Active |
| WDB | `wdb_goods_received` | `id` UUID, `(wdb_week_id, supplier, supplier_group)` unique, `deliveries` jsonb, `total_amount` | `branch_id` FK | Active |
| Rota | `rota_entries` | `id` UUID, `(wdb_week_id, staff_name)` unique, `shifts`, `forecast_hrs`, `actual_hrs` | `branch_id` FK | Active |
| Finance | `bank_statements` | `id` UUID, `file_name` unique, `period_start/end`, `prev/new_balance`, `paid_in`, `withdrawn` | Company-wide | Active |
| Finance | `excluded_files` | `id` UUID, `file_name` unique, `account_label`, `reason` | Company-wide | Active |
| Finance | `bank_transactions` | `id` UUID, `external_txn_id` unique, `statement_id`, `txn_date`, `flow_type`, `category`, `supplier` | Company-wide | Active |
| Finance | `chart_of_accounts` | `code` PK, `account_name`, `type`, `normal_balance`, `account_group` | Company-wide | Active |
| Finance | `journal_entries` | `id` UUID, `journal_code` unique, `entry_date`, `source`, `book`, `is_manual` | Company-wide | Active |
| Finance | `journal_lines` | `id` UUID, `(journal_entry_id, line_no)` unique, `account_code` FK, `debit_pence`, `credit_pence` | Company-wide | Active |
| Finance | `verification_checks` | `id` PK, `category`, `name`, `status`, `expected`, `actual`, `variance` | Company-wide | Active |
| Finance | `payroll_runs` | `id` UUID, `(tax_year, period, source_file)` unique, `pay_date`, `gross_pay`, `total_employer_cost` | Company-wide | Active |
| Finance | `payroll_staff_lines` | `id` UUID, `(payroll_run_id, employee_name)` unique, hours & pay columns | Company-wide | Active |
| Finance | `payroll_holiday_balances` | `id` UUID, `(employee_name, tax_year)` unique, `hol_balance_hrs`, `est_liability` | Company-wide | Active |
| Finance | `menu_items` | `id` UUID, `(category, item, variant)` unique, `menu_price_inc_vat`, `est_ingredient_cost` | Company-wide | Active |
| Finance | `company_debts` | `id` UUID, `creditor` unique, `balance`, `monthly_payment`, `apr`, `include_in_forecast` | Company-wide | Active |
| Finance | `forecast_months` | `month` PK, `opening_balance`, `projected_revenue`, `closing_balance` | Company-wide | Active |
| Finance | `forecast_scenarios` | `id` UUID, `name` unique, `model_type`, `config_json`, `overrides_json` | Company-wide | Active |
| Finance | `ft_recurring_bill_rules` | `id` UUID, `merchant_key` unique, `cadence`, `amount_pence`, `status` | Company-wide | Active |
| Finance | `bank_classification_rules` | `id` UUID, `match_pattern`, `direction`, `flow_type`, `category`, `priority` | Company-wide | Active |
| Checks | `check_templates` | `id` UUID, `branch_id` (nullable = org-wide), `title`, `check_type`, `inspection_mode`, `requirement_level` | Nullable `branch_id` | Active |
| Checks | `shift_patterns` | `id` UUID, `branch_id` (nullable), `code`, `start_time`, `end_time`, `days_of_week` | Nullable `branch_id` | Active |
| Checks | `task_assignments` | `id` UUID, `branch_id`, `template_id` FK, `target_type`, `shift_pattern_id`, `assigned_user_id` | `branch_id` FK | Active |
| Checks | `staff_task_skills` | `id` UUID, `(user_id, template_id)` unique, `grade`, `consecutive_clean`, `turns_since_inspection` | User/Template | Active |
| Checks | `check_completions` | `id` UUID, `template_id`, `branch_id`, `check_date`, `status`, `workflow_status`, `inspection_required` | `branch_id` FK | Active |
| Checks | `task_inspections` | `id` UUID, `completion_id` FK, `branch_id`, `verdict`, `grade_before/after` | `branch_id` FK | Active |
| Checks | `task_issues` | `id` UUID, `branch_id`, `template_id`, `completion_id`, `severity`, `status`, `resolution_note` | `branch_id` FK | Active |
| Andon | `andon_resolutions` | `id` UUID, `(signal_id, branch_id, period_key)` unique, `status`, `action_taken`, `snooze_until` | `branch_id` / `'company'` | Active |
| HR Docs | `staff_documents` | `id` UUID, `user_id` FK, `file_data_base64`, `extraction_status`, `extracted_terms` | User-scoped | Active |
| Phase 1 | **`duty_feedback`** | `id` UUID, `branch_id`, `template_id`, `author_user_id`, `feedback_type`, `message`, `status` | `branch_id` FK | **ORPHANED (0 refs)** |
| Resources | `business_commitments` | `id` UUID, `branch_id` (nullable), `category`, `title`, `monthly_cost_gbp`, `renewal_date` | Nullable `branch_id` | Active |
| Resources | `price_observations` | `id` UUID, `source`, `inventory_item_id`, `menu_item_id`, `supplier_id`, `observed_price_gbp` | Indirect | Active |
| Till Sync | `till_devices` | `id` UUID, `branch_id`, `token_hash` unique, `active`, `last_seen_at` | `branch_id` FK | Active |
| P2P | `org_suppliers` | `id` UUID, `name` unique, `supplier_group`, `ordering_channel`, `delivery_days` | Org-wide | Active |
| P2P | `supplier_aliases` | `id` UUID, `supplier_id` FK, `normalized_alias` unique | Org-wide | Active |
| P2P | `supplier_products` | `id` UUID, `supplier_id` FK, `inventory_item_id`, `pack_units`, `last_unit_price_gbp` | Org-wide | Active |
| P2P | `supplier_sku_aliases` | `id` UUID, `(supplier_id, normalized_key)` unique, `supplier_product_id` FK | Org-wide | Active |
| P2P | `purchase_orders` | `id` UUID, `po_number` unique, `branch_id`, `supplier_id`, `status`, `estimated_gross_gbp` | `branch_id` FK | Active |
| P2P | `purchase_order_lines` | `id` UUID, `purchase_order_id` FK, `ordered_qty`, `received_qty`, `unit_price_gbp` | Via PO | Active |
| P2P | `supplier_invoices` | `id` UUID, `branch_id`, `supplier_id`, `status`, `storage_provider`, `file_data_base64`, `posted_to_wdb_at` | `branch_id` FK | Active |
| P2P | `supplier_invoice_lines` | `id` UUID, `invoice_id` FK, `raw_description`, `quantity`, `unit_price_gbp`, `price_delta_pct` | Via invoice | Active |
| P2P | `stock_movements` | `id` UUID, `branch_id`, `inventory_item_id`, `movement_type`, `quantity_delta` | `branch_id` FK | Active |
| Inventory | `inventory_items` | `id` UUID, `(branch_id, name)` unique, `supplier_id`, `current_qty`, `par_level`, `current_unit_cost_pence` | `branch_id` FK | Active |
| Inventory | `inventory_par_targets` | `id` UUID, `(item_id, window_key)` unique, `target_par_units` | Via item | Active |
| Inventory | `stock_order_sessions` | `id` UUID, `branch_id`, `supplier_id`, `window_key`, `status`, `total_estimated_pence` | `branch_id` FK | Active |
| Inventory | `stock_order_lines` | `id` UUID, `(session_id, item_id)` unique, `on_hand_units`, `suggested_packs`, `ordered_packs` | Via session | Active |
| Inventory | `inventory_price_history` | `id` UUID, `branch_id`, `item_id`, `unit_cost_pence`, `previous_cost_pence`, `pct_change` | `branch_id` FK | Active |
| Inventory | `branch_inventory_settings` | `branch_id` PK FK, `cafe_volume_tier`, `inventory_onboarding_completed_at`, `target_gross_margin_pct` | `branch_id` PK | Active |
| Till PLU | `till_category_sales` | `id` UUID, `(branch_id, sale_date, category_key)` unique, `units_sold`, `net_sales_pence` | `branch_id` FK | Active |
| Till PLU | `till_plu_mappings` | `id` UUID, `(branch_id, normalized_plu_name)` unique, `category_key`, `milk_multiplier` | `branch_id` FK | Active |
| Till PLU | `till_import_runs` | `id` UUID, `(branch_id, file_sha256)` unique, `rows_processed`, `unmapped_plu_count` | `branch_id` FK | Active |
| Till PLU | `till_raw_plu_daily` | `id` UUID, `(branch_id, sale_date, normalized_plu_name)` unique, `units_sold`, `net_sales_pence` | `branch_id` FK | Active |
| Till PLU | `till_unmapped_plus` | `id` UUID, `(branch_id, normalized_plu_name)` unique, `total_units_seen`, `resolved_at` | `branch_id` FK | Active |
| Till PLU | `inventory_item_demand_links` | `id` UUID, `(branch_id, item_id, category_key)` unique, `servings_per_pack` | `branch_id` FK | Active |

#### Non-DB Storage Mechanisms
1. **Cookies**: `stb_branch` (non-httpOnly, 90d, `sameSite: 'lax'`) in `src/hooks.server.ts`, `src/routes/api/branch/+server.ts`, `src/routes/auth/*`, `src/routes/branches/+page.server.ts`; Better Auth session cookies via `sveltekitCookies(getRequestEvent)` in `src/lib/server/auth/index.ts`.
2. **`localStorage`**: Exactly 1 location — `src/routes/inventory/_components/WalkAndOrderView.svelte` (`caf_walk_draft:{branch}:{supplier}:{window}` offline count cache).
3. **`sessionStorage`**: None (0 occurrences).
4. **Object Storage & Inline Postgres Base64**:
   - `src/lib/server/invoice-storage.ts`: Supabase Storage (`supplier-invoices` bucket) with fallback to inline base64 in `supplier_invoices.file_data_base64` (≤2.5 MB; larger files silently dropped as `storageProvider: 'none'` if Supabase upload fails).
   - `src/lib/server/stores/staff-profile.store.ts`: HR contracts/documents stored inline as base64 in `staff_documents.file_data_base64` (≤10 MB).
5. **Service Worker Cache**: `static/sw.js` (`stb-ops-pwa-v1`, registered in `src/routes/+layout.svelte:13`), caches manifest + icons, network-first, skips `/api/*` and `/auth/*`.
6. **In-Memory Server State**: Module-scoped rate-limiter `Map`s in `src/routes/api/wdb/scan-zread/+server.ts` and `src/routes/api/integrations/till/z-report/+server.ts` (reset on cold start, non-shared across serverless instances).

---

### 1.3 Complete Route, Modal/Drawer, Form Action & API Inventory

#### Page Routes (37)
| Route | Files | Modals / Drawers / Sub-Views | Form Actions |
| :--- | :--- | :--- | :--- |
| `/` | `src/routes/+page.server.ts`, `+page.svelte` | Role Focus Queue, Andon strip, collapsible Workspace Modules & Reference | None |
| `/auth/sign-in` | `src/routes/auth/sign-in/+page.server.ts`, `+page.svelte` | Sign-in form | `default` |
| `/auth/sign-up` | `src/routes/auth/sign-up/+page.server.ts`, `+page.svelte` | Self-registration form | `default` |
| `/auth/sign-out` | `src/routes/auth/sign-out/+server.ts` | POST handler (called from `AppShell`) | N/A (`POST`) |
| `/login` | `src/routes/login/+page.server.ts` | Legacy 303 redirect to `/auth/sign-in` | None |
| `/fridge` | `src/routes/fridge/+page.server.ts`, `+page.svelte` | 3 tabs (`checkin`, `sheet`, `actions`); Modal 1: Temp & HACCP Principle 5; Modal 2: Customise Cold Units | `?/logReading`, `?/updateUnits`, `?/verifyWeek` |
| `/fridge/print` | `src/routes/fridge/print/+page.server.ts`, `+page.svelte` | Printable A4 landscape EHO log sheet | None |
| `/checks` | `src/routes/checks/+page.server.ts`, `+page.svelte`, `_components/*` | 3 modes (Tasks, Inspect, Manager Setup); Modals: Create Task, Edit Criteria/Guide, Adjust Skill Level, Task Tutorial | 16 actions (`?/logCheck`, `?/logColdStorageTask`, `?/inspectCompletion`, `?/verifyCompletion` [DEAD], template/shift/assignment CRUD, `?/setSkillGrade`, `?/saveGradeConfig`, `?/markTutorialSeen`) |
| `/checks/print` | `src/routes/checks/print/+page.server.ts`, `+page.svelte` | Printable compliance audit report | None |
| `/manual` | `src/routes/manual/+page.server.ts`, `+page.svelte` | 2 tabs (`handbook`, `allergens`) | None |
| `/manual/[sectionId]` | `src/routes/manual/[sectionId]/+page.server.ts`, `+page.svelte` | Section reader + 6-question randomised quiz | `?/submitQuiz` |
| `/training` | `src/routes/training/+page.server.ts`, `+page.svelte` | 3 tabs (`modules`, `certifications`, `reference`) | `?/submitDeclaration`, `?/verifyDeclaration` |
| `/signoff` | `src/routes/signoff/+page.server.ts`, `+page.svelte` | Induction form + printable compliance register | `?/submitSignOff`, `?/verifySignOff` |
| `/resources` | `src/routes/resources/+page.server.ts`, `+page.svelte` | 3 tabs (`stock`, `commitments`, `market`) | `?/updateCount`, `?/addInventoryItem`, `?/addCommitment`, `?/addObservation` |
| `/wdb` | `src/routes/wdb/+page.server.ts`, `+page.svelte`, `_components/*` | 8 tabs (`summary`, `close`, `wbd`, `expenses`, `goods`, `wastage`, `refunds`, `hourly`); Modals: Z-Read Scanner, Confirm Reset Week | 11 actions (`?/saveWbd`, `?/saveHourly`, `?/addPettyCash`, `?/updatePettyCash`, `?/deletePettyCash`, `?/addWastage`, `?/deleteWastage`, `?/addRefund`, `?/deleteRefund`, `?/saveGoods`, `?/resetWeek`) |
| `/inventory` | `src/routes/inventory/+page.server.ts`, `+page.svelte`, `_components/*` | 4 tabs (`walk`, `setup`, `till`, `insights`); Onboarding Wizard; Check-in drawer | 11 actions (`?/loadStarterSet`, `?/saveItem`, `?/toggleItemActive`, `?/reorderItem`, `?/createSupplier`, `?/saveSession`, `?/receiveSession`, `?/completeOnboarding`, `?/loadDemoTillData`, `?/resolveUnmappedPlu`, `?/applyRecommendedPar`) |
| `/orders` | `src/routes/orders/+page.server.ts`, `+page.svelte`, `_components/InvoiceVerifyDialog.svelte` | 4 tabs (`deliveries`, `order_pad`, `dext_import`, `suppliers`); Modal: Invoice Verify Dialog | 6 actions (`?/verifyInvoice`, `?/createOrder`, `?/updateOrderStatus` [DEAD], `?/spotCount`, `?/updateSupplier`, `?/addSupplierAlias`) |
| `/orders/[orderId]/print` | `src/routes/orders/[orderId]/print/+page.server.ts`, `+page.svelte` | Printable A4 Purchase Order | None |
| `/finance` | `src/routes/finance/+layout.server.ts`, `+layout.svelte`, `+page.server.ts` | 12-tab finance shell; redirects to `/finance/pnl` or first allowed tab | None |
| `/finance/pnl` | `src/routes/finance/pnl/+page.server.ts`, `+page.svelte` | `FinancePeriodBar`, `FinanceDrilldownDrawer`, 3 views | None |
| `/finance/wdb` | `src/routes/finance/wdb/+page.server.ts`, `+page.svelte` | Branch/month filters, heatmap, rollups | None |
| `/finance/menu` | `src/routes/finance/menu/+page.server.ts`, `+page.svelte`, `_components/*` | Inline item editor, scatter matrix, repricing simulator | `?/upsertItem`, `?/deleteItem` |
| `/finance/forecast` | `src/routes/finance/forecast/+page.server.ts`, `+page.svelte` | Inline recurring bill editor, ignored bills drawer, levers | `?/saveScenario`, `?/saveRecurringRule`, `?/ignoreRecurringBill`, `?/restoreRecurringBill` |
| `/finance/hypothetical` | `src/routes/finance/hypothetical/+page.server.ts`, `+page.svelte` | 7 presets, opening-hours analyser, sliders | `?/saveHypothetical` |
| `/finance/debt` | `src/routes/finance/debt/+page.server.ts`, `+page.svelte` | Inline creditor editor, 60-month payoff simulator | `?/upsertDebt`, `?/deleteDebt` |
| `/finance/drivers` | `src/routes/finance/drivers/+page.server.ts`, `+page.svelte` | `FinancePeriodBar`, benchmark matrix | None |
| `/finance/payroll` | `src/routes/finance/payroll/+page.server.ts`, `+page.svelte` | Inline Employee Payroll Timeline Inspector | None |
| `/finance/suppliers` | `src/routes/finance/suppliers/+page.server.ts`, `+page.svelte` | `FinancePeriodBar`, Inline Supplier Invoice Timeline | None |
| `/finance/ledger` | `src/routes/finance/ledger/+page.server.ts`, `+page.svelte` | Server-paginated/filtered bank ledger | None |
| `/finance/bookkeeping` | `src/routes/finance/bookkeeping/+page.server.ts`, `+page.svelte` | 5 sub-tabs (`verification`, `tb`, `statements`, `journal`, `manual`), T-Account Inspector | `?/postManualJe` |
| `/finance/audit` | `src/routes/finance/audit/+page.server.ts`, `+page.svelte` | Statement reconciliation, excluded files, CSV import | `?/importCsv` |
| `/import` | `src/routes/import/+page.server.ts`, `+page.svelte` | 4 tabs (`bank`, `daily`, `payroll`, `menu`) | None (uses `/api/*` via `fetch`) |
| `/rota` | `src/routes/rota/+page.server.ts`, `+page.svelte`, `_components/*` | Board & Edit Grid; Modals: Copy Prev Week, Reset Rota, AI Auto-Draft | `?/saveRota`, `?/removeStaffRow`, `?/copyPrevWeek`, `?/resetRota` |
| `/team` | `src/routes/team/+page.server.ts`, `+page.svelte`, `_components/PermissionEditor.svelte` | 3 tabs (`members`, `audit`, `matrix`); Modal 1: Add Member; Modals 2–4 [DEAD] | `?/createUser`, plus `?/updateUser`, `?/toggleActive`, `?/resetPassword`, `?/deleteUser` [ALL 4 DEAD ON `/team`] |
| `/team/[userId]` | `src/routes/team/[userId]/+page.server.ts`, `+page.svelte` | 5 tabs (`overview`, `contract`, `training`, `rota`, `account`); Delete Account modal | `?/uploadDocument`, `?/applyTerms`, `?/retryExtraction`, `?/updateContractProfile`, `?/updateAccount`, `?/resetPassword`, `?/toggleActive`, `?/deleteUser` |
| `/branches` | `src/routes/branches/+page.server.ts`, `+page.svelte` | Modals: Add Branch, Edit Branch, Delete Branch | `?/createBranch`, `?/updateBranch`, `?/deleteBranch` |
| `/settings` | `src/routes/settings/+page.server.ts`, `+page.svelte` | 6 tabs (`branding`, `compliance`, `finance`, `thresholds`, `tills`, `audit`) | 13 actions (branding, compliance, forecast defaults, suppliers, bank rules, Andon thresholds, till devices) |

#### API Endpoints (21)
| Endpoint | Methods | File | Auth / Permission |
| :--- | :--- | :--- | :--- |
| `/api/auth/[...all]` | `GET, POST, PATCH, PUT, DELETE` | `src/routes/api/auth/[...all]/+server.ts` | Better Auth handler |
| `/api/branch` | `POST` | `src/routes/api/branch/+server.ts` | `requireApiAuth` + `canAccessBranch` |
| `/api/andon/resolve` | `POST, DELETE` | `src/routes/api/andon/resolve/+server.ts` | `requireApiAuth` + `andon:resolve` + branch/finance check |
| `/api/issues` | `POST` | `src/routes/api/issues/+server.ts` | `requireApiAuth` + `checks:inspect` + branch check |
| `/api/export/[resource]` | `GET` | `src/routes/api/export/[resource]/+server.ts` | `requireApiAuth` + per-resource perm (15 resources) |
| `/api/wdb/scan-zread` | `POST` | `src/routes/api/wdb/scan-zread/+server.ts` | `requireApiAuth` + `wdb:edit` + rate limit (10/60s) |
| `/api/wdb/scan-invoice` | `POST` | `src/routes/api/wdb/scan-invoice/+server.ts` | `requirePermission('wdb','edit')` (no rate limit) |
| `/api/wdb/scan-receipt` | `POST` | `src/routes/api/wdb/scan-receipt/+server.ts` | `requirePermission('wdb','edit')` (no rate limit) |
| `/api/integrations/till/z-report` | `GET, POST` | `src/routes/api/integrations/till/z-report/+server.ts` | `Bearer stb_till_...` SHA-256 auth + rate limit (POST: 30/60s) |
| `/api/inventory/till-category-sales` | `POST` | `src/routes/api/inventory/till-category-sales/+server.ts` | `requireApiAuth` + `inventory:managePar` |
| `/api/inventory/till-plu-import` | `POST` | `src/routes/api/inventory/till-plu-import/+server.ts` | Branch-pinned Bearer token OR `requireApiAuth` + `inventory:managePar` |
| `/api/procurement/scan-delivery` | `POST` | `src/routes/api/procurement/scan-delivery/+server.ts` | `requirePermission('procurement','receiveDelivery')` |
| `/api/procurement/dext-import` | `POST` | `src/routes/api/procurement/dext-import/+server.ts` | `requirePermission('procurement','importHistory')` |
| `/api/procurement/process-queue` | `POST` | `src/routes/api/procurement/process-queue/+server.ts` | `requirePermission('procurement','importHistory')` |
| `/api/procurement/invoices/[invoiceId]/file` | `GET` | `src/routes/api/procurement/invoices/[invoiceId]/file/+server.ts` | `requirePermission('procurement','read')` |
| `/api/finance/import-statement` | `POST` | `src/routes/api/finance/import-statement/+server.ts` | `requirePermission('finance','importBankCsv')` |
| `/api/finance/import-menu` | `POST` | `src/routes/api/finance/import-menu/+server.ts` | `requirePermission('finance','menu')` |
| `/api/finance/scan-payroll` | `POST` | `src/routes/api/finance/scan-payroll/+server.ts` | `requirePermission('finance','payroll')` |
| `/api/rota/draft` | `POST` | `src/routes/api/rota/draft/+server.ts` | `requirePermission('rota','manage')` |
| `/api/staff-documents/process-queue` | `POST` | `src/routes/api/staff-documents/process-queue/+server.ts` | `requirePermission('team','read')` (under-scoped!) |
| `/api/staff-documents/[documentId]/download` | `GET` | `src/routes/api/staff-documents/[documentId]/download/+server.ts` | `requirePermission('team','read')` + branch check |

#### Navigation Gap in `AppShell.svelte`
- For **`manager`** users, `AppShell.svelte` defines no `subNav` items, leaving `/team`, `/training`, `/checks`, `/fridge`, `/finance/wdb`, and `/import` unlinked in the sidebar/pillar navigation despite managers having default permissions for them (reachable only via `/` collapsed "Workspace Modules" or direct URL).

---

## Phase 2: Exhaustive User Journey & Capability Inventory

> **Legend:**  
> - `VERIFIED_WIRED`: UI submits to server, writes to DB, and re-fetches from DB on reload.  
> - `SUSPECT_PERSISTENCE`: Local state/storage issue, swallowed errors, dropped fields, non-atomic/racy writes, tab/state wipes, or broken read-back/downstream sync.  
> - `PARTIAL / STUB`: UI exists but backend is incomplete/unpersisted, or vice versa.  
> - `ORPHANED / DEAD`: Backend action/modal exists with no reachable UI trigger.

### 2.1 Authentication, Session & Global Shell (9 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **AUTH-01: Sign In** | Anonymous | `/auth/sign-in` (`src/routes/auth/sign-in/+page.svelte`) | Enter email & password → submit form → redirected to `next` or `/`. | `POST /auth/sign-in` → `auth.api.signInEmail()` → `session`, `audit_logs` + `stb_branch` cookie. | `VERIFIED_WIRED` (Caveat: inactive/banned sign-out passes incoming headers without new cookie; mitigated on next request by `resolveSessionFromHeaders`). |
| **AUTH-02: Self Sign-Up** | Anonymous | `/auth/sign-up` (`src/routes/auth/sign-up/+page.svelte`) | Enter name, email, branch, password + confirm → submit → auto-signed-in & redirected to `/`. | `POST /auth/sign-up` → `auth.api.signUpEmail()` → `user` (`staff`, `active:true`), `account`, `session`, `audit_logs` + `stb_branch` cookie. | `VERIFIED_WIRED` (Security flag: open unauthenticated self-registration without invite/approval). |
| **AUTH-03: Sign Out** | All authenticated | `AppShell.svelte` → Sign Out button | Click Sign Out → `POST /auth/sign-out` → redirected to `/auth/sign-in`. | `POST /auth/sign-out` → deletes `session`, deletes `stb_branch` cookie, writes `audit_logs`. | `VERIFIED_WIRED` |
| **AUTH-04: Legacy Login Redirect & Better Auth Catch-All** | Public | `/login`, `/api/auth/[...all]` | Visit `/login?next=...` → 303 redirect to `/auth/sign-in?next=...`. Better Auth endpoints handled at `/api/auth/*`. | Read-only redirect / Better Auth `drizzleAdapter`. | `VERIFIED_WIRED` (`src/lib/auth-client.ts` has 0 call sites). |
| **SHELL-01: Branch Switcher** | Users with `branchAccess === 'all'` | `AppShell.svelte` top/sidebar branch switcher | Click target branch → `POST /api/branch` → `invalidateAll()` reloads all branch-scoped views. | `POST /api/branch` → sets `stb_branch` cookie + writes `branch_switch` to `audit_logs`. | `VERIFIED_WIRED` (Silent failure risk: non-OK responses are ignored with zero error UI). |
| **SHELL-02: Home Dashboard & Role Focus Queue** | All authenticated | `/` (`src/routes/+page.svelte`) | Load `/` → Staff sees mobile 2×2 tap grid + frontline Andon + today's checks; Admin/Manager sees Focus Queue, Smart Par card, collapsible metrics & CookSafe reference. | Read-only aggregation across 16 tables via `+page.server.ts`. | `VERIFIED_WIRED` (Silent swallow: `listInventory` and `getDashboardMarginSummary` use `.catch(() => []/null)`). |
| **SHELL-03: Andon Alerts (Acknowledge / Resolve / Snooze / Reopen)** | View: `andon:read`; Resolve/Reopen: Admin, Manager (`andon:resolve`) | `AndonSignalCard.svelte` on `/` & domain strips | Expand "Add Note / Snooze" → enter note (≥3 chars), pick status & snooze days → submit `POST /api/andon/resolve` → `invalidateAll()`. Click Reopen → `DELETE /api/andon/resolve`. | `andonStore.resolveAndonSignal` / `reopenAndonSignal` → `andon_resolutions`, `audit_logs`. | `VERIFIED_WIRED` (Caveats: `andonResolutions` SELECT catches to `[]`; `reopenSignal()` ignores `!res.ok`). |
| **SHELL-04: Reported Issues Inbox Drawer** | Backend: `checks:inspect` (Admin, Manager); UI Bell: Admin/Manager role check | `AppShell.svelte` bell icon → `IssuesDrawer.svelte` | Open drawer → optionally type resolution note → click Acknowledge or Mark Resolved → `POST /api/issues` → `invalidateAll()`. | `checksStore.updateTaskIssueStatus` → `task_issues`, `audit_logs`. | `VERIFIED_WIRED` (UI/backend permission mismatch on bell visibility; `+layout.server.ts` catches `listOpenTaskIssues` to `[]`). |
| **SHELL-05: Data Exports (15 Resources)** | Per-resource permission | `GET /api/export/[resource]?format=csv\|json` | Click Export link in `/checks`, `/fridge`, `/rota`, `/team`, `/settings`, or `/finance/*` → downloads CSV/JSON attachment. | Read-only queries across stores (`audit-logs`, `team`, `checks`, `wdb-weekly`, `petty-cash`, `menu`, `debt`, `payroll-runs`, `payroll-staff`, `ledger`, `trial-balance`, `journal`, `verification`, `rota`, `fridge-readings`). | `VERIFIED_WIRED` (Caveats: silent row caps e.g. 6,250 ledger / 1,000 audit; no export audit log; `petty-cash` without `?week=` 403s for non-finance `wdb:export` users). |

---

### 2.2 Fridge & Cold Chain Temperature Logging (6 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **FR-01: View Fridge Dashboard & Navigate Weeks** | Admin, Manager, Staff (`fridge:read`) | `/fridge` (`src/routes/fridge/+page.svelte`) | Load `/fridge` (snaps `?week` to Monday) → switch tabs (`checkin`, `sheet`, `actions`) → navigate Prev/Next/Date-picker (`goto`). | Read `cold_units`, `temp_readings`, `corrective_actions`, `weekly_temp_verifications`. | `VERIFIED_WIRED` (Minor: `syncedWeekKey` only syncs `?tab`/`?day`/`?shift` on initial mount). |
| **FR-02: Log or Edit In-Range Temperature Reading** | Admin, Manager, Staff (`fridge:log`) | `/fridge` → Modal 1 (from Check-In card or Sheet cell) | Click unit → enter temp, time, initials → submit `?/logReading` → modal closes on `form?.success` & `load()` re-fetches. | `?/logReading` → `fridgeStore.logTempReading()` → upsert `temp_readings` (`temp_readings_slot_uidx`) + `audit_logs`. | `VERIFIED_WIRED` (Caveats: `form?.error` renders *behind* open modal; server UTC vs BST timezone drift near midnight/13:00). |
| **FR-03: Log or Edit Out-of-Range Temp (HACCP Principle 5)** | Admin, Manager, Staff (`fridge:log`) | `/fridge` → Modal 1 | Enter Caution/Critical temp → mandatory Corrective Action section appears → fill action, recheck temp/time, food discarded → submit `?/logReading`. | `?/logReading` → `fridgeStore.logTempReading()` → upsert `temp_readings` + insert `corrective_actions` + `audit_logs`. | **`SUSPECT_PERSISTENCE`** — `temp_readings` upserts, but `corrective_actions` always runs `tx.insert(...)`; re-editing an existing Caution/Critical reading creates duplicate `corrective_actions` rows. Also errors hidden behind modal. |
| **FR-04: Customise Cold Unit Labels** | Admin, Manager (`fridge:manageUnits`) | `/fridge` → Tools & Export → Modal 2 | Edit `code` & `name` for cold units → submit `?/updateUnits`. | `?/updateUnits` → `fridgeStore.updateColdUnits()` → tx update `cold_units` + `audit_logs`. | `VERIFIED_WIRED` (Caveat: `form?.error` hidden behind open modal). |
| **FR-05: Weekly Manager Verification (HACCP Principle 6)** | Admin, Manager (`fridge:verify`) | `/fridge` → Tab 2 (`Weekly Sheet`) → Sign-Off panel | Tick probe calibrated checkbox, enter notes → submit `?/verifyWeek`. | `?/verifyWeek` → `fridgeStore.verifyFridgeWeek()` → upsert `weekly_temp_verifications` + `audit_logs`. | `VERIFIED_WIRED` |
| **FR-06: Print A4 Landscape EHO Sheet & Export CSV** | Print: `fridge:read`; Export: `fridge:export` | `/fridge/print?week=...`, `/api/export/fridge-readings` | Open print route → `window.print()`; or click Export CSV. | Read-only from `cold_units`, `temp_readings`, `corrective_actions`, `weekly_temp_verifications`. | `VERIFIED_WIRED` |

---

### 2.3 Daily Checks, Inspections & Skills (11 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **CK-01: View Tasks, Filter by Date/Shift & Expand Card** | Admin, Manager, Staff (`checks:read`) | `/checks` (`src/routes/checks/+page.svelte`) | Pick date (`goto`), filter `All`/`My Shift`/shift pattern, click task card to expand (auto-opens tutorial if due). | Read `check_templates`, `check_completions`, `shift_patterns`, `task_assignments`, `staff_task_skills`, `task_inspections`, `rota_entries`, `cold_units`, `temp_readings`. | `VERIFIED_WIRED` |
| **CK-02: Log Standard Task or Resubmit Rework** | Admin, Manager, Staff (`checks:log`) | `/checks` → Expanded task card | Fill pass/fail, numeric, or checklist + notes (+ corrective action if non-pass) → submit `?/logCheck`. | `?/logCheck` → `checksStore.logCheckCompletion()` → `check_completions`, `staff_task_skills`, `task_issues` (if non-pass), `audit_logs`. | `VERIFIED_WIRED` (Caveat: bare `use:enhance` with no submit disabled state → double-tap risk). |
| **CK-03: Log Cold Storage Task (Inline Fridge Temps)** | Admin, Manager, Staff (`checks:log` + `fridge:read/log`) | `/checks` → Expanded `cold_storage` task card | Enter temps for cold units + note/corrective action → submit `?/logColdStorageTask`. | Loops `fridgeStore.logTempReading()` (`temp_readings`, `corrective_actions`) then `checksStore.logCheckCompletion()` (`check_completions`, `staff_task_skills`, `task_issues`, `audit_logs`). | **`SUSPECT_PERSISTENCE`** — Sequential non-atomic transactions across units + completion (mid-loop failure leaves partial fridge writes without check completion); action guards `checks:log` without pre-checking `fridge:log`. |
| **CK-04: Inspect Completion & Spot-Check Exempt Tasks** | Admin, Manager (`checks:inspect`) or Grade 3 Staff | `/checks` → Mode 2 (`Inspect`) (`InspectionQueuePanel.svelte`) | Pass/fail inspection points, add notes, select verdict (`clean`/`notes_minor`/`rework_required`) → submit `?/inspectCompletion` (or 1-click Spot-Check Pass). | `?/inspectCompletion` → `checksStore.inspectCheckCompletion()` → `task_inspections`, `check_completions`, `staff_task_skills`, `audit_logs`. | `VERIFIED_WIRED` (No pending/disabled lock on submit). |
| **CK-05: Legacy Verify Completion** | Admin, Manager (`checks:verify`) | Removed (Batch 4) | Pruned dead server action `?/verifyCompletion` and `checksStore.verifyCheckCompletion`. | N/A | **`RESOLVED (PRUNED)`** — Removed in Batch 4. |
| **CK-06: Manage Task Templates (CRUD)** | Admin, Manager (`checks:manageTemplates`) | `/checks` → Mode 3 (`TaskManagePanel.svelte`) → Tasks tab | Create via modal (`?/createTemplate`), Edit Criteria/Guide (`?/updateTemplate`), Toggle (`?/toggleTemplate`), Delete (`?/deleteTemplate`). | `check_templates`, `audit_logs`. | `VERIFIED_WIRED` (Caveat: Edit modal closes unconditionally on submit even on `fail()`, discarding unsaved edits). |
| **CK-07: Manage Shift Patterns (CRUD)** | Admin, Manager (`checks:manageTemplates`) | `/checks` → Manager Setup → Shifts tab | Create (`?/createShiftPattern`), Toggle (`?/toggleShiftPattern`), Delete (`?/deleteShiftPattern`). | `shift_patterns`, `audit_logs`. | `VERIFIED_WIRED` |
| **CK-08: Manage Task Assignments (CRUD)** | Admin, Manager (`checks:manageTemplates`) | `/checks` → Manager Setup → Assignments tab | Assign template to shift/role/user (`?/createAssignment`), Pause/Resume (`?/toggleAssignment`), Delete (`?/deleteAssignment`). | `task_assignments`, `audit_logs`. | `VERIFIED_WIRED` |
| **CK-09: View Skills, Override Grades & Inspection Schedule** | View own: `checks:read`; Override/Config: `checks:manageTemplates` | `/checks` → `My Skills` or Manager Setup (`SkillsMatrixPanel.svelte`) | Override staff grade (`?/setSkillGrade`) or save/reset skip-lot cadences (`?/saveGradeConfig`). | `staff_task_skills`, `organisation_settings.skillGradeConfig`, `audit_logs`. | `VERIFIED_WIRED` (Caveat: Override modal closes unconditionally even on `fail()`). |
| **CK-10: Dismiss / Mark Task Tutorial Seen** | All (`checks:read`) | `TaskTutorialModal.svelte` → Close / Skip / Finish | Click dismiss → `fetch('?/markTutorialSeen')` → updates timestamp in DB. | `?/markTutorialSeen` → `staff_task_skills.lastTutorialSeenAt` / `lastInspectionTutorialSeenAt`. | **`PARTIAL / STUB`** — DB write succeeds, but `catch {}` swallows errors and omits `invalidateAll()`, so `data.mySkills` stays stale until reload and reopening the task re-triggers the tutorial. |
| **CK-11: Audit History, Print Report & Export CSV** | All (`checks:read`) | `/checks` → History → `/checks/print`, `/api/export/checks` | Filter by template/date range → print (`window.print()`) or download CSV. | Read-only from `check_completions`, `task_inspections`, `task_issues`, `check_templates`. | `VERIFIED_WIRED` |

---

### 2.4 Handbook, Training & Induction Sign-Off (9 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **MN-01: Browse Handbook, Search/Filter & Allergens Ref** | Admin, Manager, Staff (`manual:read`) | `/manual` (`src/routes/manual/+page.svelte`) | Search sections, filter All/Passed/Remaining, switch to Allergens & Quick Ref tab. | Read `manual_sections`, `manual_chapters`, `manual_quiz_questions`, `quiz_attempts`, `branches`. | `VERIFIED_WIRED` (Minor: `tabSynced` only syncs `?tab` on mount). |
| **MN-02: Read Section Chapters & Print Section** | Admin, Manager, Staff (`manual:read`) | `/manual/[sectionId]` | Navigate chapters, Prev/Next section, or `window.print()`. | Read `manual_sections`, `manual_chapters`, `quiz_attempts`. | `VERIFIED_WIRED` |
| **MN-03: Take & Retake 6-Question Knowledge Check Quiz** | Admin, Manager, Staff (`manual:takeQuiz`) | `/manual/[sectionId]#knowledge-check` | Select answers for 6 random questions → submit `?/submitQuiz` → view per-question review → "Retake" calls `invalidateAll()`. | `?/submitQuiz` → `hsStore.submitQuizAttempt()` → `quiz_attempts`, `audit_logs`. | `VERIFIED_WIRED` (Validation gap: server does not enforce `answers.length === 6` or unique `questionId`s — crafted 1-answer POST can pass at 100%). |
| **TR-01: Training Hub — Browse Policies & Launch Quiz** | Users with `manual:read` | `/training?tab=modules` | Search/filter modules → click card → navigates to `/manual/[sectionId]`. | Read `manual_sections`, `quiz_attempts`. | `VERIFIED_WIRED` |
| **TR-02: Training Hub — Submit Certification Declaration** | Admin, Manager, Staff (`signoff:submit`) | `/training?tab=certifications` | Confirm name, role, tick declaration → submit `?/submitDeclaration`. | `?/submitDeclaration` → `hsStore.submitSignoff()` → `staff_signoffs`, `audit_logs`. | `VERIFIED_WIRED` |
| **TR-03: Training Hub — Filter & Manager-Verify Certifications** | View: `signoff:read`; Verify: Admin, Manager (`signoff:verify`) | `/training?tab=certifications` | Filter by status (`valid`/`expiring_soon`/`expired`/`pending`) → click Verify → `?/verifyDeclaration`. | `?/verifyDeclaration` → `hsStore.verifySignoff()` → `staff_signoffs`, `audit_logs`. | `VERIFIED_WIRED` (Bare `use:enhance` without pending state). |
| **TR-04: Training Hub — Safety & Allergen Reference** | `manual:read` or `signoff:read` | `/training?tab=reference` | View branch emergency contacts & 14 statutory allergens. | Read `branches`. | `VERIFIED_WIRED` |
| **SO-01: Induction Sign-Off — Submit Staff Sign-Off** | Admin, Manager, Staff (`signoff:submit`) | `/signoff` (`src/routes/signoff/+page.svelte`) | Fill name/role, tick mandatory agreement → submit `?/submitSignOff`. | `?/submitSignOff` → `hsStore.submitSignoff()` → `staff_signoffs`, `audit_logs`. | `VERIFIED_WIRED` (Minor: hardcodes `/10` quiz denominator even with 11 handbook sections). |
| **SO-02: Induction Sign-Off — Filter, Verify & Print Register** | View/Print: `signoff:read`; Verify: `signoff:verify` | `/signoff` | Filter by name/status → click Verify (`?/verifySignOff`) or Print Compliance Register (`window.print()`). | `?/verifySignOff` → `hsStore.verifySignoff()` → `staff_signoffs`, `audit_logs`. | `VERIFIED_WIRED` |

---

### 2.5 Resources: Stock Holdings, Leases & Market Intel (4 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **RS-01: View Stock Holdings & Update Quick Count** | Admin, Manager (`inventory:readQty`/`count`) | `/resources` → Stock & Holdings tab (`src/routes/resources/+page.svelte`) | Edit numeric stock count → click Save → `?/updateCount`. | `?/updateCount` → `resourcesStore.updateStockCount()` → `inventory_items`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Declared `form` prop with error/success banners, removed silent `.catch(() => [])` in `load()`, and gated forms on `inventory:count` / `inventory:readQty`. |
| **RS-02: Add Stock Item via Resources** | Admin, Manager (`inventory:managePar`) | `/resources` → Stock & Holdings → bottom form | Enter name, category, parLevel, reorderPoint, optional unitCostGbp → submit `?/addInventoryItem`. | `?/addInventoryItem` → `resourcesStore.createInventoryItem()` → `inventory_items`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Feedback banner wired, form gated on `inventory:managePar`, actions wrapped with error handling. |
| **RS-03: View & Add Leases / Business Commitments** | Admin (`commitments:read/manage`) | `/resources` → Leases & Commitments tab | Enter title, counterparty, category, monthlyCostGbp, renewalDate → submit `?/addCommitment`. | `?/addCommitment` → `resourcesStore.createCommitment()` → `business_commitments`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Feedback banner wired, form gated on `commitments:manage`. |
| **RS-04: View & Log Price / Market Intel Observations** | Admin (`marketIntel:read/manage`) | `/resources` → Price & Market Intel tab | Select source, enter entityName, itemLabel, observedPriceGbp → submit `?/addObservation`. | `?/addObservation` → `resourcesStore.recordPriceObservation()` → `price_observations`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Feedback banner wired, form gated on `marketIntel:manage`. |

---

### 2.6 Weekly Day Book (WDB) & Till Integration (17 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **WDB-01: View WDB Week Review & Charts** | Admin, Manager (`wdb:read`) | `/wdb` (`WdbSummaryTab.svelte`) | Open `/wdb` → view Andon strip, ContextStatBar, 2 SVG charts, Mon–Sun rollup table. | Read `wdb_weeks` + child tables (`getWdbWeekDetail` has side-effect: inserts empty `wdb_weeks` row on GET if missing). | `VERIFIED_WIRED` |
| **WDB-02: Week Navigation & Historical Selection** | Admin, Manager (`wdb:read`) | `/wdb` week bar | Click Prev/Next/This Week, pick date, or select from Saved Weeks dropdown → `goto('/wdb?week=...&tab=...')`. | URL navigation → `load()` → `getWdbWeekDetail`. | **`SUSPECT_PERSISTENCE`** — No unsaved-changes guard (silently discards unsaved matrix edits); browsing empty weeks silently inserts blank `wdb_weeks` rows. |
| **WDB-03: Close Day — Manual Till & Cash Entry** | Admin, Manager (`wdb:edit`) | `/wdb?tab=close` (`WdbDailyCloseTab.svelte`) | Pick Mon–Sun day → enter VAT/Non-VAT sales, vouchers, discounts, card, cash banked → click Save → submits `?/saveWbd`. | `?/saveWbd` → `wdbStore.saveWdbDailyFigures` + `saveWdbCategorySales` → `wdb_weeks` + rollups. | **`SUSPECT_PERSISTENCE`** — Persists to DB, **but** if user clicked tab without `?tab=close` in URL, `updatedAt` `$effect` resets `activeTab` back to `summary`; submitting Quick Petty Cash before saving till figures silently wipes unsaved till edits. |
| **WDB-04: Close Day — Z-Read Vision Scan & Apply** | Admin, Manager (`wdb:edit`) | `Close Day` → `ZReadScannerDialog.svelte` | Upload/drop image/PDF (≤5 MB) or camera capture → `POST /api/wdb/scan-zread` → verify 6 checkboxes → Apply → click Save. | Stateless Gemini OCR → local state → `?/saveWbd` → `wdb_weeks`. | `VERIFIED_WIRED` (Caveats: Apply does not persist until Save clicked; `FileReader.onerror` unhandled rejection). |
| **WDB-05: Close Day — Quick Petty Cash Add** | Admin, Manager (`wdb:edit`) | `Close Day` → Step 2A inline form | Enter description, category, Food/Non-Food, cost → submit `?/addPettyCash`. | `?/addPettyCash` → `wdb_petty_cash` + `wdb_weeks` rollups. | **`SUSPECT_PERSISTENCE`** — Persists receipt, **but** triggers `updatedAt` `$effect` which wipes any unsaved Step 1 till/cash edits and jumps back to `summary` tab. |
| **WDB-06: Full Weekly Sheet — Sales, Cash & 21 Categories** | Admin, Manager (`wdb:edit`) | `/wdb` → `Sales & Cash Sheet` (`WdbMainTab.svelte`) | Edit Mon–Sun matrix, 21 categories & Other Till Info → click Save → submits `?/saveWbd`. | `?/saveWbd` → 2 separate updates to `wdb_weeks` (non-atomic) + rollups. | **`SUSPECT_PERSISTENCE`** — Non-atomic 2-step save + jumps back to `summary` tab on save if URL lacks `?tab=wbd`. |
| **WDB-07: Edit "Completed By" Header Field** | Admin, Manager (`wdb:edit`) | `/wdb` hero header | Edit manager name in `Completed By` → click Save on active tab. | Only submitted in `wbdFormEl` (`?/saveWbd`). | **`PARTIAL / STUB`** — Saving on `hourly`, `goods`, `expenses`, `wastage`, or `refunds` does NOT submit `completedBy` and wipes the edited value back to DB value. |
| **WDB-08: Hourly Sales & Daily Forecast Save** | Admin, Manager (`wdb:edit`) | `/wdb` → `Hourly Sales` (`WdbHourlyTab.svelte`) | Edit 17 time bands × 7 days + Daily Forecast → click Save → submits `?/saveHourly`. | `?/saveHourly` → merges `forecastSales` into `dailyFigures` + saves `hourlySales` on `wdb_weeks`. | **`SUSPECT_PERSISTENCE`** — Non-atomic 2-step save; jumps back to `summary` tab and wipes unsaved `wbd`/`goods` edits. |
| **WDB-09: Petty Cash — Create, Quick-Tag, Inline Edit & Delete** | Admin, Manager (`wdb:edit`) | `/wdb` → `Petty Cash` (`WdbExpensesTab.svelte`) | Add (`?/addPettyCash`), 1-click Food/Non-Food toggle (`?/updatePettyCash`), inline edit (`?/updatePettyCash`), Delete (`?/deletePettyCash`). | `wdb_petty_cash` + `wdb_weeks` rollups. | **`SUSPECT_PERSISTENCE`** — `?/updatePettyCash` inserts a NEW row then deletes the OLD row outside a transaction (risks duplicates on error, mutates UUID); tab-jump bug on every action. |
| **WDB-10: Wastage — Create & Delete** | Admin, Manager (`wdb:edit`) | `/wdb` → `Wastage` (`WdbWastageTab.svelte`) | Fill day, product, category, reason, qty, unit cost → `?/addWastage`; Delete → `?/deleteWastage`. | `wdb_wastage` + `wdb_weeks` rollups (no audit log). | `VERIFIED_WIRED` (Tab-jump bug on action; no edit action; no delete confirmation). |
| **WDB-11: Refunds — Create & Delete** | Admin, Manager (`wdb:edit`) | `/wdb` → `Refunds` (`WdbRefundsTab.svelte`) | Fill day, receipt ref, product, reason, authoriser, amount → `?/addRefund`; Delete → `?/deleteRefund`. | `wdb_refunds` + `wdb_weeks` rollups (no audit log). | `VERIFIED_WIRED` (Tab-jump bug on action; no edit action; no delete confirmation). |
| **WDB-12: Deliveries & Stock — Edit, Add & Rename Suppliers** | Admin, Manager (`wdb:edit`) | `/wdb` → `Deliveries & Stock` (`WdbGoodsTab.svelte`) | Edit Opening/Mon–Sun/Transfers/Closing; add custom supplier; rename `"Other ..."` supplier → `?/saveGoods`. | `?/saveGoods` → upsert `wdb_goods_received` + `wdb_weeks` rollups. | **`PARTIAL / STUB`** — Renaming `"Other ..."` supplier breaks on 1st keystroke (`<input>` unmounts as soon as `startsWith('Other ')` turns false); no way to delete a supplier row; tab-jump bug. |
| **WDB-13: Reset Week** | Admin, Manager (`wdb:reset`) | `/wdb` hero `Reset Week` → Confirm Dialog | Confirm modal → `?/resetWeek` zeroes JSON fields & deletes child rows (preserves `rota_entries`). | `wdb_weeks`, `wdb_petty_cash`, `wdb_wastage`, `wdb_refunds`, `wdb_goods_received`, `audit_logs`. | `VERIFIED_WIRED` (Submit button lacks pending/disabled state). |
| **WDB-14: Export JSON Backup & Print** | Export: `wdb:export` (UI-only); Print: any viewer | `/wdb` hero buttons | Click Export Backup (client-side JSON download) or Print (`window.print()`). | Client-side only. | `VERIFIED_WIRED` |
| **WDB-15: WDB Receipt & Invoice OCR Endpoints** | Admin, Manager (`wdb:edit`) | `POST /api/wdb/scan-receipt`, `POST /api/wdb/scan-invoice` | Called from `/import` (not exposed in `/wdb` tabs). | Stateless Gemini OCR response. | `VERIFIED_WIRED` (Auth inconsistency: uses `requirePermission` redirect instead of `requireApiAuth`; no rate limit). |
| **WDB-16: Till Sync — Authenticated Device Ping** | Till Device (`Bearer stb_till_...`) | `GET /api/integrations/till/z-report` | Send Bearer token → returns `{ ok, tillId, tillName, branchId, branchName, lastSeenAt }`. | Read-only `till_devices` + `branches`. | `VERIFIED_WIRED` (No rate limit on GET; doesn't update `lastSeenAt`). |
| **WDB-17: Till Sync — Push Daily Z-Report** | Till Device (`Bearer stb_till_...`) | `POST /api/integrations/till/z-report` | Send Bearer token + daily Z-report JSON → validates `branchHint` → merges single day into `dailyFigures` → recomputes rollups. | `tillsStore.ingestTillZReport` → `wdb_weeks`, `till_devices`, `audit_logs`. | **`SUSPECT_PERSISTENCE`** — `applyTillZReportDay` performs a non-transactional read-modify-write on `dailyFigures` JSONB without row locking (concurrent till pushes or manager saves silently overwrite each other). |

---

### 2.7 Inventory, Smart Par & Till PLU Sync (11 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **INV-01: 5-Minute Guided Onboarding Wizard** | Admin, Manager (`inventory:managePar`) | `/inventory` → Setup Wizard (`OnboardingWizard.svelte`) | Step 1–2 review starter suppliers/items → Step 3 volume tier + target GM% → Step 4 optional till CSV or demo data → Step 5 Finish (`?/completeOnboarding`). | `org_suppliers`, `inventory_items`, `inventory_par_targets`, `inventory_item_demand_links`, `branch_inventory_settings`, `audit_logs`. | `VERIFIED_WIRED` (Minor: Step 4 `loadDemoTillData` error not displayed in wizard; managers without `readCost` submit default 70% GM). |
| **INV-02: Load Café Essentials Starter Set** | Admin, Manager (`inventory:managePar`) | `/inventory?tab=setup` or empty `walk` state | Click "Load Café Essentials Starter Set" → `?/loadStarterSet`. | Inserts 4 `org_suppliers`, 9 `inventory_items`, 18 `inventory_par_targets`, `inventory_item_demand_links`, `audit_logs`. | `VERIFIED_WIRED` (Empty-state button in `WalkAndOrderView` lacks UI `canManagePar` gate; server enforces 403). |
| **INV-03: Create / Update Inventory Item & Par Levels** | Admin, Manager (`inventory:managePar`; cost: `inventory:readCost`) | `/inventory?tab=setup` (`CatalogueSetupView.svelte`) | Add/Edit item name, supplier, zone, pack size/label, cost (admin), Mon–Wed & Thu–Sun pars → `?/saveItem`. | `inventory_items`, `inventory_par_targets`, `inventory_price_history`. | `VERIFIED_WIRED` (Note: `category` & `baseUnit` are hidden inputs on edit and cannot be modified after creation). |
| **INV-04: Reorder / Archive / Restore Inventory Item** | Admin, Manager (`inventory:managePar`) | `/inventory?tab=setup` | Click Up/Down (`?/reorderItem`), Archive/Restore (`?/toggleItemActive`). | `inventory_items.sort_order`, `inventory_items.active`. | `VERIFIED_WIRED` |
| **INV-05: Quick Add Supplier (Inventory Setup)** | Admin, Manager (`inventory:managePar` + `manageSuppliers \|\| procurement:manageCatalogue`) | `/inventory?tab=setup` → Add Supplier | Enter name, channel, contact, notes → `?/createSupplier`. | `org_suppliers`. | `VERIFIED_WIRED` |
| **INV-06: Walk & Order — Shelf Count, Offline Draft, Save & Send** | Admin, Manager (`inventory:count`) | `/inventory` (`WalkAndOrderView.svelte`) | Pick supplier & cover window → count with ±1 steppers (auto-cached in `localStorage`) → Save Draft or Copy Order & Mark Sent (`?/saveSession`). | `stock_order_sessions`, `stock_order_lines`, updates `inventory_items.current_qty`, `audit_logs` + `localStorage` draft. | **`PARTIAL / STUB`** — Creating draft/sent sessions works, **but** saved DB drafts render in a read-only `<details>` list with no way to resume/edit/send them; `weekly` window is sliced out of UI. |
| **INV-07: Apply Smart Par Recommendation** | Admin, Manager (`inventory:managePar`) | `/inventory` → inline blue nudge on item card | Click Apply on recommended par adjustment → `?/applyRecommendedPar`. | Upsert `inventory_par_targets`, `audit_logs`. | `VERIFIED_WIRED` |
| **INV-08: Receive / Check-In Sent Walk & Order Delivery** | Admin, Manager (`inventory:count`; cost: `inventory:readCost`) | `/inventory` → Sent Orders → Receive / Check-In | Expand session → optionally edit £/pack received costs (admin) → Confirm Delivery Received (`?/receiveSession`). | `stock_order_sessions.status='received'`, `stock_order_lines`, `inventory_items`, `inventory_price_history`, `audit_logs`. | `VERIFIED_WIRED` (Minor: check-in drawer closes even on server failure; trigger button lacks UI `canCount` gate). |
| **INV-09: Raw Till PLU Export Import & Demo Fixture** | Admin, Manager (`inventory:managePar`) or Bearer token | `/inventory?tab=till` (`TillSyncView.svelte`) | Upload CSV/TSV via `POST /api/inventory/till-plu-import` OR Load 6-Week Sample Data (`?/loadDemoTillData`). | `till_import_runs`, `till_plu_mappings`, `till_raw_plu_daily`, `till_unmapped_plus`, `till_category_sales`, `audit_logs`. | `VERIFIED_WIRED` |
| **INV-10: Unmapped PLU Triage & Historical Backfill** | Admin, Manager (`inventory:managePar`) | `/inventory?tab=till` → Unmapped PLU Queue | Select category & milk multiplier → Save & Backfill (`?/resolveUnmappedPlu`). | `till_plu_mappings`, `till_unmapped_plus.resolved_at`, recomputes `till_category_sales`, `audit_logs`. | `VERIFIED_WIRED` |
| **INV-11: Margin Insights, CoGS Gauge, Price-Creep & Category CSV** | Cost views: Admin (`inventory:readCost`); Yield/CSV: `readQty`/`managePar` | `/inventory?tab=insights` (`MarginInsightsView.svelte`) | Inspect CoGS/creep/yield; copy till update brief; paste Category Sales CSV → `POST /api/inventory/till-category-sales`. | Read analytics; CSV paste upserts `till_category_sales`. | `VERIFIED_WIRED` |

---

### 2.8 Orders & Procurement (9 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **ORD-01: Snap Delivery / Upload Invoice with AI OCR** | Admin, Manager, Staff (`procurement:receiveDelivery`) | `/orders` Tab 1 (`Deliveries & Invoices`) | Capture 1–6 photos or upload PDF/images → optional PO link & CookSafe temp → `POST /api/procurement/scan-delivery` → auto-opens `InvoiceVerifyDialog`. | `storeInvoiceFile` (Supabase Storage or inline base64 ≤2.5 MB) + Gemini OCR → `supplier_invoices`, `supplier_invoice_lines`, `audit_logs`. | **`SUSPECT_PERSISTENCE`** — Files >2.5 MB are **silently discarded** (`storageProvider='none'`) if Supabase Storage fails/isn't configured; API uses 303 redirect auth instead of 401 JSON; hardcoded `'battlefield'` branch fallback; `cooksafeNotes` has no UI input. |
| **ORD-02: View / Download Stored Invoice Document** | Admin, Manager, Staff (`procurement:read`) | `InvoiceVerifyDialog.svelte` → preview / full-screen link | Request `GET /api/procurement/invoices/[invoiceId]/file` → streams inline PDF/image. | Reads `supplier_invoices.file_data_base64` or Supabase Storage. | `VERIFIED_WIRED` |
| **ORD-03: Verify & Post Supplier Invoice** | Admin, Manager (`procurement:verifyInvoice`) | `/orders` Tab 1 → `InvoiceVerifyDialog.svelte` | Edit header, totals, CookSafe, line items, WDB/catalogue toggles → click Verify & Post → `fetch('?/verifyInvoice')`. | `procurementStore.verifyAndPostInvoice` → `supplier_aliases`, `supplier_invoice_lines`, `inventory_items`, `supplier_products`, `supplier_sku_aliases`, `price_observations`, `inventory_price_history`, `stock_movements`, `wdb_goods_received`, `bank_transactions`, `supplier_invoices`, `purchase_orders`, `audit_logs`. | **`SUSPECT_PERSISTENCE`** — **3 serious defects:** (1) No DB transaction (deletes all `supplier_invoice_lines` before ~14 sequential writes); (2) Silent WDB post lie (marks `'posted'` with `postedToWdbAt` even when `wdb_weeks` doesn't exist and `wdb_goods_received` is skipped); (3) Devalue `json?.data?.error` bug swallows real error messages. Also cross-branch bank match has no `branchId` filter. |
| **ORD-04: Smart Order Pad — Quick Spot Count** | Admin, Manager (`procurement:createOrder`) | `/orders` Tab 2 (`Smart Order Pad`) → Quick Count input | Type count → `onblur` calls `fetch('?/spotCount')` → `invalidateAll()`. | `recordQuickSpotCount` → updates `inventory_items.current_qty` & inserts `stock_movements`. | **`SUSPECT_PERSISTENCE`** — `saveSpotCount` completely ignores HTTP/action failures with zero error UI; hardcoded `'battlefield'` fallback. |
| **ORD-05: Smart Order Pad — Create & Dispatch PO** | Admin, Manager (`procurement:createOrder`) | `/orders` Tab 2 (`Smart Order Pad`) | Pick supplier, delivery date, adjust qtys/ad-hoc lines, dispatch via WhatsApp/copy/CSV → Save & Mark Sent → `fetch('?/createOrder')`. | `createPurchaseOrder` → `purchase_orders` (`status='sent'`), `purchase_order_lines`, `audit_logs`. | `VERIFIED_WIRED` (Auth gap: sets `status='sent'` & `approvedByUserId` without checking `procurement:approveOrder`; `markAsSent=false` draft path unreachable; devalue error-parsing bug). |
| **ORD-06: Update Purchase Order Status** | Admin, Manager (`procurement:approveOrder`) | Removed (Batch 4) | Pruned dead server action `?/updateOrderStatus` and `procurementStore.updatePurchaseOrderStatus`. | N/A | **`RESOLVED (PRUNED)`** — Removed in Batch 4. |
| **ORD-07: Print / Save PDF Purchase Order** | Admin, Manager, Staff (`procurement:read`) | `/orders/[orderId]/print` | Click PDF link in Recent POs → renders A4 PO with CookSafe sign-off → `window.print()`. | Read-only (`purchase_orders`, `purchase_order_lines`, `org_suppliers`). | `VERIFIED_WIRED` |
| **ORD-08: Dext Historic Bulk Import & Background OCR Queue** | Admin (`procurement:importHistory`) | `/orders` Tab 3 (`Dext Bulk Import`) | Upload Dext CSV/ZIP → `POST /api/procurement/dext-import` (OCRs 2 immediately, queues rest) → click Process Next 5 (`POST /api/procurement/process-queue`). | `supplier_invoices`, `supplier_invoice_lines`, file storage. | `VERIFIED_WIRED` (Caveats: corrupt ZIP entries silently skipped; queued OCR omits SKU alias lookup & `priceDeltaPct`; APIs use 303 redirect auth). |
| **ORD-09: Configure Supplier Profile & OCR/Dext Aliases** | Admin, Manager (`procurement:manageCatalogue`) | `/orders` Tab 4 (`Suppliers & Aliases`) | Click Configure → edit profile → `?/updateSupplier`; add alias → `?/addSupplierAlias`. | `org_suppliers`, `supplier_aliases`. | **`SUSPECT_PERSISTENCE`** — Both `saveSupplierProfile` and `addAlias` never check `res.ok`/failure and unconditionally close editor / clear input; 4 submitted profile fields have no UI inputs. |

---

### 2.9 Finance Suite (22 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **FIN-01: Finance Hub Entry & Tab Switching** | Admin, Manager (≥1 finance tab) | `/finance` → `/finance/*` | Visit `/finance` → 303 redirect to `/finance/pnl` or first allowed tab → switch tabs. | Read-only URL navigation. | `VERIFIED_WIRED` |
| **FIN-02: P&L Period Switching, Views & Drilldown Drawer** | Admin (`finance:pnl`) | `/finance/pnl` | Pick period (`FinancePeriodBar`) → toggle `tree`/`matrix`/`monthly` → click "View txns"/cell → inspect `FinanceDrilldownDrawer` → search/CSV/Ledger link. | Read-only (`bank_transactions`, `bank_statements`, optionally `wdb_weeks` & `payroll_runs`). | `VERIFIED_WIRED` (UX caveat: `selectionOverride`/`viewOverride` local state can shadow Back/Forward URL changes; CSV export ignores `canExport`). |
| **FIN-03: Historical WDB Analytics & Export** | Admin, Manager (`finance:wdbAnalytics`) | `/finance/wdb` | Filter Branch & Month → view heatmap, charts, rollups → export CSVs via `/api/export/*`. | Read-only (`wdb_weeks`, `wdb_goods_received`, `wdb_petty_cash`). | `VERIFIED_WIRED` |
| **FIN-04: Menu Costing — Create & Edit Item** | Admin (`finance:menu`) | `/finance/menu` | Click Add/Edit → fill inline editor → submit `?/upsertItem`. | `financeStore.upsertMenuItem` → `menu_items`, `audit_logs`. | `VERIFIED_WIRED` (Caveat: duplicate `(category,item,variant)` silently overwrites existing row while saying "Added..."). |
| **FIN-05: Menu Costing — Delete Item** | Admin (`finance:menu`) | `/finance/menu` | Click Trash icon → submits `?/deleteItem`. | `financeStore.deleteMenuItem` → `menu_items` (no audit log, no confirmation dialog). | `VERIFIED_WIRED` |
| **FIN-06: Menu Repricing & Inflation Simulator** | Admin (`finance:menu`) | `/finance/menu` | Adjust sliders (`priceDeltaPct`, `costInflationPct`, `targetGpPct`), toggle 20% VAT, filter quadrants. | Client-only `$state` simulation (by design). | `VERIFIED_WIRED` |
| **FIN-07: 12-Month Forecast — Presets, Levers & Overrides** | Admin (`finance:forecast`) | `/finance/forecast` | Pick preset, tweak 10 levers & 3 toggles, edit inline Revenue/Payroll/Rent cells, export CSV. | Client-side `$state` until saved via `FIN-08`. | `VERIFIED_WIRED` |
| **FIN-08: 12-Month Forecast — Save & Reload Scenario** | Admin (`finance:forecast`) | `/finance/forecast` | Enter `scenarioName` → Save Scenario (`?/saveScenario`) → reload → click saved pill to restore. | `forecast_scenarios` (`onConflictDoUpdate` on `name`), `audit_logs`. | `VERIFIED_WIRED` (Caveats: no delete button; same-name conflict can clobber a `hypothetical` scenario). |
| **FIN-09: Forecast — Edit Recurring Bill Rule** | Admin (`finance:forecast`) | `/finance/forecast` | Click Edit on detected bill → adjust amount, cadence, due day → Save Rule (`?/saveRecurringRule`). | `ft_recurring_bill_rules`, `audit_logs`. | `VERIFIED_WIRED` |
| **FIN-10: Forecast — Ignore & Restore Recurring Bill** | Admin (`finance:forecast`) | `/finance/forecast` | Click Ignore (`?/ignoreRecurringBill`) → expand `<details> Ignored bills` → click Restore (`?/restoreRecurringBill`). | `ft_recurring_bill_rules`, `audit_logs`. | `VERIFIED_WIRED` |
| **FIN-11: Hypothetical Modelling & Opening-Hours Analyser** | Admin (`finance:hypothetical`) | `/finance/hypothetical` | Select preset, adjust sliders & opening-hours inputs → compare schedules & export CSV. | Client-side `$state` until saved. | `VERIFIED_WIRED` |
| **FIN-12: Hypothetical — Save & Reload Scenario** | Admin (`finance:hypothetical`) | `/finance/hypothetical` | Enter `scenarioName` → Save (`?/saveHypothetical`) → reload page → click saved scenario pill to restore levers & opening-hours assumptions. | `forecast_scenarios` (`modelType:'hypothetical'`), `audit_logs`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Renders `data.savedScenarios` pills with restore action and persists opening-hours assumptions in `configJson`. |
| **FIN-13: Debt — Create & Edit Creditor** | Admin (`finance:debt`) | `/finance/debt` | Click Add/Edit → fill inline form → submit `?/upsertDebt`. | `company_debts`, `audit_logs`. | `VERIFIED_WIRED` (Duplicate `creditor` silently overwrites existing row). |
| **FIN-14: Debt — Delete Creditor** | Admin (`finance:debt`) | `/finance/debt` | Click Trash icon → submits `?/deleteDebt`. | `company_debts`, `audit_logs` (no confirmation prompt). | `VERIFIED_WIRED` |
| **FIN-15: Debt — 60-Month Payoff Simulator** | Admin (`finance:debt`) | `/finance/debt` | Switch strategy (`avalanche`/`snowball`/`priority`) & slide extra budget. | Client-only `$state` (by design). | `VERIFIED_WIRED` |
| **FIN-16: Cost Drivers — Period Filtering & Drill-through** | Admin (`finance:drivers`) | `/finance/drivers` | Switch period (`FinancePeriodBar`) → click category to drill into `/finance/ledger` → Export CSV. | Read-only (`bank_transactions`, `payroll_runs`). | `VERIFIED_WIRED` (Minor: chart header & CSV column hardcode "Last 12 Months"/"TTMTotal"). |
| **FIN-17: Payroll — Filter Runs & Employee Timeline** | Admin (`finance:payroll`) | `/finance/payroll` | Filter Tax Year & draft toggle → click employee/holiday row → inspect timeline → export CSVs. | Read-only (`payroll_runs`, `payroll_staff_lines`, `payroll_holiday_balances`). | `VERIFIED_WIRED` |
| **FIN-18: Suppliers — Period, Creep & Invoice Timeline** | Admin (`finance:suppliers`) | `/finance/suppliers` | Pick period, search/filter source/price-increases → click supplier → inspect timeline → Export CSV. | Read-only (`bank_transactions`, `wdb_goods_received`, optionally `wdb_petty_cash`). | `VERIFIED_WIRED` |
| **FIN-19: Bank Ledger — Filter, Sort, Paginate & Export** | Admin (`finance:ledger`) | `/finance/ledger` | Submit GET filter form, click sort headers, paginate Prev/Next, export filtered CSV. | Read-only server query on `bank_transactions`. | `VERIFIED_WIRED` |
| **FIN-20: Bookkeeping — Checks, TB, Statements & T-Accounts** | Admin (`finance:bookkeeping`) | `/finance/bookkeeping` | Switch 5 sub-tabs, toggle Accrual/Cash basis, inspect T-Account, export CSVs. | Read-only (`chart_of_accounts`, `verification_checks`, `journal_entries`, `journal_lines`). | `VERIFIED_WIRED` |
| **FIN-21: Bookkeeping — Post Manual Adjusting JE** | Admin ONLY (`finance:bookkeepingPost`) | `/finance/bookkeeping` (`manual` sub-tab) | Enter Date, Book, Ref, Memo + balanced DR/CR lines → submit `?/postManualJe`. | Transactional insert into `journal_entries` + `journal_lines` + `audit_logs`. | `VERIFIED_WIRED` (Caveats: `draftLines` don't reset after submit → duplicate risk; `journalCode` sequence computed outside transaction). |
| **FIN-22: Audit — Statement Reconciliation & Quick CSV Import** | Read: `finance:audit`; Import: Admin ONLY (`finance:importBankCsv`) | `/finance/audit` | Inspect statement reconciliation → upload/paste RBS CSV → preview → submit `?/importCsv`. | `bank_transactions` (`onConflictDoNothing` on deterministic content hash) + `bank_statements` metadata row + `statement_id` linkage + `audit_logs`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Records `bank_statements` metadata row transactionally and deduplicates overlapping re-imports without row-index hashing. (Note: GL `journal_entries` auto-posting remains a future enhancement.) |

---

### 2.10 Import Hub (4 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **IMP-01: Multi-Format Bank Statement Import (CSV/OFX/QIF/PDF)** | Admin ONLY (`finance:importBankCsv`) | `/import?tab=bank` (`src/routes/import/+page.svelte`) | Upload CSV/OFX/QFX/QIF/PDF or paste → Preview → Commit (`POST /api/finance/import-statement`). | `bank_transactions`, `bank_statements`, `audit_logs`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — Removed row-index (`...|${i}`) from `externalTxnId` hash in favour of content hash + per-file occurrence counter, and records `bank_statements` metadata on import. |
| **IMP-02: Bulk Menu Costings Import** | Admin (`finance:menu`) | `/import?tab=menu` | Upload CSV or paste TSV/CSV → Preview → Save (`POST /api/finance/import-menu`). | Sequential loop of `financeStore.upsertMenuItem` → `menu_items`, `audit_logs`. | `VERIFIED_WIRED` (Unbatched/non-transactional loop; mid-import error leaves partial write). |
| **IMP-03: Payroll Summary AI Scanner** | Admin (`finance:payroll`) | `/import?tab=payroll` | Upload payroll summary PDF/image → `POST /api/finance/scan-payroll` → displays extracted totals/table. | **None** (AI extraction to ephemeral `$state` only). | **`PARTIAL / STUB`** — No Save/Commit action or DB write; navigating away discards extracted payroll data. |
| **IMP-04: Petty Cash Receipt & Supplier Invoice AI Scanners** | Admin, Manager (`wdb:edit`) | `/import?tab=daily` | Upload receipt or invoice → `POST /api/wdb/scan-receipt` / `scan-invoice` → displays extracted fields. | **None** (AI extraction to ephemeral `$state` only). | **`PARTIAL / STUB`** — Static links to `/wdb?tab=expenses` and `/wdb?tab=goods` do not pass or persist scanned data. |

---

### 2.11 Team, Staff Dossiers & HR Documents (14 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **TEAM-01: View Team Directory & Search/Filter** | Admin, Manager (`team:read`) | `/team` (`src/routes/team/+page.svelte`) | Load directory → filter by search, role, branch → click member to open `/team/[userId]`. | Read `user`, `branches`. | `VERIFIED_WIRED` |
| **TEAM-02: Create Team Member** | Admin (all), Manager (staff in own branch) | `/team` → `Add Team Member` modal | Fill account, scheduling profile & optional `<PermissionEditor>` → submit `?/createUser`. | `teamStore.createUser` → tx insert `user` + `account` + `audit_logs`. | **`SUSPECT_PERSISTENCE`** — `VERIFIED_WIRED` for Admin, **but** for Managers the UI renders `<PermissionEditor>` checkboxes while `teamStore.createUser` silently discards `customPermissions` as `{}`. |
| **TEAM-03: Edit Existing User Custom Permissions** | Admin | `/team` (Modal 2) or `/team/[userId]` | Attempt to edit `customPermissions` on an existing user. | `?/updateUser` (`src/routes/team/+page.server.ts`) → `user.customPermissions`. | **`ORPHANED / DEAD`** — Modal 2 (`editTarget`) on `/team` has NO UI trigger (`_openEdit` unused), and `/team/[userId]` `Account & Access` tab omits `<PermissionEditor>`. |
| **TEAM-04: View Staff Profile Dossier** | Admin, Manager (`team:read`) | `/team/[userId]` | Switch 5 tabs (`overview`, `contract`, `training`, `rota`, `account`). | Read `user`, `staff_documents`, `rota_entries`, `staff_signoffs`, `quiz_attempts`, `staff_task_skills`, `task_inspections`, `payroll_holiday_balances`. | `VERIFIED_WIRED` |
| **TEAM-05: Edit Staff Account Details** | Admin (non-self) | `/team/[userId]` → `Account & Access` tab | Edit name, role, branch, job title, phone → Save (`?/updateAccount`). | `teamStore.updateUser` → `user`, `audit_logs`. | `VERIFIED_WIRED` |
| **TEAM-06: Edit Staff Contractual & Rota Profile** | Admin (broken for Manager) | `/team/[userId]` → `Contract & Documents` tab | Edit contract type, rota role, min/max hrs, opener/closer, unavailable days, notes → Save (`?/updateContractProfile`). | `teamStore.updateUser` → `user.schedulingProfile`, `audit_logs`. | **`SUSPECT_PERSISTENCE`** — `VERIFIED_WIRED` for Admin; **403 failure for Managers** because UI enables form on `team:editStaff` while `teamStore.updateUser` calls `assertCanManageTargetUser()` (Admin-only). |
| **TEAM-07: Reset Staff Password** | Admin (non-self) | `/team/[userId]` → `Account & Access` tab | Enter new password (≥8 chars) → `?/resetPassword`. | `teamStore.resetUserPassword` → updates `account`, revokes `session`s, writes `audit_logs`. | `VERIFIED_WIRED` on `/team/[userId]` (Modal 3 on `/team` is `ORPHANED / DEAD`). |
| **TEAM-08: Archive / Reactivate Staff Member** | Admin (non-self; blocked for last admin) | `/team/[userId]` → `Account & Access` tab | Click Archive / Restore → `?/toggleActive`. | `teamStore.setUserActive` → updates `user.active`/`banned`, deletes `session`s, `audit_logs`. | `VERIFIED_WIRED` on `/team/[userId]` (`?/toggleActive` on `/team` is `ORPHANED / DEAD`). |
| **TEAM-09: Permanently Delete Staff Member** | Admin (non-self; blocked for last admin) | `/team/[userId]` → Delete modal | Confirm Permanently Delete → `?/deleteUser` → 303 redirect to `/team`. | `teamStore.deleteUser` → deletes `user`, `audit_logs`. | `VERIFIED_WIRED` on `/team/[userId]` (Modal 4 on `/team` is `ORPHANED / DEAD`). |
| **TEAM-10: Upload Staff Contract / HR Doc & Auto-Extract** | Admin, Manager (`team:editStaff`) | `/team/[userId]` → `Contract & Documents` tab | Upload PDF/image (≤10 MB) → `?/uploadDocument` → `$effect` kicks `POST /api/staff-documents/process-queue` + 10s poller. | `staff_documents` (inline base64 + Gemini `extractedTerms`), `audit_logs`. | `VERIFIED_WIRED` (Caveats: poller swallows all errors; stuck `'processing'` jobs have no reclaim/retry; Managers can upload to Admin profiles). |
| **TEAM-11: Retry Failed/Pending Document Extraction** | Admin, Manager (`team:editStaff`) | `/team/[userId]` → `Contract & Documents` → Retry Now | Click Retry Now → `?/retryExtraction` → `$effect` kicks queue. | Resets `staff_documents.extraction_status='pending'`, `extraction_attempts=0`. | `VERIFIED_WIRED` (Security gap: `retryStaffDocumentExtraction` has no branch check; button hidden if stuck in `'processing'`). |
| **TEAM-12: Apply Extracted Contract Terms to Profile** | Admin, Manager (`team:editStaff`) | `/team/[userId]` → `Contract & Documents` → Apply to Profile | Click Apply to Profile → `?/applyTerms`. | Tx updates `user.jobTitle`, `user.schedulingProfile`, `staff_documents.termsAppliedAt`, `audit_logs`. | `VERIFIED_WIRED` (Auth gap: Managers can overwrite Admin profiles). |
| **TEAM-13: Download Staff Document** | Admin, Manager (`team:read`) | `/team/[userId]` → Download link | Click Download → `GET /api/staff-documents/[documentId]/download`. | Streams `staff_documents.file_data_base64` + writes security `audit_logs`. | `VERIFIED_WIRED` |
| **TEAM-14: View & Export Audit Log (Team)** | Admin (`auditLog:read`) | `/team?tab=audit` | Filter via GET form or click Export CSV (`/api/export/audit-logs`). | Read `audit_logs` (limit 250). | `VERIFIED_WIRED` |

---

### 2.12 Rota & AI Scheduling (6 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **ROTA-01: View Weekly Schedule Board & Navigate Weeks** | Admin, Manager, Staff (`rota:view`) | `/rota` (`RotaScheduleBoard.svelte`) | Load week (auto-falls back to latest scheduled week) → Prev/Next/date picker/saved dropdown → Print or Export CSV. | Read `wdb_weeks`, `rota_entries`, `user`. | `VERIFIED_WIRED` |
| **ROTA-02: Edit & Save Shifts / Planned / Worked Hours** | Admin, Manager (`rota:manage`) | `/rota` → `RotaEditGrid.svelte` | Edit shift strings, planned/actual hours, role, contract hrs, or add staff row → Save Rota (`?/saveRota`). | `wdbStore.saveRotaEntries` → upserts `rota_entries` on `(wdbWeekId, staffName)` + recomputes `wdb_weeks` rollups + `audit_logs`. | **`SUSPECT_PERSISTENCE`** — Upsert-only! **Renaming** an existing persisted `staffName` inserts a duplicate row while leaving the old row permanently in DB. |
| **ROTA-03: Remove Staff Row** | Admin, Manager (`rota:manage`) | `/rota` → `RotaEditGrid.svelte` → Remove | Click Remove on persisted row → submits `?/removeStaffRow`. | Deletes from `rota_entries` + recomputes `wdb_weeks` rollups. | `VERIFIED_WIRED` (Caveat: reload silently wipes unsaved edits on other rows). |
| **ROTA-04: Copy Previous Week's Rota** | Admin, Manager (`rota:manage`) | `/rota` → Copy Previous Week modal | Confirm modal → `?/copyPrevWeek`. | Copies latest earlier `rota_entries` into target week + rollups. | `VERIFIED_WIRED` |
| **ROTA-05: Reset Week's Rota** | Admin, Manager (`rota:manage`) | `/rota` → Reset Rota modal | Confirm modal → `?/resetRota`. | Deletes all `rota_entries` for `wdbWeekId` + recomputes `wdb_weeks` + `audit_logs`. | `VERIFIED_WIRED` |
| **ROTA-06: AI Auto-Draft Rota** | Admin, Manager (`rota:manage`) | `/rota` → `RotaAiDraftDialog.svelte` | Enter notes, toggle `preserveLockedCodes` → Generate Draft (`POST /api/rota/draft`) → Use This Draft → click Save Rota. | Gemini draft returned as JSON; persisted only via `?/saveRota`. | `VERIFIED_WIRED` (Caveat: upsert-only `saveRotaEntries` leaves ghost rows if AI draft omits/renames previously saved staff). |

---

### 2.13 Branches (4 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **BR-01: List Branches & Operational Stats** | Admin (`branches:manage`) | `/branches` (`src/routes/branches/+page.svelte`) | View branch cards with user & record counts, emergency info. | `branchesStore.listBranchesWithStats` across `branches` + 10 tables. | `VERIFIED_WIRED` |
| **BR-02: Create Branch** | Admin (`branches:manage`) | `/branches` → Add Branch modal | Fill name (auto-slug), companyName, location, optional emergency fields → `?/createBranch`. | Insert `branches` + `audit_logs`. | `VERIFIED_WIRED` |
| **BR-03: Edit Branch** | Admin (`branches:manage`) | `/branches` → Edit modal | Edit details & emergency fields → `?/updateBranch`. | Update `branches` + `audit_logs`. | `VERIFIED_WIRED` (Minor: clearing optional emergency fields silently keeps existing values via `\|\| existing.x`). |
| **BR-04: Delete Branch** | Admin (`branches:manage`) | `/branches` → Delete modal | Blocked if last branch or `userCount > 0`; tick `force` if records exist → `?/deleteBranch`. | Tx deletes all branch-scoped tables (including `till_devices`, `shift_patterns`, `check_templates`, `andon_resolutions`, `inventory_items`, `purchase_orders`, `supplier_invoices`, `business_commitments`, PLU sync tables) + `branches`, writes `audit_logs`, updates `stb_branch` cookie. | **`VERIFIED_WIRED` (Resolved Batch 4)** — `deleteBranch` and `listBranchesWithStats` cover all branch-scoped tables cleanly without FK errors or orphaned rows. |

---

### 2.14 Settings & Till Devices (8 Journeys)

| Journey ID & Name | Allowed Roles | Entry Point / Route | Step-by-Step User Flow | Expected Persistence Mechanism | Actual Wiring Status & Verification Notes |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SET-01: Save Branding & Locale** | Admin (`settings:manage`) | `/settings` → `Branding & General` tab | Edit orgName, tagline, currency, locale, exportPrefix, defaultBankAccount → `?/saveBranding`. | Upsert `organisation_settings` (`id='default'`), `audit_logs`. | `VERIFIED_WIRED` |
| **SET-02: Save Compliance & Training Rules** | Admin (`settings:manage`) | `/settings` → `Compliance & Training` tab | Edit framework, handbook version, validity days, declaration points → `?/saveCompliance`. | Upsert `organisation_settings`, `audit_logs`. | `VERIFIED_WIRED` |
| **SET-03: Manage Suppliers (Create / Toggle / Delete)** | Admin (`settings:manage`) | `/settings` → `Suppliers & Finance Rules` tab | Add (`?/createSupplier`), Archive/Restore (`?/toggleSupplier`), Delete (`?/deleteSupplier`). | `org_suppliers`, `audit_logs` (missing on toggle; no delete confirm). | `VERIFIED_WIRED` |
| **SET-04: Manage Bank Classification Rules** | Admin (`settings:manage`) | `/settings` → `Suppliers & Finance Rules` tab | Add pattern/direction/flowType/category/supplier (`?/createBankRule`) or Delete (`?/deleteBankRule`). | `bank_classification_rules`, `audit_logs`. | **`VERIFIED_WIRED` (Resolved Batch 4)** — UI exposes `flowType` (auto-defaulting to `Operating Revenue` for `inflow` and `Operating Expense` for `outflow`) and server derives `flowType`/`costBehavior` accurately from `direction`. |
| **SET-05: Save Default Forecast Levers** | Admin (`settings:manage`) | `/settings` → `Suppliers & Finance Rules` tab | Edit 6 numeric levers → `?/saveForecastDefaults`. | `organisation_settings.defaultForecastLevers`, `audit_logs`. | `VERIFIED_WIRED` |
| **SET-06: Save / Reset Andon Alert Thresholds** | Admin (`settings:manage`) | `/settings` → `Alert Thresholds` tab | Edit thresholds (`?/saveAndonThresholds`) or Reset (`?/resetAndonThresholds`). | `organisation_settings.andonThresholds`, `audit_logs`. | `VERIFIED_WIRED` (Invalid/negative inputs silently fall back to defaults; no reset confirm). |
| **SET-07: Manage POS Till Devices** | Admin (`settings:manage`) | `/settings` → `Till Sync` tab | Create (`?/createTillDevice`, shows one-time token + copy), Revoke/Reactivate (`?/toggleTillDevice`), Delete (`?/deleteTillDevice`). | `till_devices` (SHA-256 `tokenHash` + `tokenPrefix`), security `audit_logs`. | `VERIFIED_WIRED` (No delete confirm; UTC time displayed next to UK date). |
| **SET-08: View & Export Audit Log (Settings)** | Admin (`settings:manage` + `auditLog:read`) | `/settings?tab=audit` | Filter via GET form or export CSV. | Read `audit_logs` (limit 200). | `VERIFIED_WIRED` |

---

## Phase 3: Hidden Concepts, Half-Built Ideas & Risk Flags

### 3.1 Unfinished, Experimental & Dead Code
1. ~~**Orphaned Database Table**: `duty_feedback` (`dutyFeedback`) in `src/lib/server/db/schema.ts`~~ — **RESOLVED (Batch 4)**: Removed from `schema.ts` (schema-only cleanup; 0 runtime references).
2. ~~**Dead Auth Helpers**: `src/lib/auth-client.ts` (`authClient`) and `canAccessRoute()` in `src/lib/permissions.ts`~~ — **RESOLVED (Batch 4)**: Deleted `src/lib/auth-client.ts` and removed unused `canAccessRoute()`.
3. ~~**Orphaned Server Actions & Modals**: `/checks` `?/verifyCompletion`, `/orders` `?/updateOrderStatus`, and `/team` dead modals/actions (`?/updateUser`, `?/toggleActive`, `?/resetPassword`, `?/deleteUser`, Modals 2–4, `_openEdit`, `_canManage`, `_isLastActiveAdmin`, `_financePermOptions`)~~ — **RESOLVED (Batch 4)**: Pruned all confirmed dead actions, store helpers, and unreachable modals.
4. **Unused Permission Key**: `manual:manageContent` declared for `adminRole` in `src/lib/permissions.ts` has no routes, actions, or UI.
5. **Write-Only / Unrendered Loaded Data**:
   - ~~`/finance/hypothetical`: `load()` returns `data.savedScenarios`, never rendered in `+page.svelte`.~~ — **RESOLVED (Batch 4)**: Rendered with working load/restore pills.
   - `/finance/audit`: `load()` returns `data.checks` (`verification_checks`), never rendered in `+page.svelte`.
   - `/finance/forecast`: `load()` returns `data.forecastCaveats` and 4 fields of `data.dataDrivenSummary`, never rendered.
   - `/checks`: `load()` computes `competencyTier`, `canAuthorPlaybook`, `dutyPresentations`, `fridgeSummary`, never read in UI.
   - `/finance/+layout.server.ts`: `financePermissions.canExport` is never consumed.
6. **Half-Built / Unpersisted UI Flows**:
   - `/import` tabs `payroll` & `daily`: AI scanners render into ephemeral `$state` with no DB Save/Commit flow.
   - `/inventory`: `WalkAndOrderView` renders read-only saved DB drafts with no resume/edit/send button; `weekly` delivery window is sliced out of UI; `CatalogueSetupView` locks `category` and `baseUnit` to hidden inputs on edit.
   - `/orders`: `createOrder(false)` draft PO path unreachable; 7 form fields (`cooksafeNotes`, `creditNoteNotes`, `dueDate`, `orderContactName`, `leadTimeDays`, `paymentTermsDays`, `notes`) are held in state/payloads with no UI inputs.
   - `/resources`: 6 server-parsed fields (`unitOfMeasure`, `currentQty`, `breakClauseDate`, `noticeDays`, `autoRenews`, `unitLabel`) have no UI inputs; no Edit/Delete anywhere.
   - `/rota`: `POST /api/rota/draft` accepts `targetWeeklyHours`, never exposed in `RotaAiDraftDialog.svelte`.
   - `/training` vs `/manual` + `/signoff`: Duplicated routes with divergent action names and features (expiry only on `/training`; print register only on `/signoff`).
   - `tills.store.ts:250`: `warning: null` always returned.
   - `finance.store.ts:266`: `listRecurringBillRules` exported but unused.

---

### 3.2 Silent Failure Risks & Data Integrity Bugs

| Severity | Location | Issue |
| :--- | :--- | :--- |
| **CRITICAL** | `src/routes/wdb/+page.svelte:74-90` | Tab selection does not update URL `?tab=`; any form action updates `updatedAt`, triggering `$effect` which **jumps back to `summary` and wipes all unsaved edits** in `dailyFigures`/`goodsRows`/`completedBy`. |
| **CRITICAL** | `src/lib/server/stores/procurement.store.ts:670-995` | `verifyAndPostInvoice` deletes all `supplier_invoice_lines` then executes ~14 sequential queries **without a DB transaction**. Also sets `postedToWdbAt` / `status='posted'` even when `wdb_weeks` is missing and `wdb_goods_received` is skipped. |
| **CRITICAL** | `src/routes/fridge/+page.svelte:510-518` & `fridge.store.ts:235-255` | `form?.error` renders behind open modals; re-editing Caution/Critical readings inserts duplicate `corrective_actions` rows; UTC vs BST drift near midnight/13:00. |
| **CRITICAL** | `src/lib/server/stores/wdb.store.ts:620-664, 773-799` | `saveRotaEntries` is upsert-only (renaming a staff member duplicates rows); `applyTillZReportDay` does unlocked read-modify-write on `dailyFigures` JSONB (concurrent lost updates). |
| **CRITICAL** | `src/routes/resources/+page.svelte` & `+page.server.ts` | `+page.svelte` omits `form` prop (zero error/success UI); `load()` swallows all DB errors via `.catch(() => [])`; actions lack `try/catch`. |
| **HIGH** | `src/routes/orders/+page.svelte` & `InvoiceVerifyDialog.svelte` | `saveSpotCount`, `saveSupplierProfile`, `addAlias` ignore `!res.ok`/failures; `createOrder` & `handleVerify` read `json?.data?.error` on devalue-encoded SvelteKit action strings (always `undefined`, swallowing real errors). |
| **HIGH** | `src/lib/server/invoice-storage.ts:39-93` | If Supabase Storage upload fails and file >2.5 MB, silently drops document (`storageProvider: 'none'`). |
| **HIGH** | `src/lib/server/stores/finance.store.ts:957-999` & `bank-statement-importer.ts:68-73` | Bank statement import skips `bank_statements`, `journal_entries`, and `verification_checks`; row-index dedupe hash (`...|${i}`) inserts duplicates on overlapping statement re-imports. |
| **HIGH** | `src/routes/wdb/+page.server.ts:410-427` | `?/updatePettyCash` inserts a new row then deletes the old row outside a transaction (duplicate risk + UUID mutation). |
| **HIGH** | `src/routes/checks/+page.server.ts:299-347` | `?/logColdStorageTask` runs non-atomic per-unit fridge transactions before `logCheckCompletion()`. |
| **HIGH** | `src/lib/server/stores/branches.store.ts` (`deleteBranch`) | Branch deletion transaction misses newer branch-scoped tables (`till_devices`, `check_templates`, `inventory_items`, `purchase_orders`, `supplier_invoices`, etc.). |
| **MEDIUM** | `src/lib/server/stores/settings.store.ts:103, 270, 366`, `inventory.store.ts:620-660`, `andon.store.ts:190`, `+layout.server.ts:71`, `+page.server.ts:59,62`, `finance.store.ts:233` | Bare `catch {}` / `.catch(() => [])` silently mask DB/schema failures as empty lists or defaults. |
| **MEDIUM** | `src/lib/components/AppShell.svelte:479`, `AndonSignalCard.svelte:127`, `team/[userId]/+page.svelte:51`, `checks/+page.svelte:303` | Client `fetch()` calls (`switchBranch`, `reopenSignal`, `kickQueue`, `recordTutorialSeen`) swallow errors without user feedback. |
| **MEDIUM** | `src/routes/checks/_components/TaskManagePanel.svelte:772`, `SkillsMatrixPanel.svelte:264`, `WalkAndOrderView.svelte` | Modals/drawers close unconditionally on submit even when server returns `fail()`. |
| **MEDIUM** | `src/routes/wdb/_components/WdbGoodsTab.svelte:231, 384` | Supplier rename `<input>` unmounts on first keystroke when `row.supplier.startsWith('Other ')` becomes false. |
| **MEDIUM** | `src/lib/server/stores/finance.store.ts:75`, `andon.store.ts:75` | Hardcoded `partialMonths = ['2025-10', '2026-11']` will miscalculate future partial months. |
| **MEDIUM** | `src/lib/server/stores/contract-jobs.store.ts` | Stuck `'processing'` extraction jobs have no timeout/reclaim mechanism and UI hides Retry button. |
| **MEDIUM** | `src/routes/checks/+page.svelte`, `training/+page.svelte`, `wdb/+page.svelte`, `resources/+page.svelte` | Bare `use:enhance` forms without pending/disabled submit buttons (double-submit risk); destructive deletes in `/finance/menu`, `/finance/debt`, `/settings`, `/wdb` lack confirmation modals. |

---

### 3.3 Priority Playwright E2E Test Queue

#### P0 — Data Loss & Core Operational/Financial Persistence (MUST assert persistence across `page.reload()`)
1. **Fridge & HACCP (`FR-02`, `FR-03`, `FR-04`, `FR-05`)**: Log in-range temp → `page.reload()` → assert cell persists; log out-of-range temp with corrective action → `page.reload()` → re-edit → assert no duplicate `corrective_actions`; verify week → reload.
2. **Daily Checks (`CK-02`, `CK-03`, `CK-04`, `CK-06`)**: Log standard check + rework resubmit → reload; log cold storage task → reload both `/checks` and `/fridge`; inspect completion & promote skill grade → reload; create/edit template → reload.
3. **WDB Cashup & Till Sync (`WDB-03`, `WDB-04`, `WDB-05`, `WDB-06`, `WDB-08`, `WDB-09`, `WDB-10`, `WDB-11`, `WDB-12`, `WDB-13`, `WDB-17`)**: Save daily close & full sheet → reload (verify tab persistence & no wiped edits when adding quick petty cash); petty cash CRUD; wastage/refunds; goods received; API till Z-report push → reload `/wdb`.
4. **Inventory & Smart Par (`INV-01`, `INV-03`, `INV-06`, `INV-07`, `INV-08`, `INV-09`, `INV-10`)**: Create item & pars → reload; Walk & Order shelf count + save/send + check-in delivery → reload; import till PLU CSV & triage unmapped PLU → reload.
5. **Orders & Procurement (`ORD-01`, `ORD-03`, `ORD-04`, `ORD-05`, `ORD-08`, `ORD-09`)**: Upload/scan delivery → verify & post invoice → reload `/orders` AND `/wdb` (confirm `wdb_goods_received` + stock qty); quick spot count → reload; create PO → reload; update supplier & alias → reload.
6. **Finance Write Flows (`FIN-04`, `FIN-05`, `FIN-08`, `FIN-09`, `FIN-10`, `FIN-12`, `FIN-13`, `FIN-14`, `FIN-21`, `FIN-22`, `IMP-01`, `IMP-02`)**: Post balanced manual JE → reload Trial Balance; import bank statement CSV/OFX (test overlapping re-import dedupe); menu & debt CRUD; forecast scenario & recurring bill rules → reload; hypothetical save → verify reload gap.
7. **Rota (`ROTA-02`, `ROTA-03`, `ROTA-04`, `ROTA-05`, `ROTA-06`)**: Edit & save shifts → reload; rename staff row (regression test for duplicate row bug); copy previous week & reset → reload.
8. **Compliance Sign-Off & Quizzes (`MN-03`, `TR-02`, `TR-03`, `SO-01`, `SO-02`)**: Complete 6-question quiz → reload; submit & manager-verify training certification / induction sign-off → reload.
9. **Team, Branches & Settings Writes (`TEAM-02`, `TEAM-05`, `TEAM-06`, `TEAM-07`, `TEAM-08`, `TEAM-10`, `TEAM-12`, `BR-02`, `BR-03`, `BR-04`, `SET-01`–`SET-07`)**: Create/edit/archive user; upload & apply contract; create/edit/delete branch; save org settings, bank rules (verify inflow `flowType`), Andon thresholds, and till device tokens → reload.
10. **Andon & Issues (`SHELL-03`, `SHELL-04`)**: Resolve/snooze/reopen Andon alert → reload; acknowledge/resolve reported issue → reload.

#### P1 — Auth, Roles, Permissions & Multi-Branch Isolation
1. **Auth Lifecycle (`AUTH-01`, `AUTH-02`, `AUTH-03`, `AUTH-04`)**: Sign-in, sign-out, inactive/banned user lockout, unauthenticated redirects (`303` on pages, `401` JSON on `/api/*` — including regression check for `/api/procurement/*` & `/api/wdb/scan-*`).
2. **Role & Permission Matrix**:
   - `staff` blocked from `/wdb`, `/finance/*`, `/team`, `/branches`, `/settings`, `/inventory`, `/import`, `/resources` mutations, `fridge:verify`, `checks:manageTemplates`, `procurement:verifyInvoice`.
   - `manager` blocked from `finance:bookkeepingPost`, `finance:importBankCsv`, `inventory:readCost` (cost columns stripped server-side), `procurement:importHistory`, `branches:manage`, `settings:manage`, `auditLog:read`.
   - Regression tests for known gaps: Manager `?/updateContractProfile` 403, Manager uploading/applying contract to Admin profile, Manager `PermissionEditor` silent drop, `POST /api/staff-documents/process-queue` under-scoped `team:read`, `createOrder(markAsSent:true)` bypassing `procurement:approveOrder`.
3. **Branch Isolation (`SHELL-01`)**: Single-branch user cannot switch branch via `POST /api/branch` or read/write another branch's fridge, checks, WDB, rota, inventory, or orders; Till Bearer token cannot spoof another branch via `branchHint`.
4. **Quiz Integrity (`MN-03`)**: Reject crafted `?/submitQuiz` payloads with fewer than 6 unique questions.

#### P2 — Secondary, Read-Only, Filters, Print & Export Flows
1. **Dashboards & Read-Only Views (`SHELL-02`, `FR-01`, `CK-01`, `MN-01`, `MN-02`, `TR-01`, `TR-04`, `WDB-01`, `INV-11`, `FIN-01`–`FIN-03`, `FIN-06`, `FIN-07`, `FIN-11`, `FIN-15`–`FIN-20`, `TEAM-01`, `TEAM-04`, `ROTA-01`, `BR-01`)**: Verify period bars, search/filters, pagination, drill-down drawers, and simulators render without console/500 errors.
2. **Print Routes (`FR-06`, `CK-11`, `ORD-07`)**: Verify `/fridge/print`, `/checks/print`, `/orders/[orderId]/print` render clean printable layouts without `AppShell`.
3. **Data Exports (`SHELL-05`, `WDB-14`)**: Verify all 15 `/api/export/[resource]` endpoints return valid CSV/JSON with `Content-Disposition: attachment` and enforce permissions.
4. **Resources & Secondary Stubs (`RS-01`–`RS-04`, `CK-10`, `IMP-03`, `IMP-04`)**: Verify graceful behaviour and track remediation of partial/stubbed flows.
