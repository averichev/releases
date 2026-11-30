CREATE TABLE application_download_days (
    application_id TEXT NOT NULL REFERENCES applications(id) ON DELETE CASCADE,
    day TEXT NOT NULL CHECK (day IS date(day, '+0 days')),
    download_count INTEGER NOT NULL CHECK (typeof(download_count) = 'integer' AND download_count >= 0),
    PRIMARY KEY (application_id, day)
) WITHOUT ROWID;

-- The first row marks the start of known daily history, even with no downloads.
-- Counts accumulated before this migration have no known date.
INSERT INTO application_download_days (application_id, day, download_count)
SELECT id, date('now'), 0 FROM applications;

CREATE TRIGGER applications_start_download_history AFTER INSERT ON applications
BEGIN
    INSERT INTO application_download_days (application_id, day, download_count)
    VALUES (NEW.id, date(NEW.created_at, 'unixepoch'), 0);
END;
