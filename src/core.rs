//! Terminal streams: one framed `hc connect` shared by every page. After a plain hello it carries
//! `[channel u32 LE][kind u8][length u32 LE][payload]`, JSON-RPC on channel 0 and a channel per
//! `terminal.attach`. hc holds a stream back once 256 KiB of it are not credited.
use serde_json::{json, Value};
use std::{cell::{Cell, RefCell}, collections::HashMap, process::Stdio, rc::Rc, time::Duration};
use tokio::{io::{AsyncReadExt, AsyncWriteExt}, process::Command, sync::{mpsc, oneshot, watch}, task::spawn_local, time::timeout};

const DATA: u8 = 0; const CREDIT: u8 = 1; const CLOSE: u8 = 2; const RESIZE: u8 = 3; const FOCUS: u8 = 4; const AUTOMATIC: u8 = 6;
const HEADER: usize = 9;
const CALL: Duration = Duration::from_secs(8);

pub enum Event { Data(Vec<u8>), Closed }
type Events = mpsc::UnboundedReceiver<Event>;
struct Call { answer: oneshot::Sender<Result<Value, String>>, events: mpsc::UnboundedSender<Event> }

pub struct Core {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    calls: RefCell<HashMap<u64, Call>>,
    channels: RefCell<HashMap<u32, mpsc::UnboundedSender<Event>>>,
    /// bytes of a channel whose answer has not come yet
    early: RefCell<HashMap<u32, Vec<Vec<u8>>>>,
    next: Cell<u64>,
    /// None: not greeted yet; Some(false): ended
    state: watch::Sender<Option<bool>>,
}

fn frame(channel: u32, kind: u8, payload: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(HEADER + payload.len());
    out.extend_from_slice(&channel.to_le_bytes()); out.push(kind); out.extend_from_slice(&(payload.len() as u32).to_le_bytes()); out.extend_from_slice(payload);
    out
}

/// This side of one attached terminal.
#[derive(Clone)]
pub struct Channel { core: Rc<Core>, id: u32, automatic: bool }
impl Channel {
    fn send(&self, kind: u8, payload: &[u8]) { if self.core.channels.borrow().contains_key(&self.id) { let _ = self.core.tx.send(frame(self.id, kind, payload)); } }
    /// `automatic`: the page's terminal made these bytes itself (a query's answer), nobody typed them
    pub fn write(&self, bytes: &[u8], automatic: bool) { self.send(if automatic && self.automatic { AUTOMATIC } else { DATA }, bytes) }
    pub fn resize(&self, cols: u16, rows: u16) { let (c, r) = (cols.to_le_bytes(), rows.to_le_bytes()); self.send(RESIZE, &[c[0], c[1], r[0], r[1]]) }
    pub fn focus(&self, on: bool) { self.send(FOCUS, &[on as u8]) }
    pub fn credit(&self, n: usize) { self.send(CREDIT, &(n as u32).to_le_bytes()) }
    pub fn close(&self) { self.send(CLOSE, &[]) }
}

