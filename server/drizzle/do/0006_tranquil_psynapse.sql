CREATE TABLE `push_email` (
	`subscription_id` text NOT NULL,
	`email_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`subscription_id`, `email_id`),
	FOREIGN KEY (`subscription_id`) REFERENCES `push_subscription`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `push_email_created_idx` ON `push_email` (`created_at`);--> statement-breakpoint
CREATE TABLE `push_subscription` (
	`id` text PRIMARY KEY NOT NULL,
	`credential` text NOT NULL,
	`device_client_id` text NOT NULL,
	`url` text NOT NULL,
	`verification_code` text NOT NULL,
	`verified` integer DEFAULT false NOT NULL,
	`verify_pending` integer DEFAULT true NOT NULL,
	`expires` integer NOT NULL,
	`lifetime` integer NOT NULL,
	`types` text,
	`email_push` text,
	`sent_state` text NOT NULL,
	`state_due` integer,
	`last_state_at` integer DEFAULT 0 NOT NULL,
	`failures` integer DEFAULT 0 NOT NULL,
	`retry_at` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL
);
