CREATE TABLE auth_logins (
    state_hash bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
    verifier_hash bytea NOT NULL CHECK (octet_length(verifier_hash) = 32),
    expires_at timestamptz NOT NULL
);
CREATE INDEX auth_logins_expiry ON auth_logins (expires_at);

CREATE TABLE auth_sessions (
    session_hash bytea PRIMARY KEY CHECK (octet_length(session_hash) = 32),
    display_name text NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX auth_sessions_expiry ON auth_sessions (expires_at);
