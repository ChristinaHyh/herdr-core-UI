//! The plan limits of the subscriptions this PC's agents are signed in to: how much of the 5-hour window, the
//! week or the month is used, and when each starts over. Each is read on its own, at its own pace, and a
//! slow or failing one holds up nobody.
//!
//! - Claude Code, Codex, OpenCode Go: one HTTPS request with the sign-in the CLI keeps on this PC
//! - Antigravity: its own `agy --print /usage`; its endpoint leaves the Gemini limits out for some accounts
//!
//! Read only, on purpose: a token is never refreshed here. Claude and Codex rotate their refresh tokens, so a
//! refresh the CLI did not make would log it out. An expired sign-in is said to be so, and its file is looked
//! at again: the CLI renews it when it runs.
//!
//! Where the sign-ins live and which endpoints state the limits follows Ovis's server/usage.ts and
//! OpenUsage (both MIT).
use crate::App;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde_json::{json, Map, Value};
use std::{cell::RefCell, env, fs, io::Read, path::{Path, PathBuf}, process::Stdio, rc::Rc, sync::OnceLock, time::Duration};
use tokio::{process::Command, sync::Mutex, task::{spawn_blocking, spawn_local}, time::{sleep, timeout}};

const MINUTE: u64 = 60_000;
/// the most a sign-in file or an answer may hold
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Clone, Copy, PartialEq)]
pub enum Why { /** a page is open */ Routine, /** an agent stopped, so some of its plan is spent */ Spent, /** a person pressed refresh */ Asked }

pub struct Provider {
    id: &'static str,
    /// the agent that spends this plan (agents.rs)
    agent: &'static str,
    /// the least time between two readings, in ms, routinely and after the agent stopped
    pace: (u64, u64),
}
/// in the order the page lists them. A reading of agy's starts its CLI, some 3 s of processor time: seldom.
const PROVIDERS: [Provider; 4] = [
    Provider { id: "claude", agent: "claude", pace: (5 * MINUTE, 2 * MINUTE) },
    Provider { id: "codex", agent: "codex", pace: (5 * MINUTE, MINUTE) },
    Provider { id: "antigravity", agent: "agy", pace: (15 * MINUTE, 3 * MINUTE) },
    Provider { id: "opencode", agent: "opencode", pace: (5 * MINUTE, MINUTE) },
];
/// even when a person asks
const LEAST: u64 = 30_000;

#[derive(Default)]
struct Slot {
    /// None: not signed in, or not read yet
    shown: RefCell<Option<Value>>,
    /// one reading at a time, and what it knows: when it read last, and until when it must not ask (epoch ms)
    pace: Mutex<Pace>,
}
#[derive(Default)]
struct Pace { read_at: u64, due_at: u64, not_before: u64, failures: u32 }
#[derive(Default)]
pub struct Usage { slots: [Slot; PROVIDERS.len()] }

#[derive(Debug, PartialEq)]
enum Fail { Expired, /** 403 */ Refused, Limited(u64), Failed(String) }
/// what a sign-in's account and plan are called, and its windows
#[derive(Debug, Default, PartialEq)]
struct Reading { account: Option<String>, plan: Option<String>, windows: Vec<Value>, credits: Option<Value>, resets: Option<Value> }
/// `Ok(None)`: not signed in here, or without such a plan
type Read1 = Result<Option<Reading>, Fail>;

pub fn known(app: &App) -> bool { app.usage.slots.iter().any(|s| s.shown.borrow().is_some()) }
pub fn payload(app: &App) -> Value {
    let providers: Vec<Value> = app.usage.slots.iter().filter_map(|s| s.shown.borrow().clone()).collect();
    json!({ "usage": { "providers": providers }, "error": null, "time": crate::now_ms() })
}

/// Reads, in the background, what is due; `agent`: only the plan that agent spends.
pub fn schedule(app: &Rc<App>, why: Why, agent: Option<&str>, delay: Duration) {
    for i in (0..PROVIDERS.len()).filter(|i| agent.is_none_or(|a| PROVIDERS[*i].agent == a)) {
        let app = app.clone();
        spawn_local(async move { sleep(delay).await; read(&app, i, why).await });
    }
}
/// Reads what is due and waits for it.
pub async fn refresh(app: &Rc<App>, why: Why) { tokio::join!(read(app, 0, why), read(app, 1, why), read(app, 2, why), read(app, 3, why)); }

