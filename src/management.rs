use super::*;
use policy::Policy;
pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/me", get(me))
        .route("/api/policies", get(policies).post(create))
        .route("/api/policies/{id}", put(update))
        .route("/api/tokens", get(tokens).post(token))
        .route("/api/tokens/{id}", delete(revoke))
        .route("/api/audit", get(audit))
}
async fn me(actor: Actor) -> Json<Value> {
    Json(json!({"name":actor.name,"role":actor.role}))
}
async fn policies(
    State(app): State<App>,
    actor: Actor,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Value>>> {
    actor.manage()?;
    Ok(Json(
        sqlx::query_scalar(
            "SELECT to_jsonb(p) FROM policies p ORDER BY created_at DESC,id LIMIT 100 OFFSET $1",
        )
        .bind(page.offset as i64)
        .fetch_all(&app.pool)
        .await?,
    ))
}
async fn audit(
    State(app): State<App>,
    actor: Actor,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Value>>> {
    actor.manage()?;
    Ok(Json(
        sqlx::query_scalar(
            "SELECT to_jsonb(a)-'id' FROM audit a ORDER BY id DESC LIMIT 100 OFFSET $1",
        )
        .bind(page.offset as i64)
        .fetch_all(&app.pool)
        .await?,
    ))
}
async fn create(
    State(app): State<App>,
    actor: Actor,
    Json(p): Json<Policy>,
) -> Result<Json<Value>> {
    save(app, actor, None, p).await
}
async fn update(
    State(app): State<App>,
    actor: Actor,
    Path(id): Path<Uuid>,
    Json(p): Json<Policy>,
) -> Result<Json<Value>> {
    save(app, actor, Some(id), p).await
}
async fn save(app: App, actor: Actor, id: Option<Uuid>, p: Policy) -> Result<Json<Value>> {
    actor.manage()?;
    p.validate()?;
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    let (id, sql, action) = match id {
        None => (
            Uuid::new_v4(),
            "INSERT INTO policies (id,name,kind,host,pattern,schema,app_uri,max_ttl,single_use) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING to_jsonb(policies)",
            "policy.created",
        ),
        Some(id) => (
            id,
            "UPDATE policies SET name=$2,host=$4,pattern=$5,schema=$6,app_uri=$7,max_ttl=$8,single_use=$9 WHERE id=$1 AND kind=$3 RETURNING to_jsonb(policies)",
            "policy.updated",
        ),
    };
    let value = sqlx::query_scalar(sql)
        .bind(id)
        .bind(p.name)
        .bind(p.kind)
        .bind(p.host)
        .bind(p.pattern)
        .bind(p.schema)
        .bind(p.app_uri)
        .bind(p.max_ttl)
        .bind(p.single_use)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(invalid("Unknown policy or kind changed"))?;
    if action == "policy.updated" {
        sqlx::query("UPDATE links SET revoked_at=now(),payload=NULL WHERE policy_id=$1 AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at>now()").bind(id).execute(&mut *tx).await?;
    }
    actor.audit(&mut tx, action, id).await?;
    tx.commit().await?;
    Ok(Json(value))
}
async fn tokens(
    State(app): State<App>,
    actor: Actor,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Value>>> {
    actor.manage()?;
    Ok(Json(sqlx::query_scalar("SELECT to_jsonb(t)-'digest' FROM tokens t ORDER BY created_at DESC,id LIMIT 100 OFFSET $1").bind(page.offset as i64).fetch_all(&app.pool).await?))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct NewToken {
    name: String,
    role: String,
    policy_id: Option<Uuid>,
}
async fn token(
    State(app): State<App>,
    actor: Actor,
    Json(t): Json<NewToken>,
) -> Result<Json<Value>> {
    actor.manage()?;
    policy::name(&t.name)?;
    if t.role == "agent" && actor.role != "admin" {
        return Err(DENIED);
    }
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    match (t.role.as_str(), t.policy_id) {
        ("agent", None) => {}
        ("issuer" | "redeemer", Some(id)) => {
            let kind: String = sqlx::query_scalar("SELECT kind FROM policies WHERE id=$1")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or(MISSING)?;
            if t.role == "redeemer" && kind != "payload" {
                return Err(invalid("Redeemer requires payload policy"));
            }
        }
        _ => return Err(invalid("Specify the correct role and policy")),
    }
    let id = Uuid::new_v4();
    let secret = format!("snp_{}", URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>()));
    let mut value:Value=sqlx::query_scalar("INSERT INTO tokens(id,name,role,policy_id,digest) VALUES ($1,$2,$3,$4,$5) RETURNING to_jsonb(tokens)-'digest'")
        .bind(id).bind(t.name).bind(t.role).bind(t.policy_id).bind(digest(&secret)).fetch_one(&mut *tx).await?;
    actor.audit(&mut tx, "token.created", id).await?;
    tx.commit().await?;
    value["secret"] = Value::String(secret);
    Ok(Json(value))
}
async fn revoke(State(app): State<App>, actor: Actor, Path(id): Path<Uuid>) -> Result<StatusCode> {
    actor.manage()?;
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    let role: String = sqlx::query_scalar(
        "UPDATE tokens SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL RETURNING role",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or(MISSING)?;
    if role == "agent" && actor.role != "admin" {
        return Err(DENIED);
    }
    sqlx::query("UPDATE links SET revoked_at=now(),payload=NULL WHERE token_id=$1 AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at>now()").bind(id).execute(&mut *tx).await?;
    actor.audit(&mut tx, "token.revoked", id).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
