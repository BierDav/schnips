use std::{env, fmt::Write, time::Duration};

use axum::{
    Json, Router,
    extract::{Query, State},
    http::{StatusCode, header},
    response::IntoResponse,
    routing::get,
};
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};
use tokio::time::sleep;
use uuid::Uuid;

use crate::{Actor, App, Error, Result};

const UNAVAILABLE: Error = Error(StatusCode::SERVICE_UNAVAILABLE, "Analytics unavailable");
const BATCH_SIZE: i64 = 5000;
const INSERT: &str =
    "INSERT INTO schnips.events (day, policy_id, event, event_id) FORMAT JSONCompactEachRow\n";

pub fn routes() -> Router<App> {
    Router::new()
        .route("/api/analytics", get(analytics))
        .route("/api/analytics.csv", get(export))
}

struct ClickHouse {
    url: String,
    password: String,
}

impl ClickHouse {
    fn configured() -> Option<Self> {
        let url = env::var("CLICKHOUSE_URL").ok()?;
        let password = env::var("CLICKHOUSE_PASSWORD").ok()?;
        if url.is_empty() || password.is_empty() {
            return None;
        }
        Some(Self { url, password })
    }

    async fn execute(&self, app: &App, sql: String) -> Result<reqwest::Response> {
        // Buffer the result on ClickHouse so late errors can still change its HTTP status.
        let response = app
            .http
            .post(&self.url)
            .basic_auth("schnips", Some(&self.password))
            .query(&[("wait_end_of_query", "1")])
            .timeout(Duration::from_secs(10))
            .body(sql)
            .send()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if response.status() != StatusCode::OK
            || response
                .headers()
                .contains_key("x-clickhouse-exception-code")
        {
            return Err(UNAVAILABLE);
        }
        Ok(response)
    }

    async fn flush(&self, app: &App) -> Result<usize> {
        let mut tx = app.pool.begin().await?;
        let batch = sqlx::query_as::<_, (NaiveDate, Uuid, String, Uuid)>(
            "SELECT day, policy_id, event, event_id FROM events WHERE NOT sent
             ORDER BY day, event_id LIMIT $1 FOR UPDATE SKIP LOCKED",
        )
        .bind(BATCH_SIZE)
        .fetch_all(&mut *tx)
        .await?;
        if !batch.is_empty() {
            let mut ids = Vec::with_capacity(batch.len());
            let mut sql = String::from(INSERT);
            for row in &batch {
                if !valid_event(&row.2) {
                    return Err(UNAVAILABLE);
                }
                sql.push_str(&serde_json::to_string(row).map_err(|_| UNAVAILABLE)?);
                sql.push('\n');
                ids.push(row.3);
            }
            // Keep the row locks until the entire insert has been acknowledged. A
            // lost acknowledgement may cause a retry. The event UUID stays fixed,
            // so FINAL collapses repeats even before ClickHouse merges its parts.
            let response = self.execute(app, sql).await?;
            let body = response.bytes().await.map_err(|_| UNAVAILABLE)?;
            if !body.is_empty() {
                return Err(UNAVAILABLE);
            }
            sqlx::query("UPDATE events SET sent = true WHERE event_id = ANY($1)")
                .bind(&ids)
                .execute(&mut *tx)
                .await?;
        }
        tx.commit().await?;
        Ok(batch.len())
    }
}

pub async fn worker(app: App) {
    let Some(client) = ClickHouse::configured() else {
        return;
    };
    let mut failing = false;
    loop {
        match client.flush(&app).await {
            Ok(size) => {
                if failing {
                    eprintln!("Analytics export resumed");
                    failing = false;
                }
                if size == BATCH_SIZE as usize {
                    continue;
                }
            }
            Err(_) if !failing => {
                eprintln!("Analytics export failed, retaining pending events for retry");
                failing = true;
            }
            Err(_) => {}
        }
        sleep(Duration::from_secs(4)).await;
    }
}

fn valid_event(name: &str) -> bool {
    matches!(name, "issued" | "redirected" | "opened" | "redeemed")
}

#[derive(Deserialize)]
struct Window {
    days: Option<i32>,
}

impl Window {
    fn sql(self) -> Result<String> {
        let days = self.days.unwrap_or(30);
        if !(1..=90).contains(&days) {
            return Err(Error(
                StatusCode::BAD_REQUEST,
                "days must be between 1 and 90",
            ));
        }
        // Include today (UTC) in the requested number of calendar days.
        let prior = days - 1;
        Ok(format!(
            "SELECT day, policy_id, event, count() AS count
             FROM schnips.events FINAL
             WHERE day BETWEEN toDate(now('UTC')) - {prior} AND toDate(now('UTC'))
             GROUP BY day, policy_id, event ORDER BY day DESC, policy_id, event
             SETTINGS output_format_json_quote_64bit_integers = 0 FORMAT JSON"
        ))
    }
}

#[derive(Deserialize, Serialize)]
struct Stat {
    day: NaiveDate,
    policy_id: Uuid,
    event: String,
    count: u64,
}

#[derive(Deserialize)]
struct Report {
    data: Vec<Stat>,
    exception: Option<String>,
}

async fn read(app: App, actor: Actor, window: Window) -> Result<Vec<Stat>> {
    actor.manage()?;
    let sql = window.sql()?;
    let client = ClickHouse::configured().ok_or(UNAVAILABLE)?;
    let report: Report = client
        .execute(&app, sql)
        .await?
        .json()
        .await
        .map_err(|_| UNAVAILABLE)?;
    // Only the four expected event labels may reach the JSON response or a CSV cell.
    if report.exception.is_some() || !report.data.iter().all(|row| valid_event(&row.event)) {
        return Err(UNAVAILABLE);
    }
    Ok(report.data)
}

async fn analytics(
    State(app): State<App>,
    actor: Actor,
    Query(window): Query<Window>,
) -> Result<impl IntoResponse> {
    let rows = read(app, actor, window).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(rows)))
}

async fn export(
    State(app): State<App>,
    actor: Actor,
    Query(window): Query<Window>,
) -> Result<impl IntoResponse> {
    let rows = read(app, actor, window).await?;
    let mut csv = String::from("day,policy_id,event,count\r\n");
    for row in rows {
        write!(
            csv,
            "{},{},{},{}\r\n",
            row.day, row.policy_id, row.event, row.count
        )
        .expect("writing to a String cannot fail");
    }
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"schnips.csv\"",
            ),
            (header::CACHE_CONTROL, "no-store"),
        ],
        csv,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_are_inclusive_and_bounded() {
        for (days, prior) in [(None, 29), (Some(1), 0), (Some(90), 89)] {
            let Ok(sql) = (Window { days }).sql() else {
                panic!("valid window rejected")
            };
            assert!(sql.contains(&format!("toDate(now('UTC')) - {prior} AND")));
            assert!(sql.contains("events FINAL"));
        }
        for days in [-1, 0, 91] {
            assert!(Window { days: Some(days) }.sql().is_err());
        }
    }

    #[test]
    fn clickhouse_report_has_numeric_counts_and_fixed_event_names() {
        let report: Report = serde_json::from_str(
            r#"{"data":[{"day":"2026-02-01",
          "policy_id":"dab4907d-ed46-4885-876b-10ab62fb874e","event":"opened","count":20}]}"#,
        )
        .unwrap();
        assert_eq!(report.data[0].count, 20);
        assert!(valid_event(&report.data[0].event));
        assert!(!valid_event("=formula()"));
    }
}
