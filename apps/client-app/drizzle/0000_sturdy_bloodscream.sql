CREATE TABLE `audit_logs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`actor_user_id` text,
	`action` text NOT NULL,
	`entity_type` text NOT NULL,
	`entity_id` text NOT NULL,
	`metadata_json` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `audit_logs_tenant_idx` ON `audit_logs` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `cash_shifts` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`terminal_id` text NOT NULL,
	`user_id` text NOT NULL,
	`opened_at` text NOT NULL,
	`closed_at` text,
	`opening_cash_cents` integer NOT NULL,
	`expected_cash_cents` integer,
	`declared_cash_cents` integer,
	`notes` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `cash_shifts_terminal_idx` ON `cash_shifts` (`tenant_id`,`terminal_id`,`closed_at`);--> statement-breakpoint
CREATE TABLE `counters` (
	`tenant_id` text NOT NULL,
	`key` text NOT NULL,
	`value` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`tenant_id`, `key`),
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `drivers` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`full_name` text NOT NULL,
	`license_number` text NOT NULL,
	`phone` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `drivers_tenant_idx` ON `drivers` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `route_fares` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`route_id` text NOT NULL,
	`origin_stop_id` text NOT NULL,
	`destination_stop_id` text NOT NULL,
	`passenger_type` text NOT NULL,
	`price_cents` integer NOT NULL,
	`tax_rate_bps` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`route_id`) REFERENCES `routes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`origin_stop_id`) REFERENCES `route_stops`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`destination_stop_id`) REFERENCES `route_stops`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `route_fares_route_idx` ON `route_fares` (`tenant_id`,`route_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `route_fares_matrix_uq` ON `route_fares` (`route_id`,`origin_stop_id`,`destination_stop_id`,`passenger_type`);--> statement-breakpoint
CREATE TABLE `route_stops` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`route_id` text NOT NULL,
	`stop_name` text NOT NULL,
	`stop_order` integer NOT NULL,
	`estimated_minutes_from_origin` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`route_id`) REFERENCES `routes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `route_stops_route_idx` ON `route_stops` (`tenant_id`,`route_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `route_stops_order_uq` ON `route_stops` (`route_id`,`stop_order`);--> statement-breakpoint
CREATE TABLE `routes` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`origin_name` text NOT NULL,
	`destination_name` text NOT NULL,
	`schedule_mode` text NOT NULL,
	`allows_intermediate_stops` integer DEFAULT false NOT NULL,
	`min_passengers_to_depart` integer DEFAULT 1 NOT NULL,
	`fixed_schedule_cutoff_minutes` integer DEFAULT 15 NOT NULL,
	`driver_commission_bps` integer DEFAULT 0 NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `routes_tenant_idx` ON `routes` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `tenants` (
	`id` text PRIMARY KEY NOT NULL,
	`business_name` text NOT NULL,
	`commercial_name` text NOT NULL,
	`rfc` text NOT NULL,
	`logo_url` text,
	`primary_color` text NOT NULL,
	`active_payment_gateways` text NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text
);
--> statement-breakpoint
CREATE TABLE `tickets` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`trip_id` text NOT NULL,
	`sale_group_id` text NOT NULL,
	`sale_idempotency_key` text NOT NULL,
	`cash_shift_id` text,
	`folio` text NOT NULL,
	`seat_number` integer NOT NULL,
	`origin_stop_id` text NOT NULL,
	`destination_stop_id` text NOT NULL,
	`passenger_name` text NOT NULL,
	`passenger_phone` text,
	`passenger_type` text NOT NULL,
	`price_cents` integer NOT NULL,
	`tax_rate_bps` integer NOT NULL,
	`tax_cents` integer NOT NULL,
	`payment_method` text NOT NULL,
	`payment_status` text NOT NULL,
	`sale_channel` text NOT NULL,
	`status` text NOT NULL,
	`qr_token` text NOT NULL,
	`boarded_at` text,
	`terminal_id` text,
	`created_by_user_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`trip_id`) REFERENCES `trips`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`cash_shift_id`) REFERENCES `cash_shifts`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`origin_stop_id`) REFERENCES `route_stops`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`destination_stop_id`) REFERENCES `route_stops`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`created_by_user_id`) REFERENCES `users`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tickets_tenant_folio_uq` ON `tickets` (`tenant_id`,`folio`);--> statement-breakpoint
CREATE UNIQUE INDEX `tickets_sale_seat_uq` ON `tickets` (`tenant_id`,`sale_idempotency_key`,`seat_number`);--> statement-breakpoint
CREATE INDEX `tickets_trip_seat_idx` ON `tickets` (`trip_id`,`seat_number`);--> statement-breakpoint
CREATE INDEX `tickets_shift_idx` ON `tickets` (`tenant_id`,`cash_shift_id`);--> statement-breakpoint
CREATE TABLE `trip_liquidations` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`trip_id` text NOT NULL,
	`gross_income_cents` integer NOT NULL,
	`fuel_expense_cents` integer NOT NULL,
	`toll_expense_cents` integer NOT NULL,
	`other_expenses_cents` integer NOT NULL,
	`driver_commission_cents` integer NOT NULL,
	`net_delivered_cents` integer NOT NULL,
	`commission_rate_bps` integer NOT NULL,
	`notes` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`trip_id`) REFERENCES `trips`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `trip_liquidations_trip_uq` ON `trip_liquidations` (`tenant_id`,`trip_id`);--> statement-breakpoint
CREATE TABLE `trips` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`route_id` text NOT NULL,
	`vehicle_id` text NOT NULL,
	`driver_id` text,
	`departure_date` text NOT NULL,
	`scheduled_time` text,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`departed_at` text,
	`arrived_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`route_id`) REFERENCES `routes`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`vehicle_id`) REFERENCES `vehicles`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`driver_id`) REFERENCES `drivers`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `trips_tenant_date_idx` ON `trips` (`tenant_id`,`departure_date`);--> statement-breakpoint
CREATE INDEX `trips_route_idx` ON `trips` (`tenant_id`,`route_id`);--> statement-breakpoint
CREATE TABLE `users` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`full_name` text NOT NULL,
	`role` text NOT NULL,
	`pin_hash` text NOT NULL,
	`is_active` integer DEFAULT true NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `users_tenant_idx` ON `users` (`tenant_id`);--> statement-breakpoint
CREATE TABLE `vehicles` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`economic_number` text NOT NULL,
	`plate_number` text NOT NULL,
	`model` text NOT NULL,
	`seat_layout_json` text NOT NULL,
	`total_seats` integer NOT NULL,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`deleted_at` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `vehicles_tenant_idx` ON `vehicles` (`tenant_id`);