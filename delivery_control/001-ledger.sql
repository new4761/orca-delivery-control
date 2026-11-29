CREATE TABLE goal (
  id TEXT PRIMARY KEY, singleton INTEGER NOT NULL UNIQUE CHECK(singleton=1),
  item TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, scope TEXT NOT NULL, done_means TEXT NOT NULL,
  phase TEXT NOT NULL, status TEXT NOT NULL, item_version INTEGER NOT NULL, slice TEXT,
  pr TEXT, verification TEXT, implementation TEXT, paused INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE task (
  id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goal(id), slice TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('leader','worker')), assignee TEXT NOT NULL,
  worktree TEXT NOT NULL, branch TEXT NOT NULL, environment TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX task_slot ON task(goal_id,role) WHERE active=1;
CREATE TABLE reservation (
  resource TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goal(id), task_id TEXT REFERENCES task(id)
);
CREATE TABLE policy (
  revision INTEGER PRIMARY KEY, body TEXT NOT NULL, hash TEXT NOT NULL, approved_at REAL
);
CREATE TABLE pointer (name TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE dispatch (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id), epoch INTEGER NOT NULL,
  model TEXT NOT NULL, binding TEXT NOT NULL, policy_revision INTEGER NOT NULL REFERENCES policy(revision),
  worktree TEXT NOT NULL, context TEXT UNIQUE, acquired REAL, clock_basis REAL,
  state TEXT NOT NULL, receipt TEXT, UNIQUE(task_id, epoch)
);
CREATE UNIQUE INDEX dispatch_open ON dispatch(task_id)
  WHERE state IN ('pending','unknown','live','fence_pending','suspended');
CREATE TABLE checkpoint (
  id TEXT PRIMARY KEY, dispatch_id TEXT NOT NULL REFERENCES dispatch(id), created REAL NOT NULL,
  phase TEXT NOT NULL, evidence TEXT NOT NULL, item_version INTEGER NOT NULL, inbox_cursor INTEGER NOT NULL
);
CREATE TABLE continuation (
  id TEXT PRIMARY KEY, checkpoint_id TEXT UNIQUE NOT NULL REFERENCES checkpoint(id),
  dispatch_id TEXT UNIQUE NOT NULL REFERENCES dispatch(id), cause TEXT NOT NULL,
  state TEXT NOT NULL, claimed_by TEXT REFERENCES dispatch(id), proof TEXT
);
CREATE TABLE wait (
  id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goal(id), kind TEXT NOT NULL,
  target TEXT NOT NULL, reason TEXT NOT NULL, next_due REAL, active INTEGER NOT NULL,
  item_version INTEGER NOT NULL, deadline REAL
);
CREATE UNIQUE INDEX wait_target ON wait(goal_id,kind,target) WHERE active=1;
CREATE TABLE inbox (
  seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL REFERENCES task(id),
  event_id TEXT UNIQUE NOT NULL, body TEXT NOT NULL
);
CREATE TABLE wake (
  id TEXT PRIMARY KEY, target TEXT NOT NULL, accepted INTEGER NOT NULL, observed REAL NOT NULL
);
CREATE TABLE action (
  id TEXT PRIMARY KEY, goal_id TEXT NOT NULL REFERENCES goal(id), dispatch_id TEXT NOT NULL REFERENCES dispatch(id),
  slice TEXT NOT NULL, kind TEXT NOT NULL, target TEXT NOT NULL, arguments TEXT NOT NULL,
  hash TEXT NOT NULL, item_version INTEGER NOT NULL, state TEXT NOT NULL, receipt TEXT
);
CREATE TABLE approval (
  action_id TEXT PRIMARY KEY REFERENCES action(id), owner TEXT NOT NULL, hash TEXT NOT NULL,
  item_version INTEGER NOT NULL, decided REAL NOT NULL, expires REAL NOT NULL, state TEXT NOT NULL
);
CREATE TABLE observation (
  id TEXT PRIMARY KEY, body TEXT NOT NULL, observed REAL NOT NULL, expires REAL NOT NULL
);
CREATE TABLE history (
  seq INTEGER PRIMARY KEY, ts REAL NOT NULL, event TEXT NOT NULL,
  target TEXT NOT NULL, detail TEXT NOT NULL, digest TEXT NOT NULL
);
CREATE TABLE poll (
  name TEXT PRIMARY KEY, failures INTEGER NOT NULL, due REAL NOT NULL, last_success REAL, reason TEXT
);
