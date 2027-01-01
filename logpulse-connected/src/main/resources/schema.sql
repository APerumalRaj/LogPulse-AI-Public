CREATE TABLE IF NOT EXISTS lp_rule (
    rule_layer VARCHAR(12) NOT NULL,
    owner_key VARCHAR(64) NOT NULL,
    family VARCHAR(64) NOT NULL,
    next_check VARCHAR(16) NOT NULL,
    reviewed BOOLEAN NOT NULL,
    PRIMARY KEY (rule_layer, owner_key, family)
);
INSERT INTO lp_rule (rule_layer, owner_key, family, next_check, reviewed)
SELECT 'GLOBAL', '*', 'Cover premium apportionment', 'KEYS', TRUE
WHERE NOT EXISTS (SELECT 1 FROM lp_rule WHERE rule_layer='GLOBAL' AND owner_key='*'
                  AND family='Cover premium apportionment');
INSERT INTO lp_rule (rule_layer, owner_key, family, next_check, reviewed)
SELECT 'SITE', 'SYNTHETIC:TEST:LAB_BETA', 'Cover premium apportionment', 'COUNTS', TRUE
WHERE NOT EXISTS (SELECT 1 FROM lp_rule WHERE rule_layer='SITE' AND owner_key='SYNTHETIC:TEST:LAB_BETA'
                  AND family='Cover premium apportionment');

