CREATE TABLE `branches` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`code` text NOT NULL,
	`name` text NOT NULL,
	`route_stop_id` text,
	`address` text,
	`is_main_hub` integer DEFAULT false NOT NULL,
	`last_seen_at` text,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `branches_tenant_code_uq` ON `branches` (`tenant_id`,`code`);--> statement-breakpoint
CREATE INDEX `branches_tenant_idx` ON `branches` (`tenant_id`);--> statement-breakpoint
ALTER TABLE `cash_shifts` ADD `branch_id` text REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `cash_shifts` ADD `backup_exported` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `route_stops` ADD `branch_id` text REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `tenants` ADD `sync_endpoint_url` text;--> statement-breakpoint
ALTER TABLE `tickets` ADD `branch_id` text REFERENCES branches(id);--> statement-breakpoint
ALTER TABLE `tickets` ADD `conflict_flag` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `trip_liquidations` ADD `branch_id` text REFERENCES branches(id);