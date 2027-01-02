CREATE TABLE "branches" (
	"id" text PRIMARY KEY NOT NULL,
	"tenant_id" text NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"route_stop_id" text,
	"address" text,
	"is_main_hub" boolean DEFAULT false NOT NULL,
	"last_seen_at" text,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"deleted_at" text
);
--> statement-breakpoint
ALTER TABLE "cash_shifts" ADD COLUMN "branch_id" text;--> statement-breakpoint
ALTER TABLE "cash_shifts" ADD COLUMN "backup_exported" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "route_stops" ADD COLUMN "branch_id" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "sync_endpoint_url" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "branch_id" text;--> statement-breakpoint
ALTER TABLE "tickets" ADD COLUMN "conflict_flag" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "trip_liquidations" ADD COLUMN "branch_id" text;--> statement-breakpoint
ALTER TABLE "branches" ADD CONSTRAINT "branches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "branches_tenant_code_uq" ON "branches" USING btree ("tenant_id","code");--> statement-breakpoint
CREATE INDEX "branches_tenant_idx" ON "branches" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "cash_shifts" ADD CONSTRAINT "cash_shifts_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "route_stops" ADD CONSTRAINT "route_stops_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tickets" ADD CONSTRAINT "tickets_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "trip_liquidations" ADD CONSTRAINT "trip_liquidations_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE no action ON UPDATE no action;