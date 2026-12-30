use std::{env, time::Duration};

use axum::{
    Router,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use tower_http::set_header::SetResponseHeaderLayer;
use url::Url;

use crate::{App, Error, Result};

const AUTHORIZE: &str = "https://auth.quickme.at/oidc/auth";
const TOKEN: &str = "https://auth.quickme.at/oidc/token";
const USERINFO: &str = "https://auth.quickme.at/oidc/me";
const LOGIN: &str = "__Host-schnips-pkce";
const SESSION: &str = "__Host-schnips";
const LOGIN_SECONDS: i32 = 5 * 60;
const SESSION_SECONDS: i32 = 8 * 60 * 60;

const INVALID_LOGIN: Error = Error(StatusCode::UNAUTHORIZED, "Invalid or expired login");
const UNAUTHENTICATED: Error = Error(StatusCode::UNAUTHORIZED, "Sign in required");
const PROVIDER_ERROR: Error = Error(StatusCode::BAD_GATEWAY, "Sign-in provider failed");

pub fn routes() -> Router<App> {
    Router::new()
        .route("/auth/login", get(login))
        .route("/auth/callback", get(callback))
        .route("/auth/logout", post(logout))
        .layer(SetResponseHeaderLayer::overriding(
            header::CACHE_CONTROL,
            HeaderValue::from_static("no-store"),
        ))
        .layer(SetResponseHeaderLayer::overriding(
            header::REFERRER_POLICY,
            HeaderValue::from_static("no-referrer"),
        ))
}

fn credential(key: &str) -> Result<String> {
    env::var(key)
        .ok()
        .filter(|value| !value.trim().is_empty())
        .ok_or(Error(
            StatusCode::SERVICE_UNAVAILABLE,
            "Sign-in unavailable",
        ))
}

fn random_token() -> String {
    URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

fn hash(value: &str) -> [u8; 32] {
    Sha256::digest(value.as_bytes()).into()
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut found = None;
    for line in headers.get_all(header::COOKIE) {
        for pair in line.to_str().ok()?.split(';') {
            if let Some((key, value)) = pair.trim().split_once('=')
                && key == name
            {
                if found.is_some() || value.len() != 43 || URL_SAFE_NO_PAD.decode(value).is_err() {
                    return None;
                }
                found = Some(value);
            }
        }
    }
    found
}

fn set_cookie(response: &mut Response, name: &str, value: &str, seconds: i32) {
    // All values are local base64url tokens or the empty string for deletion.
    let mut cookie = HeaderValue::from_str(&format!(
        "{name}={value}; Path=/; Max-Age={seconds}; Secure; HttpOnly; SameSite=Lax"
    ))
    .expect("valid cookie");
    cookie.set_sensitive(true);
    response.headers_mut().append(header::SET_COOKIE, cookie);
}

async fn login(State(app): State<App>) -> Result<Response> {
    let client_id = credential("OAUTH_CLIENT_ID")?;
    let state = random_token();
    let verifier = random_token();
    let challenge = hash(&verifier);
    // Only the initiating browser holds the verifier needed for the token exchange.
    sqlx::query(
        "INSERT INTO auth_logins (state_hash, verifier_hash, expires_at)
         VALUES ($1, $2, now() + $3::int * interval '1 second')",
    )
    .bind(hash(&state).as_slice())
    .bind(challenge.as_slice())
    .bind(LOGIN_SECONDS)
    .execute(&app.pool)
    .await?;

    let mut url = Url::parse(AUTHORIZE).expect("fixed authorization endpoint");
    url.query_pairs_mut()
        .append_pair("client_id", &client_id)
        .append_pair("redirect_uri", &format!("{}/auth/callback", app.origin))
        .append_pair("response_type", "code")
        .append_pair("scope", "openid profile")
        .append_pair("state", &state)
        .append_pair("code_challenge", &URL_SAFE_NO_PAD.encode(challenge))
        .append_pair("code_challenge_method", "S256");

    let mut response = Redirect::to(url.as_str()).into_response();
    set_cookie(&mut response, LOGIN, &verifier, LOGIN_SECONDS);
    Ok(response)
}

#[derive(Deserialize)]
struct Callback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

async fn consume_login(pool: &PgPool, state: &str, verifier: &str) -> Result<()> {
    let deleted = sqlx::query(
        "DELETE FROM auth_logins
         WHERE state_hash = $1 AND verifier_hash = $2 AND expires_at > now()",
    )
    .bind(hash(state).as_slice())
    .bind(hash(verifier).as_slice())
    .execute(pool)
    .await?;
    if deleted.rows_affected() != 1 {
        return Err(INVALID_LOGIN);
    }
    Ok(())
}

#[derive(Deserialize)]
struct Token {
    access_token: String,
}

#[derive(Deserialize)]
struct UserInfo {
    sub: String,
    name: Option<String>,
    username: Option<String>,
}

impl UserInfo {
    fn display_name(self) -> Result<String> {
        if self.sub.trim().is_empty() {
            return Err(PROVIDER_ERROR);
        }
        Ok(self
            .name
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.username.filter(|s| !s.trim().is_empty()))
            .unwrap_or(self.sub))
    }
}

// The shared client must have redirects disabled for both credentialed requests.
async fn provider<T: DeserializeOwned>(request: reqwest::RequestBuilder) -> Result<T> {
    let response = request
        .timeout(Duration::from_secs(10))
        .send()
        .await
        .map_err(|_| PROVIDER_ERROR)?;
    if response.status() != StatusCode::OK {
        return Err(PROVIDER_ERROR);
    }
    response.json().await.map_err(|_| PROVIDER_ERROR)
}

async fn callback(
    State(app): State<App>,
    headers: HeaderMap,
    Query(query): Query<Callback>,
) -> Result<Response> {
    let verifier = cookie(&headers, LOGIN).ok_or(INVALID_LOGIN)?;
    consume_login(&app.pool, &query.state, verifier).await?;
    let code = query
        .code
        .filter(|s| !s.is_empty() && query.error.is_none())
        .ok_or(INVALID_LOGIN)?;

    let token: Token = provider(
        app.http
            .post(TOKEN)
            .basic_auth(
                credential("OAUTH_CLIENT_ID")?,
                Some(credential("OAUTH_CLIENT_SECRET")?),
            )
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", code.as_str()),
                ("redirect_uri", &format!("{}/auth/callback", app.origin)),
                ("code_verifier", verifier),
            ]),
    )
    .await?;
    // Logto gates access to this application. Identity comes only from UserInfo.
    let user: UserInfo = provider(app.http.get(USERINFO).bearer_auth(token.access_token)).await?;
    let name = user.display_name()?;
    let id = random_token();
    sqlx::query(
        "INSERT INTO auth_sessions (session_hash, display_name, expires_at)
         VALUES ($1, $2, now() + $3::int * interval '1 second')",
    )
    .bind(hash(&id).as_slice())
    .bind(name)
    .bind(SESSION_SECONDS)
    .execute(&app.pool)
    .await?;

    let mut response = Redirect::to("/").into_response();
    set_cookie(&mut response, LOGIN, "", 0);
    set_cookie(&mut response, SESSION, &id, SESSION_SECONDS);
    Ok(response)
}

