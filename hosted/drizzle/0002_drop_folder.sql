CREATE TABLE clearance_drop_files (
  id TEXT PRIMARY KEY NOT NULL,
  filename TEXT NOT NULL,
  payload BLOB NOT NULL,
  manifest TEXT NOT NULL,
  owner TEXT NOT NULL,
  created TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('queued','archived','quarantined')),
  reason TEXT
);
