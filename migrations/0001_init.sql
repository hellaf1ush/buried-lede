CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  video_id TEXT,
  youtube_url TEXT NOT NULL,
  status TEXT NOT NULL,
  caption_mode TEXT NOT NULL,
  transcript_source TEXT NOT NULL,
  generation_request TEXT,
  normalized_requirements_json TEXT,
  title TEXT,
  prompt_version TEXT NOT NULL,
  model TEXT NOT NULL,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  error_code TEXT,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS sections (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  idx INTEGER NOT NULL,
  title TEXT NOT NULL,
  level INTEGER NOT NULL,
  markdown TEXT NOT NULL,
  start_offset INTEGER NOT NULL,
  end_offset INTEGER NOT NULL,
  transcript_excerpt TEXT,
  section_source TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (job_id) REFERENCES jobs(id)
);

CREATE INDEX IF NOT EXISTS idx_sections_job_id ON sections(job_id);

CREATE TABLE IF NOT EXISTS summaries (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  section_id TEXT NOT NULL,
  who TEXT NOT NULL,
  what TEXT NOT NULL,
  when_text TEXT NOT NULL,
  where_text TEXT NOT NULL,
  why TEXT NOT NULL,
  how TEXT NOT NULL,
  model TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(job_id, section_id),
  FOREIGN KEY (job_id) REFERENCES jobs(id),
  FOREIGN KEY (section_id) REFERENCES sections(id)
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(job_id, seq),
  FOREIGN KEY (job_id) REFERENCES jobs(id)
);

CREATE INDEX IF NOT EXISTS idx_events_job_seq ON events(job_id, seq);

CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  prompt_version TEXT NOT NULL,
  model TEXT NOT NULL,
  case_id TEXT NOT NULL,
  score_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
