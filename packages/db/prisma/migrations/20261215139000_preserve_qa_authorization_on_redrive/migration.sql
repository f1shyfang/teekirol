BEGIN;

-- A scheduling receipt is an audit fact, not new conversational input. Keep it
-- in the lifecycle history without running source capture for any of its changes.
DROP TRIGGER "Analytics_capture_lifecycle" ON "AnalyticsLifecycleEvent";
CREATE TRIGGER "Analytics_capture_lifecycle_insert"
  AFTER INSERT ON "AnalyticsLifecycleEvent"
  FOR EACH ROW
  WHEN (NEW."kind" <> 'regrade_requested' OR NEW."authority" <> 'analytics_redrive')
  EXECUTE FUNCTION "Analytics_capture_row"('lifecycle_changed', 'eventId', '');
CREATE TRIGGER "Analytics_capture_lifecycle_update"
  AFTER UPDATE ON "AnalyticsLifecycleEvent"
  FOR EACH ROW
  WHEN (NEW."kind" <> 'regrade_requested' OR NEW."authority" <> 'analytics_redrive')
  EXECUTE FUNCTION "Analytics_capture_row"('lifecycle_changed', 'eventId', '');
CREATE TRIGGER "Analytics_capture_lifecycle_delete"
  AFTER DELETE ON "AnalyticsLifecycleEvent"
  FOR EACH ROW
  WHEN (OLD."kind" <> 'regrade_requested' OR OLD."authority" <> 'analytics_redrive')
  EXECUTE FUNCTION "Analytics_capture_row"('lifecycle_changed', 'eventId', '');

COMMIT;