async fn read(app: &Rc<App>, i: usize, why: Why) {
    let (p, slot) = (&PROVIDERS[i], &app.usage.slots[i]);
    let mut pace = slot.pace.lock().await;
    let now = crate::now_ms();
    // too soon after the last one: the next routine look (each minute) takes it up
    if why == Why::Spent { pace.due_at = pace.due_at.min(pace.read_at + p.pace.1) }
    let due = if why == Why::Asked { pace.read_at + LEAST } else { pace.due_at };
    if now < due.max(pace.not_before) { return }
    let mut got = one(p.id).await;
    // a dropped connection is no news: once more before saying so
    if matches!(got, Err(Fail::Failed(_))) { sleep(Duration::from_secs(2)).await; got = one(p.id).await }
    let now = crate::now_ms();
    pace.read_at = now;
    pace.failures = if matches!(got, Err(Fail::Failed(_))) { pace.failures + 1 } else { 0 };
    let next = match got {
        Ok(None) => { pace.due_at = now + p.pace.0; app.accounts.borrow_mut().remove(p.id); None }
        Ok(Some(r)) => {
            // read again once a window has started over
            let reset = r.windows.iter().filter_map(|w| epoch(w["resets_at"].as_str()?)).filter(|at| *at > now).min().map_or(u64::MAX, |at| at + 5_000);
            pace.due_at = (now + p.pace.0).min(reset);
            match r.account { Some(a) => app.accounts.borrow_mut().insert(p.id, a), None => app.accounts.borrow_mut().remove(p.id) };
            let mut out = Map::new();
            for (key, value) in [("id", json!(p.id)), ("key", json!(p.id)), ("plan", json!(r.plan)), ("windows", json!(r.windows)), ("problem", Value::Null), ("checked_at", json!(iso(now)))] { out.insert(key.into(), value); }
            if let Some(credits) = r.credits { out.insert("credits".into(), credits); }
            if let Some(resets) = r.resets { out.insert("resets".into(), resets); }
            Some(Value::Object(out))
        }
        Err(fail) => {
            let problem = match &fail {
                // its file is looked at again soon: nothing is asked until the CLI has renewed it
                Fail::Expired | Fail::Refused => { pace.due_at = now + if fail == Fail::Expired { MINUTE } else { p.pace.0 }; "expired" }
                Fail::Limited(wait) => { pace.not_before = now + (*wait).clamp(5 * MINUTE, 60 * MINUTE); pace.due_at = pace.not_before; "rate_limited" }
                Fail::Failed(why) => { if pace.failures == 1 { crate::log(format!("usage: {}: {why}", p.id)) } pace.due_at = now + MINUTE * (1 << pace.failures.min(4)); "failed" }
            };
            // the last numbers stay, with what is wrong beside them
            let mut old = slot.shown.borrow().clone().unwrap_or_else(|| json!({ "id": p.id, "key": p.id, "plan": null, "windows": [], "checked_at": null }));
            old["problem"] = problem.into();
            Some(old)
        }
    };
    let changed = *slot.shown.borrow() != next;
    *slot.shown.borrow_mut() = next;
    if changed { app.tell("usage", payload(app)) }
}

async fn one(id: &'static str) -> Read1 {
    if id == "antigravity" { return antigravity().await }
    spawn_blocking(move || match id { "claude" => claude(), "codex" => codex(), _ => opencode() }).await.unwrap_or_else(|e| Err(Fail::Failed(e.to_string())))
}

// ---- the providers -------------------------------------------------------------------------------

fn home() -> PathBuf { PathBuf::from(env::var_os("HOME").unwrap_or_default()) }
fn dir(name: &str, or: &str) -> PathBuf { env::var_os(name).filter(|v| !v.is_empty()).map_or_else(|| home().join(or), PathBuf::from) }
/// A JSON file; None when it is not there. One caught half written is read again.
fn file(path: &Path) -> Result<Option<Value>, Fail> {
    for last in [false, true] {
        let mut raw = Vec::new();
        match fs::File::open(path).and_then(|f| f.take(MAX_BYTES).read_to_end(&mut raw)) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(Fail::Failed(format!("{}: {e}", path.display()))),
            Ok(_) => if let Ok(value) = serde_json::from_slice(&raw) { return Ok(Some(value)) },
        }
        if !last { std::thread::sleep(Duration::from_millis(200)) }
    }
    Err(Fail::Failed(format!("{} is not JSON", path.display())))
}
fn text(v: &Value) -> Option<String> { v.as_str().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned) }
/// a number, or one sent as a string
fn number(v: &Value) -> Option<f64> { v.as_f64().or_else(|| v.as_str()?.trim().parse().ok()).filter(|n| n.is_finite()) }
fn percent(n: f64) -> f64 { (n.clamp(0.0, 100.0) * 10.0).round() / 10.0 }
fn window(kind: &str, scope: Option<&str>, used: f64, resets_at: Option<String>) -> Value { json!({ "kind": kind, "scope": scope, "used_percent": percent(used), "resets_at": resets_at }) }
fn claims(jwt: &str) -> Value { jwt.split('.').nth(1).and_then(|p| URL_SAFE_NO_PAD.decode(p.trim_end_matches('=')).ok()).and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default() }