pub async fn session(app: &App, headers: &HeaderMap) -> Result<String> {
    let id = cookie(headers, SESSION).ok_or(UNAUTHENTICATED)?;
    sqlx::query_scalar(
        "SELECT display_name FROM auth_sessions WHERE session_hash = $1 AND expires_at > now()",
    )
    .bind(hash(id).as_slice())
    .fetch_optional(&app.pool)
    .await?
    .ok_or(UNAUTHENTICATED)
}

pub(super) fn check_origin(headers: &HeaderMap, expected: &str) -> Result<()> {
    let mut origins = headers.get_all(header::ORIGIN).iter();
    if origins.next().and_then(|v| v.to_str().ok()) != Some(expected) || origins.next().is_some() {
        return Err(Error(StatusCode::FORBIDDEN, "Invalid origin"));
    }
    Ok(())
}

async fn logout(State(app): State<App>, headers: HeaderMap) -> Result<Response> {
    check_origin(&headers, &app.origin)?;
    if let Some(id) = cookie(&headers, SESSION) {
        sqlx::query("DELETE FROM auth_sessions WHERE session_hash = $1")
            .bind(hash(id).as_slice())
            .execute(&app.pool)
            .await?;
    }
    let mut response = StatusCode::NO_CONTENT.into_response();
    set_cookie(&mut response, SESSION, "", 0);
    set_cookie(&mut response, LOGIN, "", 0);
    Ok(response)
}

