CREATE TABLE `calendar` (
	`id` text PRIMARY KEY NOT NULL,
	`name` text NOT NULL,
	`description` text,
	`color` text,
	`sort_order` integer DEFAULT 0 NOT NULL,
	`is_subscribed` integer DEFAULT true NOT NULL,
	`is_visible` integer DEFAULT true NOT NULL,
	`is_default` integer DEFAULT false NOT NULL,
	`include_in_availability` text DEFAULT 'all' NOT NULL,
	`default_alerts_with_time` text,
	`default_alerts_without_time` text,
	`time_zone` text
);
--> statement-breakpoint
CREATE TABLE `calendar_event` (
	`id` text PRIMARY KEY NOT NULL,
	`uid` text NOT NULL,
	`recurrence_id` text DEFAULT '' NOT NULL,
	`data` text NOT NULL,
	`is_draft` integer DEFAULT false NOT NULL,
	`is_pending` integer DEFAULT false NOT NULL,
	`is_floating` integer DEFAULT false NOT NULL,
	`start_ms` integer,
	`end_ms` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `calendar_event_uid_uq` ON `calendar_event` (`uid`,`recurrence_id`);--> statement-breakpoint
CREATE INDEX `calendar_event_start_idx` ON `calendar_event` (`start_ms`);--> statement-breakpoint
CREATE TABLE `calendar_event_calendar` (
	`event_id` text NOT NULL,
	`calendar_id` text NOT NULL,
	PRIMARY KEY(`event_id`, `calendar_id`)
);
--> statement-breakpoint
CREATE INDEX `calendar_event_calendar_cal_idx` ON `calendar_event_calendar` (`calendar_id`,`event_id`);--> statement-breakpoint
CREATE TABLE `calendar_notification` (
	`id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL,
	`type` text NOT NULL,
	`event_id` text NOT NULL,
	`changed_by_name` text,
	`changed_by_email` text,
	`comment` text,
	`event` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `itip_pending` (
	`email_id` text PRIMARY KEY NOT NULL,
	`blob_id` text NOT NULL,
	`from` text NOT NULL,
	`auth` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE `itip_seen` (
	`uid` text NOT NULL,
	`recurrence_id` text NOT NULL,
	`sender` text NOT NULL,
	`sequence` integer NOT NULL,
	`dtstamp` integer NOT NULL,
	`dkim_domains` text NOT NULL,
	PRIMARY KEY(`uid`, `recurrence_id`, `sender`)
);
