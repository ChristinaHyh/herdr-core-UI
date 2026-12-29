//! Samaritan: a light companion to Ovis for herdr-core (`hc`).
//!
//! One small process that holds the whole page inside it. It speaks hc's JSON-RPC over `hc connect`, keeps a
//! snapshot of every terminal and pushes it to the browser. Everything runs on one thread (tokio's current
//! thread, a LocalSet), but for the reading of the agents' session files, which has a thread of its own.
//!
//!   hc connect  <->  calls line    (hc.rs: one JSON-RPC call after another; replaced when it ends)
//!   hc connect  <->  events line   (hc.rs: hello, events.subscribe, then notifications only)
//!   hc connect  <->  streams       (core.rs: every terminal a page shows or watches)
//!   browser     <->  GET /api/live (live.rs: one WebSocket: state, limits, the terminal shown)
//!
//! Settings: SAMARITAN_PORT (8623), SAMARITAN_HOST (127.0.0.1), SAMARITAN_HC (the hc binary), SAMARITAN_NAME (what
//! SAMARITAN_SEND_KEY (what sends a message: enter, shift or ctrl, the last two with Enter),
//! the page is called, herdr-core-UI), SAMARITAN_OPENCODE_ACCOUNT (the account of OpenCode, whose key does not tell),
//! and what the agents themselves go by: CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_DATA_HOME.
mod agents; mod core; mod hc; mod live; mod queue; mod sources; mod usage; mod web;

use hc::{HcError, Line};
use serde_json::{json, Map, Value};
use std::{cell::{Cell, RefCell}, cmp::Ordering, collections::HashMap, env, path::Path, rc::Rc, time::{Duration, SystemTime, UNIX_EPOCH}};
use tokio::{sync::{mpsc, oneshot, Mutex}, task::{spawn_local, LocalSet}, time::sleep};

const CALL: Duration = Duration::from_secs(10);
/// a snapshot nobody asked for again, in case an event went unheard
const RESYNC: Duration = Duration::from_secs(15);
const MAX_HISTORY_LINES: u64 = 2_000;
/// the label a display name is kept in
const NAME_LABEL: &str = "samaritan.name";

pub fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64) }
pub fn log(text: impl std::fmt::Display) { println!("{text}") }

pub struct App {
    /// what sends a message unless a browser picked another: enter, shift or ctrl (with Enter)
    send_key: String,
    pub bin: String,
    /** what the page is called */ name: String,
    /** whose each plan is: e-mail addresses, so told only to a page set to show them (live.rs), never by the API or the log */ pub accounts: RefCell<HashMap<&'static str, String>>,
    pub pages: RefCell<Vec<Rc<live::Page>>>,
    pub usage: usage::Usage,
    calls: RefCell<Option<Rc<Line>>>,
    /** messages that wait for an agent (queue.rs) */ queue: queue::Queue,
    streams: RefCell<Option<Rc<core::Core>>>,
    terminals: RefCell<Vec<Value>>,
    status: RefCell<Value>,
    error: RefCell<Option<String>>,
    last_state: RefCell<String>,
    catalog: RefCell<Option<(std::time::Instant, Value)>>,
    due: Cell<bool>,
    refreshing: Mutex<()>,
    reader: std::sync::mpsc::Sender<Box<dyn FnOnce(&mut sources::Reader) + Send>>,
}

