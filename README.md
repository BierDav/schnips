# Schnips

Short links and single-use pairing codes for [8c.lc](https://8c.lc).
Schnips is German for a snap. The goal is to keep both printed links and
camera-scannable URLs short while giving each issuing service a narrow scope.

* Human-readable links redirect to approved HTTPS destinations.
* Compact machine links can carry a registered JSON payload. A camera opens
  the app handoff page. Only an authorized, explicit redemption can consume
  the payload, so previews and link scanners are safe.
* The QuickMe dashboard and the agent CLI share configuration and history.

The Rust service runs stateless replicas over PostgreSQL. ClickHouse holds
aggregate-friendly events without URLs, pairing payloads or credentials.
Keep issuing and redeeming tokens on trusted servers, never in mobile apps.
