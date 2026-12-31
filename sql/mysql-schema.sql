-- MySQL 8 schema for QR Attendance System (also auto-applied at startup via src/db.js).

CREATE TABLE IF NOT EXISTS sessions (
  id VARCHAR(64) PRIMARY KEY,
  secret VARCHAR(128) NOT NULL,
  started_at DATETIME(3) NOT NULL,
  ends_at DATETIME(3) NOT NULL,
  minutes INT NOT NULL,
  lat DOUBLE NOT NULL,
  lng DOUBLE NOT NULL,
  radius DOUBLE NOT NULL,
  ended_early_at DATETIME(3) NULL,
  INDEX idx_sessions_active (ended_early_at, ends_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS attendance (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  attendance_date DATE NOT NULL,
  attendance_time VARCHAR(12) NOT NULL,
  punch_type VARCHAR(32) NOT NULL,
  name VARCHAR(100) NOT NULL,
  name_key VARCHAR(100) NOT NULL,
  latitude DOUBLE NOT NULL,
  longitude DOUBLE NOT NULL,
  distance_m INT NOT NULL,
  accuracy_m INT NOT NULL,
  device_id VARCHAR(120) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  CONSTRAINT fk_attendance_session FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
  UNIQUE KEY uniq_attendance_device_punch_day (attendance_date, device_id, punch_type),
  UNIQUE KEY uniq_attendance_name_punch_day (attendance_date, name_key, punch_type),
  INDEX idx_attendance_date (attendance_date, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS holidays (
  holiday_date DATE PRIMARY KEY,
  label VARCHAR(100) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS allowed_employees (
  name_key VARCHAR(100) PRIMARY KEY,
  display_name VARCHAR(100) NOT NULL,
  email VARCHAR(160) NOT NULL DEFAULT '',
  report_token VARCHAR(64) NOT NULL DEFAULT '',
  access_pin VARCHAR(16) NOT NULL DEFAULT '',
  monthly_salary DECIMAL(12,2) NOT NULL DEFAULT 0.00,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_carryforward (
  month_str VARCHAR(7) NOT NULL,
  name_key VARCHAR(100) NOT NULL,
  carry_minutes INT NOT NULL DEFAULT 0,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (month_str, name_key)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS company_settings (
  id TINYINT PRIMARY KEY,
  company_name VARCHAR(120) NOT NULL,
  logo_url VARCHAR(500) NOT NULL DEFAULT '',
  expected_in_time VARCHAR(5) NOT NULL DEFAULT '10:00',
  lunch_min_window_min INT NOT NULL DEFAULT 60,
  standard_shift_min INT NOT NULL DEFAULT 480,
  full_day_min_min INT NOT NULL DEFAULT 450,
  half_day_min_min INT NOT NULL DEFAULT 240,
  half_day_max_min INT NOT NULL DEFAULT 300,
  employee_report_pin VARCHAR(16) NOT NULL DEFAULT '',
  admin_password_hash VARCHAR(255) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  action VARCHAR(64) NOT NULL,
  details VARCHAR(500) NOT NULL,
  actor VARCHAR(64) NOT NULL DEFAULT 'admin',
  ip_address VARCHAR(64) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_audit_created (created_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS employee_queries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  employee_name VARCHAR(100) NOT NULL,
  name_key VARCHAR(100) NOT NULL,
  message VARCHAR(300) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  session_id VARCHAR(64) NOT NULL DEFAULT '',
  device_id VARCHAR(120) NOT NULL DEFAULT '',
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  INDEX idx_queries_status_created (status, created_at, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
