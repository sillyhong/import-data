CREATE TABLE IF NOT EXISTS iy_importinfo_enrichment (
  entity_id BIGINT UNSIGNED NOT NULL,
  profile_url VARCHAR(512) NULL,
  last_request_url VARCHAR(2048) NULL,
  status ENUM('pending', 'processing', 'success', 'not_found', 'no_match', 'failed', 'blocked') NOT NULL DEFAULT 'pending',
  last_shipment_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  records_count INT UNSIGNED NOT NULL DEFAULT 0,
  matched_count INT UNSIGNED NOT NULL DEFAULT 0,
  total_records_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
  total_matched_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  started_at DATETIME NULL,
  finished_at DATETIME NULL,
  next_attempt_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (entity_id),
  KEY idx_iy_importinfo_queue (status, next_attempt_at, entity_id),
  CONSTRAINT fk_iy_importinfo_entity FOREIGN KEY (entity_id)
    REFERENCES iy_entities(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