fn get(url: &str, token: &str, headers: &[(&str, &str)]) -> Result<Value, Fail> {
    static AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    let agent = AGENT.get_or_init(|| ureq::Agent::config_builder().timeout_global(Some(Duration::from_secs(15))).http_status_as_error(false).max_redirects(0).user_agent("usage-meter").build().into());
    let host = url.split('/').nth(2).unwrap_or(url);
    let mut request = agent.get(url).header("authorization", format!("Bearer {token}")).header("accept", "application/json");
    for (name, value) in headers { request = request.header(*name, *value) }
    let mut answer = request.call().map_err(|e| Fail::Failed(format!("{host}: {e}")))?;
    match answer.status().as_u16() {
        200..=299 => {}
        401 => return Err(Fail::Expired),
        403 => return Err(Fail::Refused),
        429 => return Err(Fail::Limited(answer.headers().get("retry-after").and_then(|v| v.to_str().ok()?.trim().parse::<u64>().ok()).unwrap_or(0).saturating_mul(1000))),
        code => return Err(Fail::Failed(format!("{host}: HTTP {code}"))),
    }
    let body = answer.body_mut().with_config().limit(MAX_BYTES).read_to_string().map_err(|e| Fail::Failed(format!("{host}: {e}")))?;
    serde_json::from_str::<Value>(&body).ok().filter(Value::is_object).ok_or_else(|| Fail::Failed(format!("{host}: the answer is not a JSON object")))
}
/// an answer that states no limit where it always did is one this program no longer understands
fn stated(r: Reading, host: &str) -> Read1 { if r.windows.is_empty() && r.credits.is_none() { Err(Fail::Failed(format!("{host}: no limits in the answer"))) } else { Ok(Some(r)) } }

fn claude() -> Read1 {
    let configured = env::var_os("CLAUDE_CONFIG_DIR").filter(|v| !v.is_empty()).map(PathBuf::from);
    let (place, config) = match configured { Some(d) => (d.clone(), d.join(".claude.json")), None => (home().join(".claude"), home().join(".claude.json")) };
    let Some(file_) = file(&place.join(".credentials.json"))? else { return Ok(None) };
    let oauth = &file_["claudeAiOauth"];
    let Some(token) = text(&oauth["accessToken"]) else { return Ok(None) };
    if number(&oauth["expiresAt"]).is_some_and(|at| at <= crate::now_ms() as f64) { return Err(Fail::Expired) }
    let body = get("https://api.anthropic.com/api/oauth/usage", &token, &[("anthropic-beta", "oauth-2025-04-20")])?;
    // that file holds every project's history: only its account is wanted, and it may be large
    let account = fs::read(config).ok().and_then(|raw| serde_json::from_slice::<Value>(&raw).ok()).and_then(|v| text(&v["oauthAccount"]["emailAddress"]));
    stated(Reading { account, plan: text(&oauth["subscriptionType"]), ..claude_limits(&body) }, "claude")
}
fn claude_limits(body: &Value) -> Reading {
    let mut windows: Vec<Value> = [("five_hour", "session", None), ("seven_day", "week", None), ("seven_day_opus", "week", Some("Opus")), ("seven_day_sonnet", "week", Some("Sonnet"))].into_iter()
        .filter_map(|(key, kind, scope)| Some(window(kind, scope, number(&body[key]["utilization"])?, when(&body[key]["resets_at"])))).collect();
    // a model with a weekly limit of its own is only in `limits`; the fields above win
    for limit in body["limits"].as_array().into_iter().flatten().filter(|l| l["kind"] == "weekly_scoped") {
        let (Some(model), Some(used)) = (text(&limit["scope"]["model"]["display_name"]), number(&limit["percent"])) else { continue };
        if !windows.iter().any(|w| w["scope"] == model.as_str()) { windows.push(window("week", Some(&model), used, when(&limit["resets_at"]))) }
    }
    let extra = &body["extra_usage"];
    let credits = (extra["is_enabled"] == true).then(|| {
        let currency = text(&extra["currency"]).map_or("USD".into(), |c| c.to_uppercase());
        // amounts come in the currency's smallest unit
        let unit = if matches!(currency.as_str(), "JPY" | "KRW" | "VND" | "CLP") { 1.0 } else { 100.0 };
        let (used, limit) = (number(&extra["used_credits"]), number(&extra["monthly_limit"]));
        let share = number(&extra["utilization"]).or(match (used, limit) { (Some(u), Some(l)) if l > 0.0 => Some(u / l * 100.0), _ => None });
        json!({ "kind": "spend", "currency": currency, "used": used.map(|n| n / unit), "limit": limit.map(|n| n / unit), "used_percent": share.map(percent) })
    });
    Reading { windows, credits, ..Default::default() }
}

