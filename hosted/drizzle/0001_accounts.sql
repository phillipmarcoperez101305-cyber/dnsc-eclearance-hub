CREATE TABLE clearance_users (
  email TEXT PRIMARY KEY NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('student','staff','admin')),
  student_id TEXT,
  office TEXT,
  salt TEXT NOT NULL,
  password_hash TEXT NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX clearance_student_account ON clearance_users(student_id) WHERE student_id IS NOT NULL;
--> statement-breakpoint
CREATE TABLE clearance_sessions (
  id TEXT PRIMARY KEY NOT NULL,
  email TEXT NOT NULL REFERENCES clearance_users(email),
  expires INTEGER NOT NULL
);
--> statement-breakpoint
CREATE INDEX clearance_sessions_expiry ON clearance_sessions(expires);
--> statement-breakpoint
CREATE TABLE clearance_login_limits (
  address TEXT NOT NULL,
  minute INTEGER NOT NULL,
  attempts INTEGER NOT NULL,
  PRIMARY KEY (address,minute)
);
--> statement-breakpoint
CREATE TABLE clearance_setup (id INTEGER PRIMARY KEY CHECK(id = 1));
