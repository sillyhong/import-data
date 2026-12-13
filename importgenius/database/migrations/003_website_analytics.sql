CREATE TABLE IF NOT EXISTS website_analytics_events (
  event_id BINARY(32) NOT NULL,
  occurred_at DATETIME NOT NULL,
  visitor_hash BINARY(32) NULL,
  page_path VARCHAR(255) NOT NULL,
  referrer_domain VARCHAR(253) NOT NULL DEFAULT '',
  device_type ENUM('desktop', 'mobile', 'tablet', 'unknown') NOT NULL DEFAULT 'unknown',
  response_status SMALLINT UNSIGNED NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (event_id),
  KEY idx_website_analytics_time (occurred_at),
  KEY idx_website_analytics_time_visitor (occurred_at, visitor_hash),
  KEY idx_website_analytics_page_time (page_path, occurred_at),
  KEY idx_website_analytics_referrer_time (referrer_domain, occurred_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS website_analytics_cursors (
  source_key VARCHAR(160) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  source_path VARCHAR(1024) NOT NULL,
  byte_offset BIGINT UNSIGNED NOT NULL DEFAULT 0,
  generation INT UNSIGNED NOT NULL DEFAULT 0,
  complete TINYINT(1) UNSIGNED NOT NULL DEFAULT 0,
  source_fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  content_fingerprint CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT '',
  tail_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (source_key),
  KEY idx_website_analytics_cursor_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS website_analytics_secrets (
  secret_name VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  secret_value CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (secret_name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS website_analytics_state (
  state_key VARCHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  state_value VARCHAR(255) NOT NULL,
  updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (state_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS website_analytics_visitors (
  visitor_hash BINARY(32) NOT NULL,
  ip_address VARCHAR(45) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  first_seen_at DATETIME NOT NULL,
  last_seen_at DATETIME NOT NULL,
  country_code VARCHAR(2) CHARACTER SET ascii COLLATE ascii_bin NULL,
  country_name VARCHAR(128) NULL,
  region_name VARCHAR(128) NULL,
  city_name VARCHAR(128) NULL,
  geo_status ENUM('pending', 'processing', 'retry', 'resolved', 'unavailable') NOT NULL DEFAULT 'pending',
  geo_attempts SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  geo_last_attempt_at DATETIME NULL,
  geo_retry_after DATETIME NULL,
  geo_error VARCHAR(128) NULL,
  geo_updated_at DATETIME NULL,
  PRIMARY KEY (visitor_hash),
  KEY idx_website_analytics_visitors_ip (ip_address),
  KEY idx_website_analytics_visitors_geo_queue (geo_status, geo_retry_after, first_seen_at),
  KEY idx_website_analytics_visitors_last_seen (last_seen_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS website_analytics_geoip_requests (
  request_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  requested_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  outcome VARCHAR(32) CHARACTER SET ascii COLLATE ascii_bin NOT NULL DEFAULT 'requested',
  PRIMARY KEY (request_id),
  KEY idx_website_analytics_geoip_requests_time (requested_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