impl App {
    /// A call on the current line; a line that ended is replaced by the next call.
    pub async fn hc(&self, method: &str, params: Value, limit: Duration) -> Result<Value, HcError> {
        let had = self.calls.borrow().clone().filter(|line| !line.dead());
        let line = match had {
            Some(line) => line,
            None => {
                let line = Line::open(&self.bin, None);
                *self.calls.borrow_mut() = Some(line.clone());
                let hello = line.clone();
                spawn_local(async move { if let Ok(h) = hello.call("hello", json!({ "generation": 1 }), CALL).await { log(format!("hc {} on core {}", h["version"].as_str().unwrap_or("?"), h["core"]["name"].as_str().unwrap_or("?"))) } });
                // the hello is the first thing said on a line
                tokio::task::yield_now().await;
                line
            }
        };
        line.call(method, params, limit).await
    }
    pub fn core(&self) -> Rc<core::Core> {
        let mut streams = self.streams.borrow_mut();
        match &*streams { Some(core) if !core.dead() => core.clone(), _ => { let core = core::Core::open(&self.bin); *streams = Some(core.clone()); core } }
    }
    fn terminal(&self, address: &str) -> Option<Value> { self.terminals.borrow().iter().find(|t| t["address"] == address).cloned() }
    /// The terminal's size as the core last told it; None when it is gone or has ended.
    pub fn size(&self, address: &str) -> Option<(u64, u64)> { let t = self.terminal(address).filter(|t| t["state"] == "live")?; Some((t["cols"].as_u64()?, t["rows"].as_u64()?)) }

    fn state(&self) -> Map<String, Value> {
        let mut terminals = self.terminals.borrow().clone();
        terminals.sort_by(|a, b| natural(a["address"].as_str().unwrap_or(""), b["address"].as_str().unwrap_or("")));
        for t in &mut terminals { let agent = agents::of(t).map_or(Value::Null, agents::Kind::json); t["agent"] = agent }
        let mut catalog = self.catalog.borrow_mut();
        if catalog.as_ref().is_none_or(|(at, _)| at.elapsed() > Duration::from_secs(60)) { *catalog = Some((std::time::Instant::now(), agents::catalog())) }
        let error = self.error.borrow().clone();
        json!({ "ok": error.is_none(), "error": error, "name": self.name, "send_key": self.send_key, "queues": self.queue.json(), "core": *self.status.borrow(), "terminals": terminals, "catalog": catalog.as_ref().unwrap().1 }).as_object().unwrap().clone()
    }
    fn state_now(&self) -> Value { let mut state = self.state(); state.insert("time".into(), now_ms().into()); Value::Object(state) }
    pub fn tell(&self, event: &str, data: Value) { let m = json!({ "event": event, "data": data }); for page in self.pages.borrow().iter() { page.say(&m) } }
    /// What a page is told as it connects. `build` names the page this server holds: an older one renews itself.
    pub fn greet(self: &Rc<Self>, page: &live::Page) {
        page.say(&json!({ "event": "build", "data": web::BUILD }));
        page.say(&json!({ "event": "state", "data": self.state_now() }));
        if usage::known(self) { page.say(&json!({ "event": "usage", "data": usage::payload(self) })) }
        usage::schedule(self, usage::Why::Routine, None, Duration::ZERO);
    }

