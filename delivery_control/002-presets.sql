CREATE TABLE ledger_identity (
  id TEXT PRIMARY KEY CHECK(length(id)>0)
);
CREATE TABLE preset (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
  latest_version INTEGER NOT NULL CHECK(latest_version>0),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1))
);
CREATE TABLE preset_version (
  preset_id TEXT NOT NULL REFERENCES preset(id),
  version INTEGER NOT NULL CHECK(version>0),
  policy_revision INTEGER NOT NULL UNIQUE REFERENCES policy(revision),
  PRIMARY KEY(preset_id,version)
);
CREATE TABLE session_binding (
  task_id TEXT PRIMARY KEY REFERENCES task(id),
  preset_id TEXT NOT NULL, version INTEGER NOT NULL,
  policy_hash TEXT NOT NULL,
  FOREIGN KEY(preset_id,version) REFERENCES preset_version(preset_id,version)
);