fn codex() -> Read1 {
    let Some(file) = file(&dir("CODEX_HOME", ".codex").join("auth.json"))? else { return Ok(None) };
    let Some(token) = text(&file["tokens"]["access_token"]) else { return Ok(None) };
    let said = claims(&token);
    if number(&said["exp"]).is_some_and(|at| at * 1000.0 <= crate::now_ms() as f64) { return Err(Fail::Expired) }
    let auth = &said["https://api.openai.com/auth"];
    let workspace = text(&file["tokens"]["account_id"]).or_else(|| text(&auth["chatgpt_account_id"]));
    let headers: Vec<(&str, &str)> = workspace.iter().map(|w| ("chatgpt-account-id", w.as_str())).collect();
    let body = get("https://chatgpt.com/backend-api/wham/usage", &token, &headers)?;
    let mut r = codex_limits(&body, crate::now_ms());
    r.account = text(&said["https://api.openai.com/profile"]["email"]).or_else(|| text(&claims(file["tokens"]["id_token"].as_str()?)["email"]));
    r.plan = r.plan.or_else(|| text(&auth["chatgpt_plan_type"]));
    if let Some(left) = number(&body["rate_limit_reset_credits"]["available_count"]).filter(|n| *n > 0.0) {
        // when the soonest expires is an extra: without it the count stands alone
        let list = get("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits", &token, &headers).unwrap_or_default();
        let soonest = list["credits"].as_array().into_iter().flatten().filter(|c| c["status"] == "available").filter_map(|c| when(&c["expires_at"])).min_by_key(|at| epoch(at));
        r.resets = Some(json!({ "available": left, "expires_at": soonest }));
    }
    stated(r, "codex")
}
fn codex_limits(body: &Value, now: u64) -> Reading {
    let windows = ["primary_window", "secondary_window"].iter().filter_map(|key| {
        let w = &body["rate_limit"][key];
        let kind = match number(&w["limit_window_seconds"]).unwrap_or(0.0) { s if s <= 21_600.0 => "session", s if s <= 129_600.0 => "day", s if s <= 691_200.0 => "week", _ => "month" };
        let resets = when(&w["reset_at"]).or_else(|| number(&w["reset_after_seconds"]).map(|s| iso(now + (s.max(0.0) * 1000.0) as u64)));
        Some(window(kind, None, number(&w["used_percent"])?, resets))
    }).collect();
    let c = &body["credits"];
    let credits = if c["unlimited"] == true { Some(json!({ "kind": "balance", "balance": null, "unlimited": true })) }
        else if c["has_credits"] == true { Some(json!({ "kind": "balance", "balance": number(&c["balance"]).filter(|n| *n > 0.0), "unlimited": false })) } else { None };
    Reading { plan: text(&body["plan_type"]), windows, credits, ..Default::default() }
}