impl Core {
    pub fn open(bin: &str) -> Rc<Core> {
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();
        let core = Rc::new(Core { tx, calls: Default::default(), channels: Default::default(), early: Default::default(), next: Cell::new(1), state: watch::channel(None).0 });
        let mut child = match Command::new(bin).arg("connect").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).kill_on_drop(true).spawn() {
            Ok(child) => child,
            Err(_) => { core.end(); return core; }
        };
        let (mut stdin, mut stdout) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
        let me = core.clone();
        spawn_local(async move {
            let hello = format!("{}\n", json!({ "jsonrpc": "2.0", "id": 0, "method": "hello", "params": { "generation": 1, "framed": true } }));
            // written apart from the reading: a long paste must not hold up what the terminals print
            spawn_local(async move { if stdin.write_all(hello.as_bytes()).await.is_ok() { while let Some(bytes) = rx.recv().await { if stdin.write_all(&bytes).await.is_err() { break } } } });
            let mut held: Vec<u8> = Vec::with_capacity(64 * 1024);
            let mut framed = false;
            'line: loop {
                {
                    {
                        let n = stdout.read_buf(&mut held).await;
                        if !matches!(n, Ok(n) if n > 0) { break }
                        if !framed {
                            let Some(end) = held.iter().position(|b| *b == b'\n') else { continue };
                            if serde_json::from_slice::<Value>(&held[..end]).ok().and_then(|m| m["result"]["framed"].as_bool()) != Some(true) { break }
                            held.drain(..=end); framed = true; me.state.send_replace(Some(true));
                        }
                        let mut at = 0;
                        while held.len() - at >= HEADER {
                            let head = &held[at..at + HEADER];
                            let (channel, kind) = (u32::from_le_bytes(head[..4].try_into().unwrap()), head[4]);
                            let size = u32::from_le_bytes(head[5..9].try_into().unwrap()) as usize;
                            if held.len() - at < HEADER + size { break }
                            if !me.on(channel, kind, &held[at + HEADER..at + HEADER + size]) { break 'line }
                            at += HEADER + size;
                        }
                        held.drain(..at);
                    }
                }
            }
            me.end();
            let _ = child.kill().await;
        });
        core
    }
    pub fn dead(&self) -> bool { *self.state.borrow() == Some(false) }
    fn end(&self) { self.state.send_replace(Some(false)); self.calls.borrow_mut().clear(); for (_, events) in self.channels.borrow_mut().drain() { let _ = events.send(Event::Closed); } }

    fn on(&self, channel: u32, kind: u8, payload: &[u8]) -> bool {
        if channel == 0 {
            if kind != DATA { return true; }
            let Ok(mut message) = serde_json::from_slice::<Value>(payload) else { return false };
            let opened = message["result"]["channel"].as_u64().map(|c| c as u32);
            let Some(call) = message["id"].as_u64().and_then(|id| self.calls.borrow_mut().remove(&id)) else {
                // the caller gave up on it
                if let Some(c) = opened { let _ = self.tx.send(frame(c, CLOSE, &[])); }
                return true;
            };
            match opened {
                Some(c) => {
                    for data in self.early.borrow_mut().remove(&c).unwrap_or_default() { let _ = call.events.send(Event::Data(data)); }
                    self.channels.borrow_mut().insert(c, call.events);
                    if call.answer.send(Ok(message["result"].take())).is_err() { let _ = self.tx.send(frame(c, CLOSE, &[])); }
                }
                None => { let _ = call.answer.send(Err(message["error"]["message"].as_str().unwrap_or("hc refused to open the terminal").to_owned())); }
            }
        } else if kind == DATA {
            if let Some(events) = self.channels.borrow().get(&channel) { let _ = events.send(Event::Data(payload.to_vec())); }
            else if !self.calls.borrow().is_empty() { self.early.borrow_mut().entry(channel).or_default().push(payload.to_vec()); }
        } else if kind == CLOSE {
            self.early.borrow_mut().remove(&channel);
            if let Some(events) = self.channels.borrow_mut().remove(&channel) { let _ = events.send(Event::Closed); }
        }
        true
    }

    /// Opens a terminal's stream, heard from its first byte.
    pub async fn attach(self: &Rc<Core>, params: Value) -> Result<(Channel, Events), String> {
        let mut state = self.state.subscribe();
        match timeout(CALL, state.wait_for(|s| s.is_some())).await { Ok(Ok(s)) if *s == Some(true) => {} _ => return Err("hc connect ended".into()) }
        let id = self.next.replace(self.next.get() + 1);
        let ((answer, answered), (events, heard)) = (oneshot::channel(), mpsc::unbounded_channel());
        self.calls.borrow_mut().insert(id, Call { answer, events });
        let _ = self.tx.send(frame(0, DATA, json!({ "jsonrpc": "2.0", "id": id, "method": "terminal.attach", "params": params }).to_string().as_bytes()));
        let result = match timeout(CALL, answered).await {
            Ok(Ok(result)) => result?,
            Ok(Err(_)) => return Err("hc connect ended".into()),
            Err(_) => { self.calls.borrow_mut().remove(&id); return Err("hc did not open the terminal in time".into()); }
        };
        Ok((Channel { core: self.clone(), id: result["channel"].as_u64().unwrap_or(0) as u32, automatic: result["automatic_input"] == true }, heard))
    }
}
