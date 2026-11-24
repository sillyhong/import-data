-- Explicit initialization only. Does not alter any trade or robot tables.
CREATE TABLE IF NOT EXISTS lead_enrichment_jobs (
  job_id VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL PRIMARY KEY,
  job_json JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_enrichment_cache (
  cache_key CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  value_json JSON NOT NULL,
  expires_at_ms BIGINT UNSIGNED NOT NULL
) ENGINE=InnoDB;

CREATE TABLE IF NOT EXISTS lead_enrichment_usage (
  usage_day CHAR(10) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  kind VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  request_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
  keys_json JSON NOT NULL,
  PRIMARY KEY (usage_day, kind)
) ENGINE=InnoDB;