    async fn refresh(self: &Rc<Self>) {
        let _one = self.refreshing.lock().await;
        let (list, status) = tokio::join!(self.hc("terminal.list", json!({ "all": true }), CALL), self.hc("server.status", json!({}), CALL));
        match (list, status) {
            (Ok(mut list), Ok(status)) => {
                let next: Vec<Value> = match list["terminals"].take() { Value::Array(all) => all.into_iter().filter(|t| t["address"].is_string()).collect(), _ => vec![] };
                // an agent that stopped working has spent some of its plan
                let before: HashMap<String, bool> = self.terminals.borrow().iter().map(|t| (t["address"].as_str().unwrap_or("").to_owned(), t["status"]["state"] == "working")).collect();
                if !self.pages.borrow().is_empty() {
                    for t in next.iter().filter(|t| t["status"]["state"] != "working" && before.get(t["address"].as_str().unwrap_or("")) == Some(&true)) {
                        if let Some(agent) = agents::of(t) { usage::schedule(self, usage::Why::Spent, Some(agent.id), Duration::from_secs(4)) }
                    }
                }
                self.queue.only(&next); *self.terminals.borrow_mut() = next; *self.status.borrow_mut() = status; *self.error.borrow_mut() = None;
            }
            (Err(error), _) | (_, Err(error)) => *self.error.borrow_mut() = Some(error.message),
        }
        // every page, unless nothing changed since the last one sent (the resync included)
        let state = Value::Object(self.state());
        let text = state.to_string();
        if *self.last_state.borrow() != text { *self.last_state.borrow_mut() = text; self.tell("state", self.state_now()) }
    }
    /// Many events can follow one action (status, turn, title): one reading answers them all.
    pub fn refresh_soon(self: &Rc<Self>, delay: u64) {
        if self.due.replace(true) { return }
        let app = self.clone();
        spawn_local(async move { sleep(Duration::from_millis(delay)).await; app.due.set(false); app.refresh().await });
    }
    /// Follows hc's events for as long as this process runs; a line that ends is reopened.
    async fn follow(self: Rc<Self>) {
        loop {
            let (heard, mut events) = mpsc::unbounded_channel();
            let line = Line::open(&self.bin, Some(heard));
            let opened = async { line.call("hello", json!({ "generation": 1 }), CALL).await?; line.call("events.subscribe", json!({}), CALL).await };
            match opened.await {
                Ok(_) => {
                    log("following hc events");
                    self.refresh_soon(0);
                    // the reader task holds the only sender but this line's own: poll its end too
                    loop {
                        tokio::select! {
                            method = events.recv() => match method.as_deref() { Some("event") => self.refresh_soon(80), Some("missed") => self.refresh_soon(0), Some(_) => {}, None => break },
                            _ = sleep(Duration::from_secs(1)), if line.dead() => break,
                        }
                    }
                }
                Err(error) => { log(format!("events line: {}", error.message)); line.end() }
            }
            sleep(Duration::from_secs(1)).await;
        }
    }

    /// Asks the session records, on their own thread, about a terminal's agent.
    async fn recorded<T: Default + Send + 'static>(&self, address: &str, ask: impl FnOnce(&mut sources::Reader, &sources::Target) -> T + Send + 'static) -> T {
        let Some(t) = self.terminal(address) else { return T::default() };
        let target = sources::Target {
            address: address.into(), agent: agents::of(&t).map_or("", |k| k.id).into(), title: t["title"].as_str().unwrap_or("").into(),
            pids: [&t["foreground"]["pid"], &t["pid"]].iter().filter_map(|p| p.as_u64()).collect(),
            cwd: t["foreground"]["cwd"].as_str().filter(|c| !c.is_empty()).or(t["cwd"].as_str()).unwrap_or("").trim_end_matches('/').into(),
        };
        let (tx, rx) = oneshot::channel();
        let _ = self.reader.send(Box::new(move |reader| { let _ = tx.send(ask(reader, &target)); }));
        rx.await.unwrap_or_default()
    }
    /// A terminal's screen as text, and what its agent recorded.
    pub async fn read_screen(&self, address: &str, lines: u64) -> Result<(Map<String, Value>, sources::Sources), HcError> {
        let read = self.hc("terminal.read", json!({ "terminal": address, "lines": lines.min(MAX_HISTORY_LINES) }), CALL).await?;
        let mut out = read.as_object().cloned().unwrap_or_default();
        let mut found = self.recorded(address, |reader, t| reader.read(t)).await;
        out.insert("src".into(), found.tag.clone().into());
        out.insert("model".into(), found.model.take().into());
        Ok((out, found))
    }
    /// Turns of the conversation from before `to` (sources.rs).
    pub async fn older(&self, address: &str, to: usize, from: Option<usize>) -> (usize, Vec<Value>) { self.recorded(address, move |reader, t| reader.older(t, to, from)).await }
}