fn opencode() -> Read1 {
    let place = dir("XDG_DATA_HOME", ".local/share").join("opencode");
    let token = match opencode_key(&place.join("opencode.db"))? {
        // its own store, once it has one, is all it reads: auth.json is what an older version left behind
        Some(key) => key,
        None => { let old = file(&place.join("auth.json"))?.unwrap_or_default(); ["opencode-go", "opencode"].iter().find_map(|p| text(&old[p]["key"]).filter(|_| old[p]["type"] == "api")) }
    };
    let Some(token) = token.or_else(|| env::var("OPENCODE_API_KEY").ok().filter(|k| !k.is_empty())) else { return Ok(None) };
    // a key without a Go subscription is refused (403): no plan to show
    let body = match get("https://opencode.ai/zen/go/v1/usage", &token, &[]) { Err(Fail::Refused) => return Ok(None), other => other? };
    // an API key says nothing of whose it is, and neither does the answer: the person may
    let account = env::var("SAMARITAN_OPENCODE_ACCOUNT").ok().map(|a| a.trim().to_owned()).filter(|a| !a.is_empty());
    stated(Reading { account, ..opencode_limits(&body) }, "opencode")
}
fn opencode_limits(body: &Value) -> Reading {
    let windows = [("rolling", "session"), ("weekly", "week"), ("monthly", "month")].iter().filter_map(|(key, kind)| { let w = &body["usage"][key]; Some(window(kind, None, number(&w["percent"])?, when(&w["resetsAt"]))) }).collect();
    Reading { plan: text(&body["plan"]).or(Some("Go".into())), windows, ..Default::default() }
}
/// The key in OpenCode 2's store: None when there is no such store, Some(None) when it holds no key (signed out).
fn opencode_key(path: &Path) -> Result<Option<Option<String>>, Fail> {
    if !path.is_file() { return Ok(None) }
    let look = || -> rusqlite::Result<Option<Option<String>>> {
        let db = rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_millis(1000))?;
        if db.query_row("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'credential')", [], |r| r.get::<_, i64>(0))? < 2 { return Ok(None) }
        for provider in ["opencode-go", "opencode"] {
            // as OpenCode chooses it: the active one, else the newest
            let row = db.query_row("SELECT value FROM credential WHERE integration_id = ? ORDER BY active DESC, time_created DESC, id DESC LIMIT 1", [provider], |r| r.get::<_, String>(0));
            match row { Err(rusqlite::Error::QueryReturnedNoRows) => continue, Err(e) => return Err(e), Ok(row) => { let v: Value = serde_json::from_str(&row).unwrap_or_default(); if v["type"] == "key" { if let Some(key) = text(&v["key"]) { return Ok(Some(Some(key))) } } } }
        }
        Ok(Some(None))
    };
    look().map_err(|e| Fail::Failed(format!("opencode.db: {e}")))
}

async fn antigravity() -> Read1 {
    let place = dir("ANTIGRAVITY_APP_DATA_DIR", ".gemini/antigravity-cli");
    // of its sign-in only the address is used: the CLI asks with the rest, and renews it
    let sign_in = place.join("antigravity-oauth-token");
    if !sign_in.is_file() { return Ok(None) }
    let account = file(&sign_in).ok().flatten().and_then(|v| text(&v["id_token_email"]));
    let Some(agy) = crate::which("agy") else { return Ok(None) };
    let run = Command::new("nice").args(["-n", "15", &agy, "--print", "/usage", "--output-format", "json", "--print-timeout", "30s"]).current_dir(env::temp_dir()).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    let out = timeout(Duration::from_secs(40), run).await.map_err(|_| Fail::Failed("agy took too long".into()))?.map_err(|e| Fail::Failed(format!("agy: {e}")))?;
    let said: Value = serde_json::from_slice(&out.stdout).map_err(|_| Fail::Failed(format!("agy --print /usage: {}, no JSON", out.status)))?;
    if said["status"] != "SUCCESS" { return Err(Fail::Failed(format!("agy --print /usage: status {}", said["status"]))) }
    stated(Reading { account, ..antigravity_limits(&said["command"]["data"]) }, "agy")
}
fn antigravity_limits(data: &Value) -> Reading {
    let windows = data["groups"].as_array().into_iter().flatten().flat_map(|g| g["buckets"].as_array().into_iter().flatten()).filter_map(|b| {
        let (kind, scope) = match b["id"].as_str()? { "gemini-5h" => ("session", None), "gemini-weekly" => ("week", None), "3p-5h" => ("session", Some("Other models")), "3p-weekly" => ("week", Some("Other models")), _ => return None };
        // a missing share is unknown, not used up
        Some(window(kind, scope, (1.0 - number(&b["remaining_fraction"])?) * 100.0, when(&b["reset_time"])))
    }).collect();
    Reading { windows, ..Default::default() }
}

// ---- times: UTC, as `2026-12-28T05:24:54Z` ------------------------------------------------------

