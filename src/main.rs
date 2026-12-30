mod analytics;
mod auth;
mod links;
mod management;
mod policy;

use axum::{
    Json, Router,
    extract::{DefaultBodyLimit, FromRequestParts, Path, Query, State},
    http::{StatusCode, header, request::Parts},
    response::{Html, IntoResponse, Redirect, Response},
    routing::{delete, get, post, put},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Postgres, Transaction, postgres::PgPoolOptions};
use std::{env, time::Duration};
use tower_http::{
    services::{ServeDir, ServeFile},
    set_header::SetResponseHeaderLayer,
};
use uuid::Uuid;

#[derive(Clone)]
struct App {
    pool: PgPool,
    http: reqwest::Client,
    origin: String,
    short_origin: String,
    issuer: String,
}

#[derive(Debug)]
struct Error(StatusCode, &'static str);
type Result<T> = std::result::Result<T, Error>;
type Db = Transaction<'static, Postgres>;
const MISSING: Error = Error(StatusCode::NOT_FOUND, "Not found or no longer active");
const DENIED: Error = Error(StatusCode::FORBIDDEN, "Insufficient scope");
fn invalid(reason: &'static str) -> Error {
    Error(StatusCode::BAD_REQUEST, reason)
}
impl IntoResponse for Error {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error":self.1}))).into_response()
    }
}
impl From<sqlx::Error> for Error {
    fn from(e: sqlx::Error) -> Self {
        if let Some(db) = e.as_database_error() {
            if db.is_unique_violation() {
                return Error(StatusCode::CONFLICT, "Name or code already taken");
            }
            if db.is_foreign_key_violation() {
                return invalid("Unknown policy");
            }
        }
        // Never print bind values or database error details.
        eprintln!(
            "database error (SQLSTATE {:?})",
            e.as_database_error().and_then(|d| d.code())
        );
        Error(StatusCode::SERVICE_UNAVAILABLE, "Database unavailable")
    }
}
fn digest(value: &str) -> Vec<u8> {
    Sha256::digest(value.as_bytes()).to_vec()
}

