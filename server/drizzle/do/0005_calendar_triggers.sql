-- Hand-written (drizzle-kit generate --custom): change-log triggers for the calendar tables.

CREATE TRIGGER `calendar_ai` AFTER INSERT ON `calendar` BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('Calendar', NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `calendar_au` AFTER UPDATE ON `calendar` BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('Calendar', NEW.id, 'updated');
END;
--> statement-breakpoint
CREATE TRIGGER `calendar_ad` AFTER DELETE ON `calendar` BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('Calendar', OLD.id, 'destroyed');
END;
--> statement-breakpoint
-- Pending invitations stay out of the log: to a client the event is created once it is answered.
CREATE TRIGGER `calendar_event_ai` AFTER INSERT ON `calendar_event` WHEN NEW.is_pending = 0 BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('CalendarEvent', NEW.id, 'created');
END;
--> statement-breakpoint
-- A change of calendarIds alone also goes through an UPDATE of the event row.
CREATE TRIGGER `calendar_event_au` AFTER UPDATE ON `calendar_event` WHEN NEW.is_pending = 0 BEGIN
	INSERT INTO change_log (type, object_id, kind)
	VALUES ('CalendarEvent', NEW.id, iif(OLD.is_pending = 1, 'created', 'updated'));
END;
--> statement-breakpoint
CREATE TRIGGER `calendar_event_ad` AFTER DELETE ON `calendar_event` BEGIN
	INSERT INTO change_log (type, object_id, kind)
	SELECT 'CalendarEvent', OLD.id, 'destroyed' WHERE OLD.is_pending = 0;
	DELETE FROM calendar_event_calendar WHERE event_id = OLD.id;
	DELETE FROM calendar_notification WHERE event_id = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER `calendar_notification_ai` AFTER INSERT ON `calendar_notification` BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('CalendarEventNotification', NEW.id, 'created');
END;
--> statement-breakpoint
CREATE TRIGGER `calendar_notification_ad` AFTER DELETE ON `calendar_notification` BEGIN
	INSERT INTO change_log (type, object_id, kind) VALUES ('CalendarEventNotification', OLD.id, 'destroyed');
END;
