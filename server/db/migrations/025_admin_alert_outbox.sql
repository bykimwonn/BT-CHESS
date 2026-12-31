-- A durable queue for operator alerts.
--
-- An alert is sent from inside a player's request: a deposit request, a support
-- message, a National ID. Sending it inline is the wrong shape on a serverless
-- host, where the function may be frozen the moment the response ends, taking a
-- half-finished SMTP conversation with it. The row is the promise: it is written
-- before the mail is attempted, so an alert survives a process that dies
-- mid-send and is retried by the maintenance pass until it goes out.
--
-- `status` is deliberately small and boring:
--   queued — written, not yet confirmed by the transport;
--   sent   — the transport accepted it;
--   failed — retried `attempts` times and given up on, kept for the operator.
CREATE TABLE IF NOT EXISTS admin_alert_queue (
  id UUID PRIMARY KEY,
  recipient TEXT NOT NULL,
  subject TEXT NOT NULL,
  body TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'sent', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);

-- The drain reads the oldest queued rows, and the operator screen counts them.
CREATE INDEX IF NOT EXISTS admin_alert_queue_status_idx
  ON admin_alert_queue (status, created_at);

-- Repeat alerts of the same subject body are collapsed inside a short window, so
-- an event storm (many tier changes at once) cannot become a mail storm.
CREATE INDEX IF NOT EXISTS admin_alert_queue_dedupe_idx
  ON admin_alert_queue (created_at DESC, subject);
