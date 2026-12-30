# Schnips HTTP API

The base origin is https://schnips.quickme.at. All paths below start with /api, JSON in snake_case. Lists are bare arrays newest first
(limit 100, ?offset=0). Errors are {"error":"message"}. Bearer token or SSO cookie.
Browser mutations require Origin matching the public origin. Login via GET /auth/login
(outside /api), POST /auth/logout returns 204. Dates are UTC ISO 8601 strings.

- GET /me → {name,role} where role is "admin" (SSO), "agent", "issuer" or "redeemer".
- GET /policies, POST /policies, PUT /policies/{id}. POST and PUT bodies and results
  {name,kind:"redirect"|"payload",host,pattern,schema,app_uri,max_ttl,single_use}.
  Include only relevant fields. Results add id (UUID string), created_at.
  Redirect requires host (exact DNS hostname), pattern (Rust regex matched against the
  entire canonical HTTPS URL). Payload requires schema (inline JSON Schema without references for a JSON object) and
  app_uri like "shopme://pair" (the unguessable code is appended as ?code=...).
  Payload always single_use=true, redirect always false. max_ttl in seconds (60..31536000).
  Policy edits revoke outstanding links on that policy. Tokens remain.
- GET /tokens, POST /tokens {name,role:"agent"|"issuer"|"redeemer",policy_id}
  → {id,name,role,policy_id,created_at,revoked_at,secret}. Secret only on creation.
  Agent tokens require SSO to create/revoke, have null policy_id and can otherwise
  configure everything like SSO. Issuer and redeemer tied to one policy.
  DELETE /tokens/{id} → 204, invalidates outstanding links from this issuer too.
- GET /links returns [{id,policy_id,kind,style,label,created_at,expires_at,revoked_at,
  redeemed_at,url,destination}]. Payload url and destination null here.
  POST /links {policy_id,style:"machine"|"human",ttl,label?,destination? or payload?,alias?}
  → same object with url (full https://8c.lc/code). TTL seconds. Payload machine only.
  Optional custom human alias matches [a-z][a-z0-9-]{2,39}. Label max 80.
  Admin/agent or scoped issuer. DELETE /links/{id} → 204.
- POST /redeem {code} using scoped redeemer only → {payload,policy_id}.
- GET /audit → [{actor,action,target,created_at}] (safe metadata, target string).
- GET /analytics?days=30 → [{day:"YYYY-MM-DD",policy_id,event,count}]
  (event issued, redirected, opened, redeemed, days 1..90).
  GET /analytics.csv?days=30 exports same data.
