CREATE TABLE IF NOT EXISTS leads (
  id INT AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(100),
  phone VARCHAR(20) NOT NULL UNIQUE,
  source VARCHAR(100),
  notes TEXT,
  status ENUM('new','follow_up','interested','closed','exhausted') NOT NULL DEFAULT 'new',
  attempts INT NOT NULL DEFAULT 0,
  next_call_at DATETIME NULL,
  in_call TINYINT NOT NULL DEFAULT 0,
  call_started_at DATETIME NULL,
  last_outcome VARCHAR(30),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX (status, next_call_at)
);

CREATE TABLE IF NOT EXISTS calls (
  id INT AUTO_INCREMENT PRIMARY KEY,
  lead_id INT NOT NULL,
  attempt INT NOT NULL,
  twilio_sid VARCHAR(40),
  status VARCHAR(20),            -- dialing, completed, busy, no-answer, failed, canceled
  duration_sec INT DEFAULT 0,
  outcome VARCHAR(30),           -- interested, callback, not_interested, wrong_number, do_not_call, voicemail
  notes TEXT,
  callback_at DATETIME NULL,
  transcript MEDIUMTEXT,
  started_at DATETIME,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX (lead_id)
);