pub async fn cleanup(pool: &PgPool) -> Result<()> {
    sqlx::query("DELETE FROM auth_logins WHERE expires_at <= now()")
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM auth_sessions WHERE expires_at <= now()")
        .execute(pool)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_matches_rfc_7636_appendix_b() {
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        assert_eq!(
            URL_SAFE_NO_PAD.encode(hash(verifier)),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn cookies_are_host_only_and_expire_explicitly() {
        let mut response = StatusCode::NO_CONTENT.into_response();
        set_cookie(&mut response, LOGIN, "", 0);
        set_cookie(&mut response, SESSION, "test", SESSION_SECONDS);
        let mut values = response.headers().get_all(header::SET_COOKIE).iter();
        assert_eq!(
            values.next().unwrap(),
            "__Host-schnips-pkce=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Lax"
        );
        assert_eq!(
            values.next().unwrap(),
            "__Host-schnips=test; Path=/; Max-Age=28800; Secure; HttpOnly; SameSite=Lax"
        );
    }

    #[test]
    fn cookies_require_one_well_formed_value() {
        let mut headers = HeaderMap::new();
        let id = random_token();
        let pair = format!("other=value; {SESSION}={id}")
            .parse::<HeaderValue>()
            .unwrap();
        headers.append(header::COOKIE, pair.clone());
        assert_eq!(cookie(&headers, SESSION), Some(id.as_str()));
        assert_eq!(cookie(&headers, LOGIN), None);
        headers.append(header::COOKIE, pair);
        assert_eq!(cookie(&headers, SESSION), None);
        headers.insert(
            header::COOKIE,
            HeaderValue::from_static("__Host-schnips=short"),
        );
        assert_eq!(cookie(&headers, SESSION), None);
    }

    #[test]
    fn logout_requires_exactly_one_matching_origin() {
        let origin = "https://schnips.quickme.at";
        let mut headers = HeaderMap::new();
        assert!(check_origin(&headers, origin).is_err());
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://other.quickme.at"),
        );
        assert!(check_origin(&headers, origin).is_err());
        headers.insert(header::ORIGIN, HeaderValue::from_static(origin));
        assert!(check_origin(&headers, origin).is_ok());
        headers.append(header::ORIGIN, HeaderValue::from_static(origin));
        assert!(check_origin(&headers, origin).is_err());
    }

    #[test]
    fn userinfo_requires_a_subject_even_with_a_display_name() {
        let user: UserInfo = serde_json::from_str(r#"{"sub":"", "name":"Test"}"#).unwrap();
        assert!(user.display_name().is_err());
        let user: UserInfo =
            serde_json::from_str(r#"{"sub":"1","name":" ","username":"test"}"#).unwrap();
        assert_eq!(user.display_name().ok().as_deref(), Some("test"));
        let user: UserInfo = serde_json::from_str(r#"{"sub":"1"}"#).unwrap();
        assert_eq!(user.display_name().ok().as_deref(), Some("1"));
    }
}
