//! HTTP: the page (packed into this program by build.sh and build.rs) and the way into the API.
//! Only this server's own address names it, so a page elsewhere (DNS rebinding) gets nothing, and what
//! changes something, or opens the socket, must come from this page.
use crate::{Job, Refused};
use axum::{body::Bytes, extract::{ws::WebSocketUpgrade, FromRequestParts, Request, State}, http::{header, HeaderMap, HeaderValue, Method, StatusCode}, response::{IntoResponse, Response}, serve::ListenerExt, Router};
use serde_json::{json, Value};
use std::{future::Future, sync::Arc};
use tokio::sync::{mpsc, oneshot};

pub struct Asset { name: &'static str, body: &'static [u8], br: Option<&'static [u8]>, gz: Option<&'static [u8]> }
include!(concat!(env!("OUT_DIR"), "/assets.rs"));
const MAX_BODY: usize = 64 * 1024;

pub struct Asked { pub post: bool, pub path: String, pub query: String, pub body: Value }
struct Gate { hosts: Vec<String>, jobs: mpsc::UnboundedSender<Job> }

pub async fn start(host: &str, port: u16, jobs: mpsc::UnboundedSender<Job>) -> impl Future<Output = ()> {
    let mut hosts = vec![format!("{host}:{port}")];
    if host == "127.0.0.1" { hosts.extend([format!("localhost:{port}"), format!("[::1]:{port}")]) }
    let listener = match tokio::net::TcpListener::bind((host, port)).await {
        Ok(listener) => listener.tap_io(|io| { let _ = io.set_nodelay(true); }),
        Err(error) => { eprintln!("cannot listen on {host}:{port}: {error}"); std::process::exit(1) }
    };
    let app = Router::new().fallback(answer).with_state(Arc::new(Gate { hosts, jobs }));
    async move { let _ = axum::serve(listener, app).await; }
}

fn reply(status: u16, value: &Value) -> Response {
    (StatusCode::from_u16(status).unwrap_or(StatusCode::BAD_GATEWAY), [(header::CONTENT_TYPE, "application/json; charset=utf-8"), (header::CACHE_CONTROL, "no-store")], value.to_string()).into_response()
}
fn refused(r: &Refused) -> Response { reply(r.status, &json!({ "error": { "kind": r.kind, "message": r.message } })) }
fn no(status: u16, kind: &str, message: &str) -> Response { refused(&Refused { status, kind: kind.into(), message: message.into() }) }

async fn answer(State(gate): State<Arc<Gate>>, request: Request) -> Response {
    let (mut parts, body) = request.into_parts();
    let said = |name: header::HeaderName| parts.headers.get(name).and_then(|v| v.to_str().ok());
    let Some(host) = said(header::HOST).filter(|h| gate.hosts.iter().any(|g| g == h)) else { return no(403, "forbidden", "unknown host") };
    let own = said(header::ORIGIN).map(|origin| origin.strip_prefix("http://") == Some(host));
    let (path, post) = (parts.uri.path().to_owned(), parts.method == Method::POST);
    if !path.starts_with("/api/") { return if matches!(parts.method, Method::GET | Method::HEAD) { asset(&path, &parts.headers) } else { no(404, "not_found", "not found") } }
    if path == "/api/live" {
        if own != Some(true) { return no(403, "forbidden", "another origin") }
        return match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(upgrade) => { let jobs = gate.jobs.clone(); upgrade.max_message_size(1024 * 1024).on_upgrade(move |socket| async move { let _ = jobs.send(Job::Socket(Box::new(socket))); }) }
            Err(_) => no(426, "upgrade", "a WebSocket is expected here"),
        };
    }
    if post && own == Some(false) { return no(403, "forbidden", "another origin") }
    let raw: Bytes = match axum::body::to_bytes(body, MAX_BODY).await { Ok(raw) => raw, Err(_) => return no(413, "too_large", "the request body is too large") };
    let body = if raw.trim_ascii().is_empty() { json!({}) } else { match serde_json::from_slice::<Value>(&raw) { Ok(v) if v.is_object() => v, Ok(_) => return no(400, "invalid_params", "the request body must be an object"), Err(_) => return no(400, "invalid_json", "the request body is not JSON") } };
    let (tx, rx) = oneshot::channel();
    let _ = gate.jobs.send(Job::Api(Asked { post, path, query: parts.uri.query().unwrap_or("").to_owned(), body }, tx));
    match rx.await { Ok(Ok(value)) => reply(200, &value), Ok(Err(r)) => refused(&r), Err(_) => no(503, "closed", "the server is leaving") }
}

/// A file of the page. Its name carries its content's hash, so it is kept for good; the page itself and its worker are asked for again.
fn asset(path: &str, headers: &HeaderMap) -> Response {
    let name = if path == "/" { "index.html" } else { &path[1..] };
    let Ok(i) = ASSETS.binary_search_by(|a| a.name.cmp(name)) else { return no(404, "not_found", "not found") };
    let a = &ASSETS[i];
    let kind = match name.rsplit('.').next().unwrap_or("") { "html" => "text/html; charset=utf-8", "js" => "text/javascript; charset=utf-8", "css" => "text/css; charset=utf-8", "svg" => "image/svg+xml", "woff2" => "font/woff2", _ => "application/octet-stream" };
    let etag = format!("\"{BUILD}\"");
    let fixed = matches!(name, "index.html" | "sw.js");
    let mut out = HeaderMap::new();
    out.insert(header::CACHE_CONTROL, HeaderValue::from_static(if fixed { "no-cache" } else { "public, max-age=31536000, immutable" }));
    out.insert(header::ETAG, HeaderValue::from_str(&etag).unwrap());
    out.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
    if headers.get(header::IF_NONE_MATCH).is_some_and(|v| v.as_bytes() == etag.as_bytes()) { return (StatusCode::NOT_MODIFIED, out).into_response() }
    out.insert(header::CONTENT_TYPE, HeaderValue::from_static(kind));
    let takes = |how: &str| headers.get(header::ACCEPT_ENCODING).and_then(|v| v.to_str().ok()).is_some_and(|v| v.split(',').any(|e| e.split(';').next().unwrap_or("").trim() == how));
    let body = match (a.br, a.gz) {
        (Some(br), _) if takes("br") => { out.insert(header::CONTENT_ENCODING, HeaderValue::from_static("br")); br }
        (_, Some(gz)) if takes("gzip") => { out.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip")); gz }
        _ => a.body,
    };
    (out, body).into_response()
}
