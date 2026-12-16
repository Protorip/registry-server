ALTER TABLE scopes ADD COLUMN upstream_origin TEXT;
--> statement-breakpoint
ALTER TABLE modules ADD COLUMN upstream_origin TEXT;
--> statement-breakpoint
CREATE TABLE new_commits (
  id TEXT PRIMARY KEY NOT NULL, module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  digest_type INTEGER NOT NULL, digest_value TEXT NOT NULL, source_control_url TEXT,
  created_by_user_id TEXT, create_time INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
INSERT INTO new_commits SELECT * FROM commits;
--> statement-breakpoint
CREATE TABLE new_labels (
  id TEXT PRIMARY KEY NOT NULL, module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  name TEXT NOT NULL, commit_id TEXT NOT NULL REFERENCES new_commits(id), archive_time INTEGER,
  updated_by_user_id TEXT, create_time INTEGER NOT NULL, update_time INTEGER NOT NULL,
  upstream_checked_at INTEGER,
  UNIQUE(module_id, name)
) STRICT;
--> statement-breakpoint
INSERT INTO new_labels (
  id, module_id, name, commit_id, archive_time, updated_by_user_id, create_time, update_time
) SELECT id, module_id, name, commit_id, archive_time, updated_by_user_id, create_time, update_time
FROM labels;
--> statement-breakpoint
CREATE TABLE new_label_events (
  id TEXT PRIMARY KEY NOT NULL, label_id TEXT NOT NULL REFERENCES new_labels(id) ON DELETE CASCADE,
  commit_id TEXT NOT NULL REFERENCES new_commits(id), action TEXT NOT NULL, user_id TEXT,
  create_time INTEGER NOT NULL
) STRICT;
--> statement-breakpoint
INSERT INTO new_label_events SELECT * FROM label_events;
--> statement-breakpoint
CREATE TABLE new_commit_dependencies (
  commit_id TEXT NOT NULL REFERENCES new_commits(id) ON DELETE CASCADE,
  dep_commit_id TEXT NOT NULL REFERENCES new_commits(id) DEFERRABLE INITIALLY DEFERRED,
  dep_registry TEXT NOT NULL, dep_owner TEXT NOT NULL, dep_module TEXT NOT NULL, dep_digest TEXT,
  PRIMARY KEY(commit_id, dep_commit_id)
) STRICT;
--> statement-breakpoint
INSERT INTO new_commit_dependencies SELECT * FROM commit_dependencies;
--> statement-breakpoint
DROP TABLE commit_dependencies;
--> statement-breakpoint
DROP TABLE label_events;
--> statement-breakpoint
DROP TABLE labels;
--> statement-breakpoint
DROP TABLE commits;
--> statement-breakpoint
ALTER TABLE new_commits RENAME TO commits;
--> statement-breakpoint
ALTER TABLE new_labels RENAME TO labels;
--> statement-breakpoint
ALTER TABLE new_label_events RENAME TO label_events;
--> statement-breakpoint
ALTER TABLE new_commit_dependencies RENAME TO commit_dependencies;
--> statement-breakpoint
CREATE INDEX commits_module_digest ON commits(module_id, digest_value);
--> statement-breakpoint
CREATE INDEX commit_dependencies_target ON commit_dependencies(dep_commit_id);
--> statement-breakpoint
CREATE INDEX label_events_history ON label_events(label_id, create_time);
