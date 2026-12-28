//! hc's JSON-RPC over `hc connect` in plain mode: one message per line. Calls run side by side and are
//! matched by id; what has no id is a notification. A line that ends fails its calls and is replaced.
use serde_json::{json, Value};
use std::{cell::{Cell, RefCell}, collections::HashMap, process::Stdio, rc::Rc, time::Duration};
use tokio::{io::{AsyncBufReadExt, AsyncWriteExt, BufReader}, process::Command, sync::{mpsc, oneshot, Notify}, task::spawn_local, time::timeout};

#[derive(Debug, Clone)]
pub struct HcError { pub kind: String, pub message: String }
impl HcError { pub fn new(kind: &str, message: impl Into<String>) -> Self { Self { kind: kind.into(), message: message.into() } } }
type Answer = Result<Value, HcError>;
/// a line longer than this is no message of this protocol
const MAX_LINE: usize = 32 * 1024 * 1024;

pub struct Line {
    tx: mpsc::UnboundedSender<String>,
    pending: RefCell<HashMap<u64, oneshot::Sender<Answer>>>,
    next: Cell<u64>,
    dead: Cell<bool>,
    ended: Notify,
}

impl Line {
    /// Opens a line and says hello. `heard` gets the notifications.
    pub fn open(bin: &str, heard: Option<mpsc::UnboundedSender<String>>) -> Rc<Line> {
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let line = Rc::new(Line { tx, pending: Default::default(), next: Cell::new(1), dead: Cell::new(false), ended: Notify::new() });
        let mut child = match Command::new(bin).arg("connect").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn() {
            Ok(child) => child,
            Err(_) => { line.end(); return line; }
        };
        let (mut stdin, stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
        let me = line.clone();
        spawn_local(async move {
            let mut lines = BufReader::with_capacity(64 * 1024, stdout);
            let mut buffer = Vec::new();
            loop {
                tokio::select! {
                    said = rx.recv() => match said { Some(text) => if stdin.write_all(text.as_bytes()).await.is_err() { break }, None => break },
                    _ = me.ended.notified() => break,
                    // read_until keeps what it has read in `buffer` when another branch wins
                    n = lines.read_until(b'\n', &mut buffer) => match n {
                        Ok(n) if n > 0 && buffer.len() <= MAX_LINE => if buffer.last() == Some(&b'\n') { if !me.on_line(&buffer, &heard) { break } buffer.clear(); },
                        _ => break,
                    },
                }
            }
            me.end();
            let _ = child.kill().await;
        });
        line
    }
    fn on_line(&self, raw: &[u8], heard: &Option<mpsc::UnboundedSender<String>>) -> bool {
        if raw.iter().all(|b| b.is_ascii_whitespace()) { return true; }
        let Ok(mut message) = serde_json::from_slice::<Value>(raw) else { return false };
        if let Some(id) = message["id"].as_u64() {
            let Some(call) = self.pending.borrow_mut().remove(&id) else { return true };
            let _ = call.send(match message.get("error") {
                Some(error) if error.is_object() => Err(HcError::new(error["data"]["kind"].as_str().unwrap_or("error"), error["message"].as_str().unwrap_or("hc refused the call"))),
                _ => Ok(message["result"].take()),
            });
        } else if let (Some(method), Some(heard)) = (message["method"].as_str(), heard) { let _ = heard.send(method.to_owned()); }
        true
    }
    pub async fn call(&self, method: &str, params: Value, limit: Duration) -> Answer {
        if self.dead.get() { return Err(HcError::new("closed", "hc connect ended")); }
        let id = self.next.replace(self.next.get() + 1);
        let (tx, rx) = oneshot::channel();
        self.pending.borrow_mut().insert(id, tx);
        let _ = self.tx.send(format!("{}\n", json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })));
        match timeout(limit, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err(HcError::new("closed", "hc connect ended")),
            Err(_) => { self.pending.borrow_mut().remove(&id); Err(HcError::new("timeout", format!("hc {method} timed out after {}ms", limit.as_millis()))) }
        }
    }
    pub fn dead(&self) -> bool { self.dead.get() }
    pub fn end(&self) { if !self.dead.replace(true) { self.pending.borrow_mut().clear(); self.ended.notify_one(); } }
}
