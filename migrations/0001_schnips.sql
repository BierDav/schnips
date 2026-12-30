CREATE TABLE policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text UNIQUE NOT NULL,
  kind text NOT NULL CHECK (kind IN ('redirect', 'payload')),
  host text, pattern text, schema jsonb, app_uri text,
  max_ttl int NOT NULL CHECK (max_ttl BETWEEN 60 AND 31536000),
  single_use boolean NOT NULL CHECK (single_use = (kind = 'payload')),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  role text NOT NULL CHECK (role IN ('agent','issuer','redeemer')),
  policy_id uuid REFERENCES policies,
  digest bytea UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CHECK ((role='agent') = (policy_id IS NULL))
);

CREATE TABLE links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  policy_id uuid NOT NULL REFERENCES policies,
  token_id uuid REFERENCES tokens,
  digest bytea UNIQUE NOT NULL,
  code text, destination text, payload jsonb,
  label text NOT NULL,
  kind text NOT NULL CHECK (kind IN ('redirect','payload')),
  style text NOT NULL CHECK (style IN ('human','machine')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, revoked_at timestamptz, redeemed_at timestamptz,
  CHECK (kind='redirect' OR (code IS NULL AND destination IS NULL AND style='machine'))
);
CREATE INDEX ON links(created_at DESC,id);
CREATE INDEX ON links(policy_id) WHERE revoked_at IS NULL;
CREATE INDEX ON links(token_id) WHERE revoked_at IS NULL;
CREATE INDEX ON links(expires_at) WHERE payload IS NOT NULL;

CREATE TABLE audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  actor text NOT NULL, action text NOT NULL, target text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Keep a 90-day replay window in the backed-up database, even after delivery.
CREATE TABLE events (
  event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  day date NOT NULL DEFAULT (now() AT TIME ZONE 'UTC')::date,
  policy_id uuid NOT NULL,
  event text NOT NULL CHECK (event IN ('issued','redirected','opened','redeemed')),
  sent boolean NOT NULL DEFAULT false
);
CREATE INDEX ON events (day,event_id) WHERE NOT sent;
CREATE INDEX ON events (day);
