-- Uniiem ID (Identra) OIDC SSO configuration, identity links, sessions, transactions, onboarding, and webhook/logout deduplication.
-- Note: platform_auth_sessions.id is INTEGER PRIMARY KEY AUTOINCREMENT (0003_account_security.sql),
-- so identra_session_meta.session_id uses INTEGER to match its referenced key directly.

CREATE TABLE identra_sso_config (
  id TEXT PRIMARY KEY CHECK (id = 'default'),
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  mode TEXT NOT NULL DEFAULT 'optional' CHECK (mode IN ('optional', 'primary')),
  issuer_url TEXT NOT NULL DEFAULT '',
  client_id TEXT NOT NULL DEFAULT '',
  client_secret_enc TEXT NOT NULL DEFAULT '',
  webhook_secret_enc TEXT NOT NULL DEFAULT '',
  button_label TEXT NOT NULL DEFAULT 'Uniiem ID',
  revision INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL DEFAULT '',
  updated_by INTEGER
);
INSERT OR IGNORE INTO identra_sso_config (id, updated_at) VALUES ('default', '');

CREATE TABLE identra_identity_links (
  id TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  external_email TEXT,
  external_email_verified INTEGER NOT NULL DEFAULT 0 CHECK (external_email_verified IN (0, 1)),
  external_name TEXT,
  external_avatar_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'frozen', 'revoked')),
  last_security_version INTEGER NOT NULL DEFAULT 0,
  linked_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (issuer, subject),
  UNIQUE (issuer, user_id)
);
CREATE INDEX identra_identity_links_user_id_idx ON identra_identity_links(user_id);

CREATE TABLE identra_session_meta (
  session_id INTEGER PRIMARY KEY REFERENCES platform_auth_sessions(id) ON DELETE CASCADE,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  identra_sid TEXT,
  auth_time INTEGER,
  acr TEXT,
  amr_json TEXT,
  security_version INTEGER NOT NULL DEFAULT 0,
  id_token_hint_enc TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX identra_session_meta_issuer_sid_idx ON identra_session_meta(issuer, identra_sid);
CREATE INDEX identra_session_meta_issuer_subject_idx ON identra_session_meta(issuer, subject);

CREATE TABLE identra_auth_tx (
  state TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('login', 'link')),
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  return_to TEXT NOT NULL DEFAULT '/workspace',
  initiator_user_id INTEGER REFERENCES platform_users(id) ON DELETE CASCADE,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX identra_auth_tx_expires_at_idx ON identra_auth_tx(expires_at);
CREATE INDEX identra_auth_tx_initiator_user_id_idx ON identra_auth_tx(initiator_user_id);

CREATE TABLE identra_pending_onboarding (
  token TEXT PRIMARY KEY,
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  identra_sid TEXT,
  external_email TEXT,
  external_email_verified INTEGER NOT NULL DEFAULT 0 CHECK (external_email_verified IN (0, 1)),
  external_name TEXT,
  external_avatar_url TEXT,
  auth_time INTEGER,
  acr TEXT,
  amr_json TEXT,
  security_version INTEGER NOT NULL DEFAULT 0,
  id_token_hint_enc TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'claim' CHECK (mode IN ('claim')),
  conflict_user_id INTEGER REFERENCES platform_users(id) ON DELETE CASCADE,
  return_to TEXT NOT NULL DEFAULT '/workspace',
  initiated_at TEXT,
  expires_at TEXT NOT NULL,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX identra_pending_onboarding_expires_at_idx ON identra_pending_onboarding(expires_at);
CREATE INDEX identra_pending_onboarding_conflict_user_id_idx ON identra_pending_onboarding(conflict_user_id);

CREATE TABLE identra_processed_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  issuer TEXT NOT NULL,
  processed_at TEXT NOT NULL
);
CREATE INDEX identra_processed_events_processed_at_idx ON identra_processed_events(processed_at);
