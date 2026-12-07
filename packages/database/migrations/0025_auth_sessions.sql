CREATE TABLE IF NOT EXISTS auth_credentials (
  user_id TEXT PRIMARY KEY REFERENCES users(id),
  login_hash TEXT NOT NULL UNIQUE CHECK (login_hash ~ '^[a-f0-9]{64}$'),
  password_hash TEXT NOT NULL,
  auth_version INTEGER NOT NULL DEFAULT 1 CHECK(auth_version>0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth_sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  tenant_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('WEB', 'EXTENSION')),
  client_id TEXT,
  scopes JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(scopes) = 'array'),
  auth_version INTEGER NOT NULL CHECK(auth_version>0),
  access_hash TEXT NOT NULL UNIQUE CHECK (access_hash ~ '^[a-f0-9]{64}$'),
  access_expires_at TIMESTAMPTZ NOT NULL,
  refresh_hash TEXT UNIQUE CHECK (refresh_hash IS NULL OR refresh_hash ~ '^[a-f0-9]{64}$'),
  refresh_expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE(id,user_id,tenant_id,auth_version),
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members(tenant_id, user_id),
  CHECK ((kind = 'WEB' AND client_id IS NULL AND refresh_hash IS NULL AND refresh_expires_at IS NULL)
    OR (kind = 'EXTENSION' AND client_id IS NOT NULL AND refresh_hash IS NOT NULL AND refresh_expires_at IS NOT NULL)),
  CHECK (refresh_expires_at IS NULL OR access_expires_at <= refresh_expires_at)
);
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions(user_id);
CREATE INDEX IF NOT EXISTS auth_sessions_tenant_idx ON auth_sessions(tenant_id, user_id);

CREATE TABLE IF NOT EXISTS auth_used_refresh_tokens (
  token_hash TEXT PRIMARY KEY CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  session_id TEXT NOT NULL REFERENCES auth_sessions(id),
  used_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS auth_extension_codes (
  issued_from_session_id TEXT NOT NULL,
  auth_version INTEGER NOT NULL CHECK(auth_version>0),
  code_hash TEXT PRIMARY KEY CHECK (code_hash ~ '^[a-f0-9]{64}$'),
  user_id TEXT NOT NULL REFERENCES users(id),
  tenant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL CHECK (code_challenge ~ '^[A-Za-z0-9_-]{43}$'),
  scopes JSONB NOT NULL CHECK (jsonb_typeof(scopes) = 'array'),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  FOREIGN KEY(issued_from_session_id,user_id,tenant_id,auth_version) REFERENCES auth_sessions(id,user_id,tenant_id,auth_version),
  FOREIGN KEY (tenant_id, user_id) REFERENCES tenant_members(tenant_id, user_id)
);

CREATE TABLE IF NOT EXISTS auth_login_attempts (
  login_hash TEXT PRIMARY KEY CHECK (login_hash ~ '^[a-f0-9]{64}$'),
  attempt_count INTEGER NOT NULL CHECK(attempt_count>0),
  window_started_at TIMESTAMPTZ NOT NULL
);

-- Lifecycle evidence is append-only through the application repository. No credential payloads.
CREATE TABLE IF NOT EXISTS auth_events (
  id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL CHECK(event_type IN (
    'ACCOUNT_PROVISIONED','PASSWORD_RESET','ACCOUNT_DISABLED','SESSIONS_REVOKED',
    'SESSION_REVOKED','WEB_SESSION_CREATED','EXTENSION_SESSION_CREATED',
    'AUTHORIZATION_CODE_ISSUED','AUTHORIZATION_CODE_EXCHANGED','REFRESH_ROTATED','REFRESH_REPLAY_DETECTED'
  )),
  user_id TEXT NOT NULL REFERENCES users(id),
  tenant_id TEXT,
  session_id TEXT,
  actor_type TEXT NOT NULL CHECK(actor_type IN ('USER','MAINTENANCE')),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb CHECK(metadata = '{}'::jsonb)
);
CREATE INDEX IF NOT EXISTS auth_events_user_occurred_idx ON auth_events(user_id,occurred_at,id);