#[derive(sqlx::FromRow)]
struct Actor {
    id: Option<Uuid>,
    name: String,
    role: String,
    policy_id: Option<Uuid>,
}
impl Actor {
    fn manage(&self) -> Result<()> {
        if matches!(self.role.as_str(), "admin" | "agent") {
            Ok(())
        } else {
            Err(DENIED)
        }
    }
    async fn audit(&self, tx: &mut Db, action: &str, target: Uuid) -> Result<()> {
        let actor = match self.id {
            Some(id) => format!("{} {} ({})", self.role, self.name, id),
            None => format!("SSO {}", self.name),
        };
        sqlx::query("INSERT INTO audit(actor,action,target) VALUES ($1,$2,$3)")
            .bind(actor)
            .bind(action)
            .bind(target.to_string())
            .execute(&mut **tx)
            .await?;
        Ok(())
    }
    // Serialize writes with revocation even when authentication preceded the transaction.
    async fn lock(&self, tx: &mut Db) -> Result<()> {
        if let Some(id) = self.id {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT id FROM tokens WHERE id=$1 AND revoked_at IS NULL FOR SHARE",
            )
            .bind(id)
            .fetch_optional(&mut **tx)
            .await?
            .ok_or(DENIED)?;
        }
        Ok(())
    }
}
impl FromRequestParts<App> for Actor {
    type Rejection = Error;
    async fn from_request_parts(parts: &mut Parts, app: &App) -> Result<Self> {
        if let Some(header) = parts.headers.get(header::AUTHORIZATION) {
            let unauth = Error(StatusCode::UNAUTHORIZED, "Invalid or revoked token");
            let token = header
                .to_str()
                .ok()
                .and_then(|s| s.strip_prefix("Bearer "))
                .ok_or(Error(StatusCode::UNAUTHORIZED, "Expected bearer token"))?;
            return sqlx::query_as(
                "SELECT id,name,role,policy_id FROM tokens WHERE digest=$1 AND revoked_at IS NULL",
            )
            .bind(digest(token))
            .fetch_optional(&app.pool)
            .await?
            .ok_or(unauth);
        }
        let name = auth::session(app, &parts.headers).await?;
        if !matches!(
            parts.method,
            axum::http::Method::GET | axum::http::Method::HEAD
        ) {
            auth::check_origin(&parts.headers, &app.origin)?;
        }
        Ok(Self {
            id: None,
            name,
            role: "admin".into(),
            policy_id: None,
        })
    }
}
#[derive(Deserialize, Default)]
struct Page {
    #[serde(default)]
    offset: u32,
}
async fn health(State(app): State<App>) -> Result<&'static str> {
    sqlx::query("SELECT 1").execute(&app.pool).await?;
    Ok("ok")
}
fn protect(router: Router<App>, app: App) -> Router {
    let csp = "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; object-src 'none'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'";
    let mut router = router.layer(DefaultBodyLimit::max(32 * 1024));
    for (name, value) in [
        (header::CACHE_CONTROL, "no-store"),
        (header::REFERRER_POLICY, "no-referrer"),
        (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        (header::CONTENT_SECURITY_POLICY, csp),
    ] {
        router = router.layer(SetResponseHeaderLayer::overriding(
            name,
            axum::http::HeaderValue::from_static(value),
        ));
    }
    router.with_state(app)
}
async fn cleanup(app: App) {
    loop {
        if auth::cleanup(&app.pool).await.is_err()
            || sqlx::query(
                "UPDATE links SET payload=NULL WHERE payload IS NOT NULL AND expires_at<=now()",
            )
            .execute(&app.pool)
            .await
            .is_err()
            || sqlx::query("DELETE FROM events WHERE day <= (now() AT TIME ZONE 'UTC')::date - 90")
                .execute(&app.pool)
                .await
                .is_err()
        {
            eprintln!("cleanup failed")
        }
        tokio::time::sleep(Duration::from_secs(60)).await;
    }
}
fn config(key: &str, default: &str) -> String {
    env::var(key).unwrap_or_else(|_| default.into())
}
fn endpoint(key: &str, allow_path: bool) -> std::result::Result<String, String> {
    let bad = || format!("Set {key} to a valid HTTPS URL");
    let url = url::Url::parse(&env::var(key).map_err(|_| bad())?).map_err(|_| bad())?;
    if !(url.scheme() == "https"
        || (url.scheme() == "http"
            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))))
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || (!allow_path && url.path() != "/")
    {
        return Err(bad());
    }
    Ok(url.as_str().trim_end_matches('/').to_owned())
}
#[tokio::main]
async fn main() -> std::result::Result<(), Box<dyn std::error::Error>> {
    let pool = PgPoolOptions::new()
        .max_connections(6)
        .acquire_timeout(Duration::from_secs(5))
        .connect(&env::var("DATABASE_URL")?)
        .await
        .map_err(|_| "database connection failed")?;
    sqlx::migrate!().run(&pool).await?;
    let app = App {
        pool,
        http: reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(10))
            .build()?,
        origin: endpoint("ORIGIN", false)?,
        short_origin: endpoint("SHORT_ORIGIN", false)?,
        issuer: endpoint("OAUTH_ISSUER", true)?,
    };
    tokio::spawn(cleanup(app.clone()));
    tokio::spawn(analytics::worker(app.clone()));
    let mut admin = Router::new()
        .merge(auth::routes())
        .merge(management::routes())
        .merge(analytics::routes())
        .route("/health", get(health))
        .route("/api/redeem", post(links::redeem))
        .route("/api/links", get(links::list).post(links::issue))
        .route("/api/links/{id}", delete(links::revoke))
        .fallback_service(ServeDir::new("web/dist"));
    for file in [
        "logo-full.svg",
        "logo-black.svg",
        "logo-mark.svg",
        "favicon.svg",
    ] {
        admin = admin.route_service(
            &format!("/{file}"),
            ServeFile::new(format!("assets/logo/{file}")),
        );
    }
    let public = Router::new()
        .route(
            "/",
            get(|State(app): State<App>| async move { Redirect::to(&app.origin) }),
        )
        .route_service("/favicon.svg", ServeFile::new("assets/logo/favicon.svg"))
        .route_service(
            "/logo-full.svg",
            ServeFile::new("assets/logo/logo-full.svg"),
        )
        .route("/{code}", get(links::open));
    let bind =
        |key, default| tokio::net::TcpListener::bind(format!("0.0.0.0:{}", config(key, default)));
    let (a, b) = (
        bind("ADMIN_PORT", "8080").await?,
        bind("PUBLIC_PORT", "8081").await?,
    );
    tokio::try_join!(
        axum::serve(a, protect(admin, app.clone())).into_future(),
        axum::serve(b, protect(public, app)).into_future()
    )?;
    Ok(())
}