/// Addresses in the order a person counts: t9 before t10.
fn natural(a: &str, b: &str) -> Ordering {
    let (mut a, mut b) = (a.as_bytes(), b.as_bytes());
    loop {
        let (Some(x), Some(y)) = (a.first(), b.first()) else { return a.len().cmp(&b.len()) };
        if x.is_ascii_digit() && y.is_ascii_digit() {
            let run = |s: &[u8]| s.iter().take_while(|c| c.is_ascii_digit()).count();
            let (i, j) = (run(a), run(b));
            let number = |s: &[u8]| std::str::from_utf8(s).unwrap_or("0").parse::<u128>().unwrap_or(u128::MAX);
            let order = number(&a[..i]).cmp(&number(&b[..j]));
            if order != Ordering::Equal { return order }
            (a, b) = (&a[i..], &b[j..]);
        } else if x != y { return x.cmp(y) } else { (a, b) = (&a[1..], &b[1..]) }
    }
}
pub fn valid_address(a: &str) -> bool { a.bytes().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == b'_') && a.bytes().all(|c| c.is_ascii_alphanumeric() || b"_./-".contains(&c)) }
/// Where a program is on this process's PATH.
pub fn which(name: &str) -> Option<String> {
    use std::os::unix::fs::PermissionsExt;
    let runs = |p: &Path| p.metadata().is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0);
    if name.contains('/') { return runs(Path::new(name)).then(|| name.to_owned()) }
    env::split_paths(&env::var_os("PATH")?).map(|dir| dir.join(name)).find(|p| runs(p)).and_then(|p| p.to_str().map(str::to_owned))
}

// ---- what the page asks for over HTTP ----------------------------------------------------------

pub struct Refused { pub status: u16, pub kind: String, pub message: String }
fn refuse(status: u16, kind: &str, message: impl Into<String>) -> Refused { Refused { status, kind: kind.into(), message: message.into() } }
fn invalid(message: impl Into<String>) -> Refused { refuse(400, "invalid_params", message) }
impl From<HcError> for Refused {
    fn from(e: HcError) -> Self { refuse(match e.kind.as_str() { "not_found" => 404, "invalid_params" => 400, "closed" | "timeout" => 503, _ => 502 }, &e.kind, e.message) }
}
fn text_of<'a>(value: &'a Value, name: &str, max: usize) -> Result<&'a str, Refused> {
    let text = value.as_str().ok_or_else(|| invalid(format!("{name} must be a string")))?;
    if text.encode_utf16().count() > max { Err(invalid(format!("{name} is too long"))) } else { Ok(text) }
}

pub enum Job { Socket(Box<axum::extract::ws::WebSocket>), Api(web::Asked, oneshot::Sender<Result<Value, Refused>>) }

async fn api(app: &Rc<App>, asked: web::Asked) -> Result<Value, Refused> {
    let parts: Vec<&str> = asked.path.trim_start_matches("/api/").split('/').collect();
    let query = |name: &str| asked.query.split('&').find_map(|q| q.strip_prefix(name)?.strip_prefix('=')).unwrap_or("");
    let valid = |a: &str| if valid_address(a) { Ok(()) } else { Err(invalid("invalid terminal address")) };
    match (asked.post, parts.as_slice()) {
        (false, ["state"]) => Ok(app.state_now()),
        (false, ["health"]) => { let error = app.error.borrow().clone(); Ok(json!({ "ok": error.is_none(), "error": error, "terminals": app.terminals.borrow().len(), "build": web::BUILD })) }
        (false, ["usage"]) => { usage::refresh(app, if query("refresh") == "1" { usage::Why::Asked } else { usage::Why::Routine }).await; Ok(usage::payload(app)) }
        (false, ["terminal", address, "read"]) => { 
            valid(address)?;
            let (mut out, found) = app.read_screen(address, query("lines").parse().unwrap_or(0)).await?;
            if found.tag != query("src") { out.insert("messages".into(), found.messages.into()); out.insert("prompts".into(), found.prompts); }
            Ok(Value::Object(out))
        }
        (true, ["terminal", address, action]) => { valid(address)?; let result = act(app, address, action, &asked.body).await; app.refresh_soon(0); Ok(json!({ "result": result? })) }
        (true, ["run"]) => Ok(json!({ "result": run(app, &asked.body).await? })),
        _ => Err(refuse(404, "not_found", "no such API route")),
    }
}

