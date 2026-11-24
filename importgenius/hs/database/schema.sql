-- {{COMPANY_ID_TYPE}} is replaced only after INFORMATION_SCHEMA validation.
CREATE TABLE IF NOT EXISTS ig_hs_releases (
  release_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL PRIMARY KEY,
  source_url VARCHAR(2048) NOT NULL,
  sha256 CHAR(64) CHARACTER SET ascii NOT NULL,
  downloaded_at DATETIME(3) NOT NULL,
  node_count INT UNSIGNED NOT NULL,
  active TINYINT UNSIGNED NOT NULL DEFAULT 0,
  metadata_json JSON NOT NULL,
  KEY idx_ig_hs_active (active)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_tariff_nodes (
  release_id VARCHAR(96) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  node_index INT UNSIGNED NOT NULL,
  code VARCHAR(16) CHARACTER SET ascii NULL,
  node_json JSON NOT NULL,
  PRIMARY KEY (release_id, node_index),
  KEY idx_ig_hs_node_code (release_id, code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_scan_state (
  scan_key VARCHAR(32) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  cursor_id {{COMPANY_ID_TYPE}} NOT NULL DEFAULT 0,
  high_water_id {{COMPANY_ID_TYPE}} NOT NULL DEFAULT 0,
  release_id VARCHAR(96) CHARACTER SET ascii NOT NULL,
  classifier_version VARCHAR(128) CHARACTER SET ascii NOT NULL,
  scan_complete TINYINT UNSIGNED NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_dirty (
  company_id {{COMPANY_ID_TYPE}} NOT NULL PRIMARY KEY,
  generation BIGINT UNSIGNED NOT NULL DEFAULT 1,
  reason VARCHAR(32) CHARACTER SET ascii NOT NULL,
  queued_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  not_before DATETIME(3) NULL,
  last_error VARCHAR(512) NULL,
  KEY idx_ig_hs_dirty_ready (not_before, company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_jobs (
  job_key CHAR(64) CHARACTER SET ascii NOT NULL PRIMARY KEY,
  company_id {{COMPANY_ID_TYPE}} NOT NULL,
  input_hash CHAR(64) CHARACTER SET ascii NOT NULL,
  release_id VARCHAR(96) CHARACTER SET ascii NOT NULL,
  classifier_version VARCHAR(128) CHARACTER SET ascii NOT NULL,
  status VARCHAR(24) CHARACTER SET ascii NOT NULL,
  attempts INT UNSIGNED NOT NULL DEFAULT 1,
  result_json JSON NULL,
  last_error VARCHAR(512) NULL,
  started_at DATETIME(3) NOT NULL,
  finished_at DATETIME(3) NULL,
  KEY idx_ig_hs_job_company (company_id, started_at),
  KEY idx_ig_hs_job_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_assessments (
  job_key CHAR(64) CHARACTER SET ascii NOT NULL,
  company_id {{COMPANY_ID_TYPE}} NOT NULL,
  evidence_index INT UNSIGNED NOT NULL,
  evidence_id VARCHAR(128) CHARACTER SET ascii NOT NULL,
  assessment_json JSON NOT NULL,
  assessed_at DATETIME(3) NOT NULL,
  PRIMARY KEY (job_key, evidence_index),
  KEY idx_ig_hs_evidence_company (company_id, job_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_company_profiles (
  company_id {{COMPANY_ID_TYPE}} NOT NULL PRIMARY KEY,
  current_job_key CHAR(64) CHARACTER SET ascii NULL,
  input_hash CHAR(64) CHARACTER SET ascii NULL,
  release_id VARCHAR(96) CHARACTER SET ascii NULL,
  classifier_version VARCHAR(128) CHARACTER SET ascii NULL,
  status VARCHAR(24) CHARACTER SET ascii NOT NULL,
  profile_json JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_ig_hs_profile_status (status, company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ig_hs_company_codes (
  company_id {{COMPANY_ID_TYPE}} NOT NULL,
  hs6 CHAR(6) CHARACTER SET ascii NOT NULL,
  status VARCHAR(24) CHARACTER SET ascii NOT NULL,
  shipment_count INT UNSIGNED NOT NULL DEFAULT 0,
  last_seen VARCHAR(64) NULL,
  description TEXT NULL,
  code_json JSON NOT NULL,
  PRIMARY KEY (company_id, hs6),
  KEY idx_ig_hs_code_company (hs6, company_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
