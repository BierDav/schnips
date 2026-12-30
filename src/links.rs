use super::*;
use policy::Policy;
use rand::Rng;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Issue {
    policy_id: Uuid,
    style: String,
    ttl: i32,
    label: Option<String>,
    destination: Option<String>,
    payload: Option<Value>,
    alias: Option<String>,
}
fn code(style: &str, alias: Option<String>) -> Result<String> {
    match (style, alias) {
        ("machine", None) => Ok(URL_SAFE_NO_PAD.encode(rand::random::<[u8; 16]>())),
        ("human", Some(s))
            if regex::Regex::new("^[a-z][a-z0-9-]{2,39}$")
                .unwrap()
                .is_match(&s) =>
        {
            Ok(s)
        }
        ("human", None) => {
            // Alternating consonants and vowels are easier to dictate than base64.
            let mut rng = rand::rng();
            let c = b"bcdfghjkmnprstvwz";
            let v = b"aeiou";
            let mut s = String::new();
            for i in 0..10 {
                if i == 5 {
                    s.push('-')
                }
                let letters: &[u8] = if (i % 5) % 2 == 0 { c } else { v };
                s.push(letters[rng.random_range(0..letters.len())] as char)
            }
            Ok(s)
        }
        _ => Err(invalid(
            "Use machine without an alias or human with an optional lowercase alias",
        )),
    }
}
async fn event(tx: &mut Db, policy: Uuid, kind: &str) -> Result<()> {
    sqlx::query("INSERT INTO events(policy_id,event) VALUES ($1,$2)")
        .bind(policy)
        .bind(kind)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
pub async fn issue(
    State(app): State<App>,
    actor: Actor,
    Json(mut input): Json<Issue>,
) -> Result<Json<Value>> {
    if actor.role != "issuer" || actor.policy_id != Some(input.policy_id) {
        actor.manage()?
    }
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    let policy: Policy = sqlx::query_as("SELECT * FROM policies WHERE id=$1 FOR SHARE")
        .bind(input.policy_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or(MISSING)?;
    if input.ttl < 1 || input.ttl > policy.max_ttl {
        return Err(invalid("Lifetime outside policy"));
    }
    let label = input.label.unwrap_or_default();
    if !label.is_empty() {
        policy::name(&label)?
    }
    let code = code(&input.style, input.alias)?;
    let dest = match policy.kind.as_str() {
        "redirect" if input.payload.is_none() => Some(
            policy.destination(
                &input
                    .destination
                    .take()
                    .ok_or(invalid("Provide a destination"))?,
            )?,
        ),
        "payload" if input.style == "machine" && input.destination.is_none() => {
            let v = input
                .payload
                .as_ref()
                .filter(|v| v.is_object())
                .ok_or(invalid("Provide a JSON object"))?;
            if !policy.validator()?.is_valid(v) {
                return Err(invalid("Payload does not match the policy schema"));
            }
            None
        }
        _ => return Err(invalid("Link contents or style do not match policy")),
    };
    let id = Uuid::new_v4();
    let mut row:Value=sqlx::query_scalar(
      "INSERT INTO links(id,policy_id,token_id,digest,code,destination,payload,label,kind,style,expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()+$11::int * interval '1 second')
       RETURNING to_jsonb(links)-ARRAY['digest','code','payload','token_id']")
      .bind(id).bind(input.policy_id).bind(actor.id).bind(digest(&code)).bind(dest.as_ref().map(|_|&code))
      .bind(dest).bind(input.payload).bind(label).bind(policy.kind).bind(input.style).bind(input.ttl).fetch_one(&mut *tx).await?;
    actor.audit(&mut tx, "link.issued", id).await?;
    event(&mut tx, input.policy_id, "issued").await?;
    tx.commit().await?;
    row["url"] = Value::String(format!("{}/{}", app.short_origin, code));
    Ok(Json(row))
}

pub async fn list(
    State(app): State<App>,
    actor: Actor,
    Query(page): Query<Page>,
) -> Result<Json<Vec<Value>>> {
    actor.manage()?;
    Ok(Json(sqlx::query_scalar("SELECT to_jsonb(l) FROM (
        SELECT id,policy_id,kind,style,label,created_at,expires_at,revoked_at,redeemed_at,$1::text||code AS url,destination
        FROM links ORDER BY created_at DESC,id LIMIT 100 OFFSET $2) l")
        .bind(format!("{}/",app.short_origin)).bind(page.offset as i64).fetch_all(&app.pool).await?))
}
pub async fn revoke(
    State(app): State<App>,
    actor: Actor,
    Path(id): Path<Uuid>,
) -> Result<StatusCode> {
    actor.manage()?;
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    sqlx::query_scalar::<_,Uuid>("UPDATE links SET revoked_at=now(),payload=NULL WHERE id=$1 AND revoked_at IS NULL AND redeemed_at IS NULL RETURNING id")
        .bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    actor.audit(&mut tx, "link.revoked", id).await?;
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Redemption {
    code: String,
}
pub async fn redeem(
    State(app): State<App>,
    actor: Actor,
    Json(input): Json<Redemption>,
) -> Result<Json<Value>> {
    if actor.role != "redeemer" {
        return Err(DENIED);
    }
    let policy = actor.policy_id.ok_or(DENIED)?;
    let mut tx = app.pool.begin().await?;
    actor.lock(&mut tx).await?;
    // The losing reader rechecks the predicate after waiting for the row lock.
    let (id,payload):(Uuid,Value)=sqlx::query_as(
        "SELECT id,payload FROM links WHERE digest=$1 AND policy_id=$2 AND kind='payload'
         AND payload IS NOT NULL AND revoked_at IS NULL AND redeemed_at IS NULL AND expires_at>clock_timestamp() FOR UPDATE")
        .bind(digest(&input.code)).bind(policy).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let updated=sqlx::query("UPDATE links SET redeemed_at=clock_timestamp(),payload=NULL WHERE id=$1 AND expires_at>clock_timestamp()")
        .bind(id).execute(&mut *tx).await?;
    if updated.rows_affected() != 1 {
        return Err(MISSING);
    }
    actor.audit(&mut tx, "link.redeemed", id).await?;
    event(&mut tx, policy, "redeemed").await?;
    tx.commit().await?;
    Ok(Json(json!({"policy_id":policy,"payload":payload})))
}

pub async fn open(
    State(app): State<App>,
    Path(code): Path<String>,
    method: axum::http::Method,
) -> Result<Response> {
    if code.len() > 40
        || !code
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
    {
        return Err(MISSING);
    }
    // One round trip. No incoming paths, payloads, referrers or identifiers in events.
    let (dest,app_uri):(Option<String>,Option<String>)=sqlx::query_as(
      "WITH hit AS (SELECT destination,app_uri,policy_id FROM links l JOIN policies p ON p.id=l.policy_id
        WHERE l.digest=$1 AND l.revoked_at IS NULL AND l.redeemed_at IS NULL AND l.expires_at>now()),
       recorded AS (INSERT INTO events(policy_id,event)
        SELECT policy_id,CASE WHEN destination IS NULL THEN 'opened' ELSE 'redirected' END FROM hit WHERE $2)
       SELECT destination,app_uri FROM hit")
       .bind(digest(&code)).bind(method==axum::http::Method::GET).fetch_optional(&app.pool).await?.ok_or(MISSING)?;
    if let Some(url) = dest {
        return Ok(Redirect::temporary(&url).into_response());
    }
    let uri = app_uri.ok_or(MISSING)?;
    // Both fields have strict ASCII grammars. A user gesture opens the app.
    Ok(Html(format!(include_str!("camera.html"), uri = uri, code = code)).into_response())
}
