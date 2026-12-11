CREATE TABLE demo_spaces (
  id TEXT PRIMARY KEY NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  data TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE demo_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  space TEXT NOT NULL,
  account TEXT NOT NULL,
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE demo_slips (
  id TEXT PRIMARY KEY NOT NULL,
  space TEXT NOT NULL,
  student TEXT NOT NULL,
  revision INTEGER NOT NULL,
  issued INTEGER NOT NULL,
  expires INTEGER NOT NULL
);