async fn act(app: &Rc<App>, t: &str, action: &str, body: &Value) -> Result<Value, Refused> {
    let secs = Duration::from_secs;
    Ok(match action {
        "interrupt" => { app.queue.stopped(t); app.hc("terminal.interrupt", json!({ "terminal": t, "timeout": body["timeout"].as_f64().map_or(json!(10), |n| json!(n)) }), secs(25)).await? }
        "kill" => app.hc("terminal.kill", json!({ "terminal": t }), CALL).await?,
        "rm" => app.hc("terminal.rm", json!({ "terminal": t }), CALL).await?,
        "keep" => app.hc("terminal.keep", json!({ "terminal": t, "keep": body["keep"] == true }), CALL).await?,
        "label" => {
            let labels = body["labels"].as_object().ok_or_else(|| invalid("labels must be an object"))?;
            for (key, value) in labels {
                if key.is_empty() || key.len() > 64 || !key.bytes().all(|c| c.is_ascii_alphanumeric() || b"_.-".contains(&c)) { return Err(invalid(format!("invalid label name {key}"))) }
                text_of(value, &format!("labels.{key}"), 256)?;
            }
            app.hc("terminal.label", json!({ "terminal": t, "labels": labels }), CALL).await?
        }
        "send" => {
            let params = json!({ "terminal": t, "text": text_of(&body["text"], "text", 16_384)?, "force": body["force"] == true });
            app.queue.direct(t);
            let result = app.hc("terminal.send", params, secs(35)).await;
            app.queue.direct_done(t, result.as_ref().ok()); result?
        }
        "queue" => {
            let (op, id) = (body["op"].as_str().unwrap_or(""), body["id"].as_u64().unwrap_or(0));
            if op == "now" { return Ok(queue::send(app, t, id).await?) }
            // (just started, the list may not be here yet)
            if !app.terminals.borrow().is_empty() && app.terminal(t).is_none() { return Err(refuse(404, "not_found", "no such terminal")) }
            let text = if matches!(op, "add" | "edit") { text_of(&body["text"], "text", 16_384)? } else { "" };
            app.queue.ask(t, op, id, text, body["on"] == true).map_err(invalid)?; Value::Null
        }
        "keys" => {
            let keys: Vec<&str> = body["keys"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
            if keys.is_empty() { return Err(invalid("keys must name at least one key")) }
            app.hc("terminal.keys", json!({ "terminal": t, "keys": keys }), CALL).await?
        }
        _ => return Err(invalid("unknown terminal or action")),
    })
}

/// Starts a program in a new terminal: its command resolved on this side (the core's PATH may be shorter than the user's).
async fn run(app: &Rc<App>, body: &Value) -> Result<Value, Refused> {
    let mut argv: Vec<String> = body["argv"].as_array().into_iter().flatten().filter_map(Value::as_str).filter(|a| !a.trim().is_empty()).map(str::to_owned).collect();
    // a terminal alone: the user's own shell
    if body["shell"] == true { argv = vec![env::var("SHELL").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "/bin/sh".into())] }
    let Some(first) = argv.first_mut() else { return Err(invalid("argv is required")) };
    if let Some(path) = which(first) { *first = path }
    let given = |name: &str| body[name].as_str().map(str::trim).filter(|s| !s.is_empty());
    let mut labels = json!({ "samaritan": "1" });
    if let Some(label) = given("label") { labels[NAME_LABEL] = label.chars().take(80).collect::<String>().into() }
    let mut params = json!({ "argv": argv, "keep": true, "no_parent": true, "labels": labels });
    if let Some(cwd) = given("cwd") { params["cwd"] = cwd.into() }
    if let Some(name) = given("name") {
        if name.len() > 32 || !name.bytes().all(|c| matches!(c, b'a'..=b'z' | b'0'..=b'9' | b'.' | b'_' | b'-')) { return Err(invalid("a name is 1-32 of a-z 0-9 - _ .")) }
        params["name"] = name.into();
    }
    let result = app.hc("terminal.run", params, Duration::from_secs(20)).await?;
    // a first message waits for the agent's own screen to settle: send types after a quiet pause
    if let Some(message) = given("message") {
        sleep(Duration::from_millis(1500)).await;
        let text: String = message.chars().take(16_384).collect();
        if let Err(e) = app.hc("terminal.send", json!({ "terminal": result["address"], "text": text }), Duration::from_secs(35)).await { log(format!("first message to {} not sent: {}", result["address"], e.message)) }
    }
    app.refresh_soon(0);
    Ok(result)
}