/// A moment as an answer gives it: ISO text as it is, epoch seconds or milliseconds as ISO text.
fn when(v: &Value) -> Option<String> {
    if let Some(n) = number(v).filter(|n| *n > 0.0) { return Some(iso(if n < 1e12 { n * 1000.0 } else { n } as u64)) }
    text(v).filter(|s| epoch(s).is_some())
}
/// (days from 1970 to a date and back: Howard Hinnant's civil calendar algorithms)
fn iso(ms: u64) -> String {
    let (secs, days) = (ms / 1000 % 86_400, (ms / 86_400_000) as i64 + 719_468);
    let (era, doe) = (days / 146_097, days % 146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let (d, m) = (doy - (153 * mp + 2) / 5 + 1, if mp < 10 { mp + 3 } else { mp - 9 });
    format!("{:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}Z", yoe + era * 400 + (m <= 2) as i64, secs / 3600, secs / 60 % 60, secs % 60)
}
fn epoch(s: &str) -> Option<u64> {
    let n = |a: usize, b: usize| s.get(a..b)?.parse::<i64>().ok();
    let (y, m, d) = (n(0, 4)?, n(5, 7)?, n(8, 10)?);
    let secs = n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?;
    // the zone: Z, or +hh:mm after any fraction
    let zone = s.get(19..)?.trim_start_matches(|c: char| c == '.' || c.is_ascii_digit());
    let off = if zone.is_empty() || zone == "Z" { 0 } else { let sign = if zone.starts_with('-') { -1 } else { 1 }; sign * (zone.get(1..3)?.parse::<i64>().ok()? * 3600 + zone.get(4..6)?.parse::<i64>().ok()? * 60) };
    let y = y - (m <= 2) as i64;
    let (era, yoe) = (y / 400, y % 400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let days = era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468;
    u64::try_from((days * 86_400 + secs - off) * 1000).ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn times_go_both_ways() {
        for (ms, s) in [(0, "1970-01-01T00:00:00Z"), (951_782_400_000, "2000-02-29T00:00:00Z"), (1_798_435_494_000, "2026-12-28T05:24:54Z"), (1_798_761_599_000, "2026-12-31T23:59:59Z")] { assert_eq!(iso(ms), s); assert_eq!(epoch(s), Some(ms)); }
        assert_eq!(epoch("2026-12-28T13:24:54.123456+08:00"), Some(1_798_435_494_000));
        assert_eq!(when(&json!(1_798_435_494)), Some("2026-12-28T05:24:54Z".into()));
        assert_eq!(when(&json!("soon")), None);
    }
    #[test]
    fn claude_is_read() {
        let r = claude_limits(&json!({ "five_hour": { "utilization": 46.04, "resets_at": "2026-12-28T05:00:00.1+00:00" }, "seven_day": { "utilization": 7, "resets_at": null }, "seven_day_opus": null,
            "limits": [{ "kind": "weekly_scoped", "percent": 12, "scope": { "model": { "display_name": "Fable" } } }], "extra_usage": { "is_enabled": true, "used_credits": 150, "monthly_limit": 1000 } }));
        assert_eq!(r.windows.iter().map(|w| (w["kind"].as_str().unwrap(), w["scope"].as_str(), w["used_percent"].as_f64().unwrap())).collect::<Vec<_>>(), [("session", None, 46.0), ("week", None, 7.0), ("week", Some("Fable"), 12.0)]);
        assert_eq!(r.credits.unwrap(), json!({ "kind": "spend", "currency": "USD", "used": 1.5, "limit": 10.0, "used_percent": 15.0 }));
    }
    #[test]
    fn codex_is_read() {
        let r = codex_limits(&json!({ "plan_type": "plus", "rate_limit": { "primary_window": { "used_percent": 9, "limit_window_seconds": 18000, "reset_after_seconds": 60 }, "secondary_window": { "used_percent": 4, "limit_window_seconds": 604800, "reset_at": 1_798_435_494 } } }), 0);
        assert_eq!(r.windows, [window("session", None, 9.0, Some("1970-01-01T00:01:00Z".into())), window("week", None, 4.0, Some("2026-12-28T05:24:54Z".into()))]);
        assert!(r.credits.is_none());
    }
    #[test]
    fn an_answer_without_limits_is_a_failure() { assert!(matches!(stated(opencode_limits(&json!({ "usage": {} })), "x"), Err(Fail::Failed(_)))); }
    #[test]
    fn antigravity_is_read() {
        let r = antigravity_limits(&json!({ "groups": [{ "buckets": [{ "id": "gemini-5h", "remaining_fraction": 0.25, "reset_time": "2026-12-28T05:27:28Z" }, { "id": "3p-weekly" }, { "id": "new", "remaining_fraction": 1 }] }] }));
        assert_eq!(r.windows, [window("session", None, 75.0, Some("2026-12-28T05:27:28Z".into()))]);
    }
}