CREATE TABLE IF NOT EXISTS lp_collection (
    scope VARCHAR(64) PRIMARY KEY,
    quality VARCHAR(16) NOT NULL,
    poll_path VARCHAR(16) NOT NULL,
    checked_at TIMESTAMP WITH TIME ZONE NOT NULL,
    completed_at TIMESTAMP WITH TIME ZONE,
    window_start TIMESTAMP(9),
    window_end TIMESTAMP(9),
    complete_through TIMESTAMP(9),
    rows_read INT NOT NULL,
    added INT NOT NULL,
    late INT NOT NULL,
    ambiguous BOOLEAN NOT NULL,
    note VARCHAR(240) NOT NULL,
    key_tag VARCHAR(64)
);
CREATE TABLE IF NOT EXISTS lp_monitor_profile (
    scope VARCHAR(64) PRIMARY KEY,
    identity_hash CHAR(64) NOT NULL
);
CREATE TABLE IF NOT EXISTS lp_event (
    scope VARCHAR(64) NOT NULL,
    source_key VARCHAR(160) NOT NULL,
    event_time TIMESTAMP(9) NOT NULL,
    fingerprint VARCHAR(64),
    leading_code VARCHAR(12),
    app_codes VARCHAR(32) NOT NULL,
    category VARCHAR(24) NOT NULL,
    classification VARCHAR(16) NOT NULL,
    masked_label VARCHAR(40),
    late BOOLEAN NOT NULL,
    PRIMARY KEY (scope, source_key)
);
CREATE INDEX IF NOT EXISTS lp_event_by_time ON lp_event(scope, event_time);
CREATE TABLE IF NOT EXISTS lp_incident (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    family VARCHAR(64) NOT NULL,
    episode INT NOT NULL,
    review_state VARCHAR(16) NOT NULL,
    first_seen TIMESTAMP(9) NOT NULL,
    last_seen TIMESTAMP(9) NOT NULL,
    next_reminder TIMESTAMP(9) NOT NULL,
    rule_origin VARCHAR(12) NOT NULL,
    next_check VARCHAR(16) NOT NULL,
    UNIQUE (scope, family, episode),
    UNIQUE (scope, id)
);
CREATE TABLE IF NOT EXISTS lp_member (
    scope VARCHAR(64) NOT NULL,
    source_key VARCHAR(160) NOT NULL,
    incident_id BIGINT NOT NULL,
    PRIMARY KEY (scope, source_key),
    FOREIGN KEY (scope, source_key) REFERENCES lp_event(scope, source_key),
    FOREIGN KEY (scope, incident_id) REFERENCES lp_incident(scope, id)
);
CREATE INDEX IF NOT EXISTS lp_member_by_incident ON lp_member(incident_id);
CREATE TABLE IF NOT EXISTS lp_history (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id BIGINT NOT NULL REFERENCES lp_incident(id),
    review_state VARCHAR(16) NOT NULL,
    changed_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE TABLE IF NOT EXISTS lp_outbox (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id BIGINT NOT NULL REFERENCES lp_incident(id),
    reminder_slot INT NOT NULL,
    delivery_state VARCHAR(16) NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL,
    UNIQUE (incident_id, reminder_slot)
);
CREATE TABLE IF NOT EXISTS lp_generation (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    incident_id BIGINT NOT NULL REFERENCES lp_incident(id),
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    preflight BOOLEAN NOT NULL,
    occurrences INT NOT NULL,
    labels INT NOT NULL,
    evidence_level INT NOT NULL,
    outcome VARCHAR(32) NOT NULL,
    latency_ms BIGINT NOT NULL,
    summary VARCHAR(200),
    hypothesis VARCHAR(200),
    missing_evidence VARCHAR(200),
    suggested_check VARCHAR(200)
);

-- Additive, local H2 migration. NULL operation denotes a pre-upgrade extraction, not reviewed for disclosure.
ALTER TABLE lp_generation ADD COLUMN IF NOT EXISTS provider_origin VARCHAR(24);
ALTER TABLE lp_generation ADD COLUMN IF NOT EXISTS evidence_binding VARCHAR(160);
ALTER TABLE lp_incident ADD COLUMN IF NOT EXISTS resolved_through TIMESTAMP(9);
ALTER TABLE lp_event ADD COLUMN IF NOT EXISTS operation_code VARCHAR(32);
ALTER TABLE lp_event ADD COLUMN IF NOT EXISTS signal_tags VARCHAR(512);
ALTER TABLE lp_event ADD COLUMN IF NOT EXISTS first_observed_at TIMESTAMP WITH TIME ZONE;
ALTER TABLE lp_event ADD COLUMN IF NOT EXISTS observed_via VARCHAR(16);
CREATE TABLE IF NOT EXISTS lp_triage_rule (
    rule_layer VARCHAR(12) NOT NULL,
    owner_key VARCHAR(64) NOT NULL,
    operation_code VARCHAR(32) NOT NULL,
    signal_tag VARCHAR(40) NOT NULL,
    rule_version INT NOT NULL CHECK (rule_version > 0),
    min_priority VARCHAR(16) NOT NULL,
    expected_validation BOOLEAN NOT NULL,
    attention_required BOOLEAN NOT NULL,
    reviewed BOOLEAN NOT NULL,
    PRIMARY KEY (rule_layer, owner_key, operation_code, signal_tag)
);
INSERT INTO lp_triage_rule
SELECT 'SITE', 'SYNTHETIC:TEST:LAB_TRIAGE', 'POLICY_APPROVAL', 'REQUIRED_FIELD', 1, 'LOW', TRUE, FALSE, TRUE
WHERE NOT EXISTS (SELECT 1 FROM lp_triage_rule WHERE rule_layer='SITE' AND owner_key='SYNTHETIC:TEST:LAB_TRIAGE'
                  AND operation_code='POLICY_APPROVAL' AND signal_tag='REQUIRED_FIELD');

CREATE TABLE IF NOT EXISTS lp_triage_head (
    incident_id BIGINT PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    evidence_revision BIGINT NOT NULL,
    rule_version VARCHAR(120) NOT NULL,
    fact_stamp CHAR(64) NOT NULL,
    review_version INT NOT NULL,
    urgent BOOLEAN NOT NULL,
    priority VARCHAR(16) NOT NULL,
    route VARCHAR(24) NOT NULL,
    FOREIGN KEY (scope, incident_id) REFERENCES lp_incident(scope, id)
);
CREATE TABLE IF NOT EXISTS lp_triage_review (
    incident_id BIGINT NOT NULL,
    scope VARCHAR(64) NOT NULL,
    evidence_revision BIGINT NOT NULL,
    review_version INT NOT NULL,
    rule_version VARCHAR(120) NOT NULL,
    change_kind VARCHAR(16) NOT NULL,
    recorded_at TIMESTAMP WITH TIME ZONE NOT NULL,
    reviewer VARCHAR(32) NOT NULL,
    review_json CLOB NOT NULL,
    PRIMARY KEY (incident_id, evidence_revision, review_version),
    FOREIGN KEY (scope, incident_id) REFERENCES lp_incident(scope, id)
);

CREATE TABLE IF NOT EXISTS lp_blind_baseline (
    scope VARCHAR(64) NOT NULL,
    source_key VARCHAR(160) NOT NULL,
    PRIMARY KEY (scope, source_key)
);
ALTER TABLE lp_monitor_profile ADD COLUMN IF NOT EXISTS release_hash CHAR(64);
ALTER TABLE lp_monitor_profile ADD COLUMN IF NOT EXISTS key_tag CHAR(64);
ALTER TABLE lp_monitor_profile ADD COLUMN IF NOT EXISTS field_digests VARCHAR(2048);
ALTER TABLE lp_event ADD COLUMN IF NOT EXISTS stack_frames VARCHAR(1024);
CREATE TABLE IF NOT EXISTS lp_live_budget (
    run_id VARCHAR(64) PRIMARY KEY,
    alias VARCHAR(32) NOT NULL,
    expires_utc BIGINT NOT NULL,
    max_calls INT NOT NULL,
    used_calls INT NOT NULL,
    updated_at TIMESTAMP WITH TIME ZONE NOT NULL
);
CREATE TABLE IF NOT EXISTS lp_custom_rule (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    match_code VARCHAR(64) NOT NULL,
    category VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    route VARCHAR(32) NOT NULL,
    recommended_action VARCHAR(240) NOT NULL,
    source VARCHAR(24) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL,
    UNIQUE (scope, match_code)
);
ALTER TABLE lp_custom_rule ADD COLUMN IF NOT EXISTS site VARCHAR(32) DEFAULT 'ALL';
CREATE TABLE IF NOT EXISTS lp_site_rule (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    site VARCHAR(32) NOT NULL DEFAULT 'ALL',
    match_code VARCHAR(64) NOT NULL,
    category VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    route VARCHAR(32) NOT NULL,
    recommended_action VARCHAR(240) NOT NULL,
    source VARCHAR(24) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMP WITH TIME ZONE NOT NULL,
    UNIQUE (scope, site, match_code)
);
INSERT INTO lp_site_rule (scope, site, match_code, category, severity, route, recommended_action, source, enabled, created_at)
SELECT scope, COALESCE(site, 'ALL'), match_code, category, severity, route, recommended_action, source, enabled, created_at
FROM lp_custom_rule old
WHERE NOT EXISTS (
    SELECT 1 FROM lp_site_rule cur
    WHERE cur.scope = old.scope AND cur.site = COALESCE(old.site, 'ALL') AND cur.match_code = old.match_code
);
CREATE TABLE IF NOT EXISTS lp_mail_dispatch (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    incident_id BIGINT NOT NULL,
    severity VARCHAR(16) NOT NULL,
    recipient VARCHAR(160) NOT NULL,
    subject VARCHAR(200) NOT NULL,
    mode VARCHAR(24) NOT NULL,
    status VARCHAR(24) NOT NULL,
    detail VARCHAR(240) NOT NULL,
    sent_at TIMESTAMP WITH TIME ZONE NOT NULL
);
ALTER TABLE lp_mail_dispatch ADD COLUMN IF NOT EXISTS investigation_id VARCHAR(64) DEFAULT '';
CREATE TABLE IF NOT EXISTS lp_rca_history (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    signature_key VARCHAR(120) NOT NULL,
    site VARCHAR(32) NOT NULL,
    classification VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    route VARCHAR(32) NOT NULL,
    rca_summary VARCHAR(400) NOT NULL,
    recommended_action VARCHAR(320) NOT NULL,
    source VARCHAR(32) NOT NULL,
    hit_count INT NOT NULL DEFAULT 1,
    last_used_at TIMESTAMP WITH TIME ZONE NOT NULL,
    UNIQUE (scope, signature_key)
);
CREATE TABLE IF NOT EXISTS lp_rca_cache (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    site VARCHAR(32) NOT NULL,
    signature_key VARCHAR(120) NOT NULL,
    classification VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    route VARCHAR(32) NOT NULL,
    rca_summary VARCHAR(400) NOT NULL,
    recommended_action VARCHAR(320) NOT NULL,
    source VARCHAR(32) NOT NULL,
    hit_count INT NOT NULL DEFAULT 1,
    last_used_at TIMESTAMP WITH TIME ZONE NOT NULL,
    UNIQUE (scope, site, signature_key)
);
CREATE TABLE IF NOT EXISTS lp_db_recon_run (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    check_name VARCHAR(64) NOT NULL,
    table_name VARCHAR(64) NOT NULL,
    env_mode VARCHAR(24) NOT NULL,
    records_found INT NOT NULL,
    severity VARCHAR(16) NOT NULL,
    alert_status VARCHAR(32) NOT NULL,
    summary VARCHAR(320) NOT NULL,
    checked_at TIMESTAMP WITH TIME ZONE NOT NULL
);
ALTER TABLE lp_db_recon_run ADD COLUMN IF NOT EXISTS sql_engine VARCHAR(32) DEFAULT 'H2_DEMO_MIRROR';
ALTER TABLE lp_db_recon_run ADD COLUMN IF NOT EXISTS query_ms BIGINT DEFAULT 0;

CREATE TABLE IF NOT EXISTS lp_server_log_event (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    scope VARCHAR(64) NOT NULL,
    site VARCHAR(32) NOT NULL,
    env_mode VARCHAR(24) NOT NULL,
    signature_key VARCHAR(120) NOT NULL,
    classification VARCHAR(32) NOT NULL,
    severity VARCHAR(16) NOT NULL,
    route VARCHAR(32) NOT NULL,
    occurrences INT NOT NULL,
    cache_hit BOOLEAN NOT NULL,
    inia_note VARCHAR(180) NOT NULL,
    sample_line VARCHAR(320) NOT NULL,
    rca_summary VARCHAR(320) NOT NULL,
    ingested_at TIMESTAMP WITH TIME ZONE NOT NULL
);
ALTER TABLE lp_server_log_event ADD COLUMN IF NOT EXISTS source_origin VARCHAR(32) DEFAULT 'REPLAY_SAMPLE_FILE';
ALTER TABLE lp_server_log_event ADD COLUMN IF NOT EXISTS recommended_action VARCHAR(320) DEFAULT '';
ALTER TABLE lp_server_log_event ADD COLUMN IF NOT EXISTS ticket_title VARCHAR(180) DEFAULT '';
ALTER TABLE lp_server_log_event ADD COLUMN IF NOT EXISTS investigation_id VARCHAR(64) DEFAULT '';

-- Real queryable month-end reconciliation tables (local H2 demo/replay mirror of PREMIA/LIC recon tables)
CREATE TABLE IF NOT EXISTS lmrecirss (
    id INT PRIMARY KEY,
    period_month VARCHAR(6) NOT NULL,
    policy_no VARCHAR(32) NOT NULL,
    status VARCHAR(24) NOT NULL,
    amount DECIMAL(14,2) NOT NULL
);
INSERT INTO lmrecirss (id, period_month, policy_no, status, amount)
SELECT v.id, v.pm, v.pol, v.st, v.amt
FROM (VALUES
    (1, '202612', 'LIC-2026-00101', 'UNRECONCILED', 14250.00),
    (2, '202612', 'LIC-2026-00102', 'UNRECONCILED', 8920.50),
    (3, '202612', 'LIC-2026-00103', 'PENDING_GL',   31000.00),
    (4, '202612', 'LIC-2026-00104', 'UNRECONCILED', 5400.00),
    (5, '202612', 'LIC-2026-00105', 'MISMATCH',     19800.75),
    (6, '202612', 'LIC-2026-00106', 'UNRECONCILED', 4120.00),
    (7, '202612', 'LIC-2026-00107', 'PENDING_GL',   62300.00),
    (8, '202612', 'LIC-2026-00108', 'UNRECONCILED', 11500.00),
    (9, '202612', 'LIC-2026-00109', 'UNRECONCILED', 7750.25),
    (10,'202612', 'LIC-2026-00110', 'MISMATCH',     28400.00),
    (11,'202612', 'LIC-2026-00111', 'UNRECONCILED', 9300.00),
    (12,'202612', 'LIC-2026-00112', 'PENDING_GL',   15600.00),
    (13,'202612', 'LIC-2026-00113', 'UNRECONCILED', 6400.00),
    (14,'202612', 'LIC-2026-00114', 'UNRECONCILED', 22100.00),
    (15,'202612', 'LIC-2026-00115', 'RECONCILED',   18000.00),
    (16,'202612', 'LIC-2026-00116', 'RECONCILED',   12400.00)
) AS v(id, pm, pol, st, amt)
WHERE NOT EXISTS (SELECT 1 FROM lmrecirss);

CREATE TABLE IF NOT EXISTS premia_fin_outbox (
    id INT PRIMARY KEY,
    policy_no VARCHAR(32) NOT NULL,
    policy_status VARCHAR(24) NOT NULL,
    finance_posted CHAR(1) NOT NULL
);
INSERT INTO premia_fin_outbox (id, policy_no, policy_status, finance_posted)
SELECT v.id, v.pol, v.st, v.fp
FROM (VALUES
    (1, 'POL-88011', 'APPROVED', 'N'),
    (2, 'POL-88012', 'APPROVED', 'N'),
    (3, 'POL-88013', 'APPROVED', 'N'),
    (4, 'POL-88014', 'APPROVED', 'N'),
    (5, 'POL-88015', 'APPROVED', 'N'),
    (6, 'POL-88016', 'APPROVED', 'N'),
    (7, 'POL-88017', 'APPROVED', 'Y'),
    (8, 'POL-88018', 'DRAFT',    'N')
) AS v(id, pol, st, fp)
WHERE NOT EXISTS (SELECT 1 FROM premia_fin_outbox);

CREATE TABLE IF NOT EXISTS gl_interface_err (
    id INT PRIMARY KEY,
    batch_id VARCHAR(32) NOT NULL,
    amount_diff DECIMAL(14,2) NOT NULL
);

CREATE TABLE IF NOT EXISTS premia_error_log (
    id INT PRIMARY KEY,
    err_dt TIMESTAMP NOT NULL,
    msg_stack VARCHAR(512) NOT NULL
);
INSERT INTO premia_error_log (id, err_dt, msg_stack)
SELECT v.id, v.dt, v.msg
FROM (VALUES
    (1, TIMESTAMP '2026-12-19 09:50:00', 'ORA-20001: FP-210023 Finance Period is closed for posting batch #B-881'),
    (2, TIMESTAMP '2026-12-19 09:51:00', 'ORA-20001: FP-210023 Finance Period is closed for posting batch #B-882')
) AS v(id, dt, msg)
WHERE NOT EXISTS (SELECT 1 FROM premia_error_log);