fn main() {
    let setting = |name: &str, or: &str| env::var(format!("SAMARITAN_{name}")).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| or.to_owned());
    let (host, port) = (setting("HOST", "127.0.0.1"), setting("PORT", "8623").parse::<u16>().expect("SAMARITAN_PORT must be a port"));
    let (reader, asked) = std::sync::mpsc::channel::<Box<dyn FnOnce(&mut sources::Reader) + Send>>();
    std::thread::spawn(move || { let mut reader = sources::Reader::new(); while let Ok(ask) = asked.recv() { ask(&mut reader) } });
    let app = App {
        bin: setting("HC", "herdr-core"), send_key: setting("SEND_KEY", "enter"), queue: queue::Queue::open(port), name: setting("NAME", "herdr-core-UI"), accounts: Default::default(), pages: Default::default(), usage: Default::default(), calls: Default::default(), streams: Default::default(), terminals: Default::default(),
        status: Default::default(), error: Default::default(), last_state: Default::default(), catalog: Default::default(), due: Cell::new(false), refreshing: Mutex::new(()), reader,
    };
    let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("no runtime");
    LocalSet::new().block_on(&runtime, async move {
        let app = Rc::new(app);
        let (jobs, mut asked) = mpsc::unbounded_channel::<Job>();
        let server = web::start(&host, port, jobs).await;
        log(format!("samaritan {} on http://{host}:{port} (hc: {} -> {})", web::BUILD, app.bin, which(&app.bin).unwrap_or_else(|| "not on PATH".into())));
        spawn_local(app.clone().follow());
        spawn_local(queue::run(app.clone()));
        let (mut resync, mut limits) = (tokio::time::interval(RESYNC), tokio::time::interval(Duration::from_secs(60)));
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("no signals");
        tokio::pin!(server);
        loop {
            tokio::select! {
                Some(job) = asked.recv() => match job {
                    Job::Socket(socket) => { spawn_local(live::serve(app.clone(), *socket)); }
                    Job::Api(asked, answer) => { let app = app.clone(); spawn_local(async move { let _ = answer.send(api(&app, asked).await); }); }
                },
                _ = resync.tick() => app.refresh_soon(0),
                // the limits are read only while someone looks
                _ = limits.tick() => if !app.pages.borrow().is_empty() { usage::schedule(&app, usage::Why::Routine, None, Duration::ZERO) },
                _ = &mut server => break,
                _ = term.recv() => break,
                _ = tokio::signal::ctrl_c() => break,
            }
        }
        log("leaving");
    });
    std::process::exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn addresses_sort_as_counted() { let mut a = vec!["t10", "t9", "t3g", "t30", "t3b"]; a.sort_by(|a, b| natural(a, b)); assert_eq!(a, ["t3b", "t3g", "t9", "t10", "t30"]); }
    #[test]
    fn addresses_are_checked() { assert!(valid_address("pc/t3")); assert!(!valid_address("../x")); assert!(!valid_address("t3 x")); assert!(!valid_address("")); }
}
