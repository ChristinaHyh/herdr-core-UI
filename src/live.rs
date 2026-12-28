//! The page's one WebSocket (GET /api/live), open for as long as the page is: the state and the limits come
//! over it, and the terminal the page shows, so going to another one is a message and not a new connection
//! (over an SSH tunnel each connection costs two round trips before its first byte). The page says:
//!
//! - `{show:"term"|"screen", n, address, ...}` what it shows now; the answer starts with `{n, begin}`.
//!   `term` is the terminal itself: hc's bytes for xterm.js, keys and sizes back. `screen` is the screen's
//!   text for the chat, read again when the terminal printed something.
//! - `{warm:true, address}` a screen once, ahead of its being opened.
//!
//! A screen goes as what changed of the one the page has. Nothing is polled: an idle terminal costs nothing.
use crate::{core::{Channel, Event}, App};
use axum::extract::ws::{Message, WebSocket};
use flate2::{Compress, Compression, FlushCompress};
use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Map, Value};
use std::{cell::{Cell, RefCell}, collections::HashMap, rc::Rc, time::Duration};
use tokio::{sync::mpsc, task::spawn_local, time::{interval_at, sleep, sleep_until, Instant}};

/// the least time between two reads of a screen that keeps printing
const READ_GAP: Duration = Duration::from_millis(500);
/// an agent records an answer a moment after drawing it: one more look once the screen has settled
const SETTLE: Duration = Duration::from_millis(1500);
/// agents take a full pty read for a paste of its own: a draft goes in as short pieces of typing
const PIECE: usize = 60;
const PIECE_GAP: Duration = Duration::from_millis(12);
/// lines above the screen a terminal starts with (the chat has the rest): they are sent each time it is opened
const HISTORY: u32 = 300;
/// output that keeps coming goes to the page in one message per this long; the first after a quiet moment goes at once
const GATHER: Duration = Duration::from_millis(8);
/// hc is told in lots of this much (it stops at 256 KiB untold), not once per frame
const CREDIT_LOT: usize = 64 * 1024;
const HOLDS: usize = 8;
const PING: Duration = Duration::from_secs(30);

enum Out { Json(String), Bytes(Vec<u8>) }
struct Base { text: Vec<u16>, meta: String, src: String, messages: Vec<String> }
pub struct Page {
    out: mpsc::UnboundedSender<Out>,
    gone: Cell<bool>,
    /// what the page holds of each terminal's screen: the next one goes as the difference
    bases: RefCell<HashMap<String, Base>>,
    /// terminals this page has shown and left: kept attached, so each keeps the size it was shown at
    holds: RefCell<Vec<(String, Channel)>>,
}
impl Page {
    pub fn say(&self, data: &Value) { let _ = self.out.send(Out::Json(data.to_string())); }
}

/// The terminal a page shows: its messages go to `tx`; dropping `tx` leaves it. `over` silences it at once.
struct View { tx: mpsc::UnboundedSender<Value>, over: Rc<Cell<bool>> }
impl Drop for View { fn drop(&mut self) { self.over.set(true) } }

/// Deflates everything a page is sent as one stream for the life of its socket, so a message costs only what
/// the earlier ones did not hold already. Inside: `[kind u8][length u32 LE][payload]`, 0 JSON, 1 a terminal's bytes.
fn pack(deflate: &mut Compress, items: &[Out]) -> Vec<u8> {
    let mut raw = Vec::new();
    for item in items {
        let (kind, body): (u8, &[u8]) = match item { Out::Json(text) => (0, text.as_bytes()), Out::Bytes(bytes) => (1, bytes) };
        raw.push(kind); raw.extend_from_slice(&(body.len() as u32).to_le_bytes()); raw.extend_from_slice(body);
    }
    let (mut out, start) = (Vec::with_capacity(raw.len() / 3 + 64), deflate.total_in());
    loop {
        let done = (deflate.total_in() - start) as usize;
        let _ = deflate.compress_vec(&raw[done..], &mut out, FlushCompress::Sync);
        // a sync flush is over once room is left in the output
        if (deflate.total_in() - start) as usize == raw.len() && out.len() < out.capacity() { return out; }
        out.reserve(out.capacity().max(1024));
    }
}

pub async fn serve(app: Rc<App>, socket: WebSocket) {
    let (mut sink, mut stream) = socket.split();
    let (out, mut outs) = mpsc::unbounded_channel();
    let page = Rc::new(Page { out, gone: Cell::new(false), bases: Default::default(), holds: Default::default() });
    let writer = spawn_local(async move {
        let mut deflate = Compress::new(Compression::new(6), false);
        let mut ping = interval_at(Instant::now() + PING, PING);
        loop {
            let message = tokio::select! {
                item = outs.recv() => {
                    let Some(item) = item else { break };
                    let mut items = vec![item];
                    while let Ok(more) = outs.try_recv() { items.push(more) }
                    Message::Binary(pack(&mut deflate, &items).into())
                }
                _ = ping.tick() => Message::Ping(Default::default()),
            };
            if sink.send(message).await.is_err() { break }
        }
    });
    app.greet(&page);
    app.pages.borrow_mut().push(page.clone());
    let mut view: Option<View> = None;
    // a page that answers no ping for this long is gone (a laptop asleep, a tunnel cut)
    while let Ok(Some(Ok(message))) = tokio::time::timeout(PING * 4, stream.next()).await {
        let Message::Text(text) = message else { if matches!(message, Message::Close(_)) { break } continue };
        let Ok(m) = serde_json::from_str::<Value>(&text) else { continue };
        let address = m["address"].as_str().unwrap_or("").to_owned();
        if let Some(show) = m.get("show") {
            view = None;
            let kind = show.as_str().unwrap_or("");
            if !crate::valid_address(&address) || !matches!(kind, "term" | "screen") { continue }
            // from here on what comes belongs to this view
            page.say(&json!({ "n": m["n"], "begin": true }));
            let (tx, rx) = mpsc::unbounded_channel();
            let over = Rc::new(Cell::new(false));
            view = Some(View { tx, over: over.clone() });
            if kind == "term" { spawn_local(term_view(app.clone(), page.clone(), address, m, rx, over)); } else { spawn_local(screen_view(app.clone(), page.clone(), address, m, rx, over)); }
        } else if m["warm"] == true {
            if crate::valid_address(&address) {
                let (app, page) = (app.clone(), page.clone());
                spawn_local(async move { push_screen(&app, &page, &address, lines_of(&m), &m, true).await });
            }
        } else if m["older"] == true {
            // the conversation from before what the screen holds
            if crate::valid_address(&address) {
                let (app, page) = (app.clone(), page.clone());
                spawn_local(async move {
                    let (from, turns) = app.older(&address, whole(&m["to"], 0, 1 << 20, 0) as usize, m["from"].as_u64().map(|n| n as usize)).await;
                    page.say(&json!({ "older": address, "from": from, "turns": turns }));
                });
            }
        } else if m["accounts"] == true { page.say(&json!({ "accounts": *app.accounts.borrow() }))
        } else if m["ping"].is_number() { page.say(&json!({ "pong": m["ping"] })) }
        else if let Some(view) = &view { let _ = view.tx.send(m); }
    }
    page.gone.set(true);
    app.pages.borrow_mut().retain(|p| !Rc::ptr_eq(p, &page));
    drop(view);
    for (_, channel) in page.holds.borrow_mut().drain(..) { channel.close() }
    writer.abort();
}

fn whole(value: &Value, min: u64, max: u64, or: u64) -> u64 { value.as_f64().map(|n| n.floor()).filter(|n| *n >= min as f64 && *n <= max as f64).map_or(or, |n| n as u64) }
fn lines_of(m: &Value) -> u64 { whole(&m["lines"], 0, 2000, 400) }
fn color(value: &Value) -> Option<&str> { value.as_str().filter(|c| c.len() == 7 && c.starts_with('#') && c[1..].bytes().all(|b| b.is_ascii_hexdigit())) }

struct Typed { text: String, automatic: bool, pause: bool }
/// The composer's draft, typed and not sent: a newline (ctrl+j) is its only control character.
fn draft_pieces(draft: &str) -> Vec<String> {
    let clean: Vec<char> = draft.replace("\r\n", "\n").replace('\r', "\n").chars().take(8192).map(|c| if c != '\n' && c.is_control() { ' ' } else { c }).collect();
    clean.chunks(PIECE).map(|piece| piece.iter().collect()).collect()
}

async fn term_view(app: Rc<App>, page: Rc<Page>, address: String, m: Value, mut said: mpsc::UnboundedReceiver<Value>, over: Rc<Cell<bool>>) {
    let n = m["n"].clone();
    let mut display = Map::new();
    for key in ["fg", "bg"] { if let Some(c) = color(&m[key]) { display.insert(key.into(), c.into()); } }
    let params = json!({ "terminal": address, "cols": whole(&m["cols"], 20, 500, 120), "rows": whole(&m["rows"], 5, 300, 40), "history": HISTORY, "display": display });
    let lost = |reason: &str| if !over.get() { page.say(&json!({ "n": n, "lost": reason })) };
    let (channel, mut events) = match app.core().attach(params).await { Ok(opened) => opened, Err(error) => return lost(&error) };
    channel.focus(true);
    // the size is this view's now: the hold that kept it can go
    let before = { let mut holds = page.holds.borrow_mut(); holds.iter().position(|(a, _)| *a == address).map(|i| holds.remove(i).1) };
    if let Some(before) = before { before.close() }
    if !over.get() { page.say(&json!({ "n": n, "ready": true })) }

    // keys keep their order, and a draft typed piece by piece holds up nothing but the keys after it
    let (keys, mut typed) = mpsc::unbounded_channel::<Typed>();
    let to = channel.clone();
    let typist = spawn_local(async move { while let Some(t) = typed.recv().await { to.write(t.text.as_bytes(), t.automatic); if t.pause { sleep(PIECE_GAP).await } } });
    let (mut held, mut free_at) = (Vec::<u8>::new(), Instant::now());
    let mut open = true;
    loop {
        tokio::select! {
            biased;
            m = said.recv() => {
                let Some(m) = m else { break };
                // hc is credited by what the page has drawn, so output never piles up on the way to a slow one
                if let Some(ack) = m["ack"].as_u64() { if ack > 0 && ack < 1 << 28 { channel.credit(ack as usize) } }
                else if let Some(i) = m["i"].as_str() { let _ = keys.send(Typed { text: i.into(), automatic: m["a"] == true, pause: false }); }
                else if m["size"].is_array() { let (c, r) = (whole(&m["size"][0], 20, 500, 0), whole(&m["size"][1], 5, 300, 0)); if c > 0 && r > 0 { channel.resize(c as u16, r as u16) } }
                else if let Some(focus) = m["focus"].as_bool() { channel.focus(focus) }
                else if let Some(draft) = m["draft"].as_str() { for text in draft_pieces(draft) { let _ = keys.send(Typed { text, automatic: false, pause: true }); } }
                else if m["back"].is_number() { let mut left = whole(&m["back"], 0, 8192, 0) as usize; while left > 0 { let k = left.min(PIECE); let _ = keys.send(Typed { text: "\x7f".repeat(k), automatic: false, pause: true }); left -= k } }
            }
            event = events.recv(), if open => match event {
                Some(Event::Data(data)) => held.extend_from_slice(&data),
                _ => { open = false; if !held.is_empty() && !over.get() { let _ = page.out.send(Out::Bytes(std::mem::take(&mut held))); } lost("closed") }
            },
            _ = sleep_until(free_at), if !held.is_empty() => {
                if !over.get() { let _ = page.out.send(Out::Bytes(std::mem::take(&mut held))); } else { held.clear() }
                free_at = Instant::now() + GATHER;
            }
        }
    }
    drop(keys);
    let _ = typist.await;
    if !open || page.gone.get() { channel.close(); return }
    // kept, unseen, until the page goes: hc would give the terminal its former size back at once, and each
    // change of size makes an agent draw its conversation again (or leaves its history in two widths)
    channel.focus(false);
    if !held.is_empty() { channel.credit(held.len()) }
    let old = {
        let mut holds = page.holds.borrow_mut();
        let mut old: Vec<Channel> = Vec::new();
        if let Some(i) = holds.iter().position(|(a, _)| *a == address) { old.push(holds.remove(i).1) }
        holds.push((address, channel.clone()));
        if holds.len() > HOLDS { old.push(holds.remove(0).1) }
        old
    };
    for channel in old { channel.close() }
    let mut unsaid = 0;
    while let Some(Event::Data(data)) = events.recv().await { unsaid += data.len(); if unsaid >= CREDIT_LOT { channel.credit(unsaid); unsaid = 0 } }
}

/// Names a text (app.js has the same): two 32-bit FNV-1a sums over its UTF-16 units, and its length.
fn digest(text: &[u16]) -> String {
    let (mut a, mut b) = (0x811c9dc5u32, 0x1234567u32);
    for c in text { a = (a ^ *c as u32).wrapping_mul(0x01000193); b = (b ^ *c as u32).wrapping_mul(0x01000197) }
    format!("{a:x}.{b:x}.{}", text.len())
}
/// What both share at the start and at the end, in UTF-16 units, no surrogate pair cut in two.
fn shared(new: &[u16], old: &[u16]) -> (usize, usize) {
    let most = new.len().min(old.len());
    let mut at = new.iter().zip(old).take_while(|(a, b)| a == b).count();
    if at > 0 && (0xd800..0xdc00).contains(&new[at - 1]) { at -= 1 }
    let mut end = new.iter().rev().zip(old.iter().rev()).take(most - at).take_while(|(a, b)| a == b).count();
    if end > 0 && (0xdc00..0xe000).contains(&new[new.len() - end]) { end -= 1 }
    (at, end)
}

/// Reads a terminal's screen and sends the page what it does not have of it.
async fn push_screen(app: &Rc<App>, page: &Rc<Page>, address: &str, lines: u64, m: &Value, always: bool) {
    let src = page.bases.borrow().get(address).map(|b| b.src.clone()).unwrap_or_else(|| m["src"].as_str().unwrap_or("").to_owned());
    let (mut read, found) = match app.read_screen(address, lines).await {
        Ok(read) => read,
        Err(error) => return page.say(&json!({ "screen": address, "error": error.message })),
    };
    let news = found.tag != src;
    let text: Vec<u16> = read.remove("text").as_ref().and_then(Value::as_str).unwrap_or("").encode_utf16().collect();
    let meta = Value::Object(read.clone()).to_string();
    let mut bases = page.bases.borrow_mut();
    let kept = bases.get(address);
    // a page that kept this very screen from an earlier visit is only told so
    let same = kept.is_none() && m["have"].as_str().is_some_and(|have| have == digest(&text));
    let old: &[u16] = match kept { Some(base) => &base.text, None if same => &text, None => &[] };
    if !always && !news && kept.is_some_and(|base| base.text == text && base.meta == meta) { return }
    let (at, end) = shared(&text, old);
    read.insert("screen".into(), address.into());
    read.insert("at".into(), at.into());
    read.insert("del".into(), (old.len() - at - end).into());
    read.insert("ins".into(), String::from_utf16_lossy(&text[at..text.len() - end]).into());
    if same { read.insert("same".into(), true.into()); }
    if news {
        // the answers it has stay: one new answer is sent as one
        let had: &[String] = kept.map_or(&[], |base| &base.messages);
        let drop = (0..=had.len()).find(|n| found.messages.starts_with(&had[*n..])).unwrap_or(had.len());
        let more = &found.messages[had.len() - drop..];
        if kept.is_some() && drop < had.len() { read.insert("more".into(), json!({ "drop": drop, "add": more })); } else { read.insert("messages".into(), json!(found.messages)); }
        read.insert("prompts".into(), found.prompts);
        read.insert("record".into(), found.record.into());
    }
    page.say(&Value::Object(read));
    bases.insert(address.to_owned(), Base { text, meta, src: found.tag, messages: found.messages });
}

async fn screen_view(app: Rc<App>, page: Rc<Page>, address: String, m: Value, mut said: mpsc::UnboundedReceiver<Value>, over: Rc<Cell<bool>>) {
    let lines = lines_of(&m);
    let watch = async {
        // watching only: it neither types nor sizes; the bytes just say that something changed
        let (cols, rows) = app.size(&address)?;
        Some(app.core().attach(json!({ "terminal": address, "cols": cols, "rows": rows, "observe": true })).await)
    };
    let ((), watched) = tokio::join!(push_screen(&app, &page, &address, lines, &m, true), watch);
    let lost = |reason: &str| if !over.get() { page.say(&json!({ "n": m["n"], "lost": reason })) };
    let (channel, mut events) = match watched { Some(Ok((c, e))) => (Some(c), Some(e)), Some(Err(error)) => return lost(&error), None => (None, None) };
    let (mut last, mut look, mut settle, mut unsaid) = (Instant::now(), None::<Instant>, None::<Instant>, 0);
    let never = Instant::now() + Duration::from_secs(86400 * 365);
    loop {
        let printed = tokio::select! {
            m = said.recv() => if m.is_none() { break } else { true },
            event = async { events.as_mut().unwrap().recv().await }, if events.is_some() => {
                match event {
                    Some(Event::Data(data)) => { unsaid += data.len(); if unsaid >= CREDIT_LOT { if let Some(c) = &channel { c.credit(unsaid) } unsaid = 0 } }
                    _ => { events = None; lost("closed") }
                }
                true
            }
            _ = sleep_until(look.unwrap_or(never)), if look.is_some() => {
                look = None;
                push_screen(&app, &page, &address, lines, &m, false).await;
                last = Instant::now();
                false
            }
            _ = sleep_until(settle.unwrap_or(never)), if settle.is_some() => { settle = None; look.get_or_insert(Instant::now()); false }
        };
        if printed {
            let now = Instant::now();
            look.get_or_insert((last + READ_GAP).max(now + Duration::from_millis(40)));
            settle = Some(now + SETTLE);
        }
    }
    if let Some(channel) = channel { channel.close() }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn u(s: &str) -> Vec<u16> { s.encode_utf16().collect() }
    #[test]
    fn a_change_rebuilds_the_new_text() {
        for (old, new) in [("", "abc"), ("abc", "abc"), ("aaa", "aaaa"), ("aXb", "ab"), ("x😀y", "x😁y"), ("中文😀", "中文"), ("ab\nab\n", "ab\nab\nab\n")] {
            let (o, n) = (u(old), u(new));
            let (at, end) = shared(&n, &o);
            let ins = String::from_utf16(&n[at..n.len() - end]).expect("no pair is cut");
            let mut built = o[..at].to_vec(); built.extend(u(&ins)); built.extend(&o[o.len() - end..]);
            assert_eq!(String::from_utf16(&built).unwrap(), new);
        }
    }
    #[test]
    fn packed_messages_come_back_whole() {
        let mut deflate = Compress::new(Compression::new(6), false);
        let big: String = (0..60_000).map(|i| char::from(b'a' + (i * 7919 % 26) as u8)).collect();
        let mut inflate = flate2::Decompress::new(false);
        for text in ["{}", big.as_str(), "{\"a\":1}", big.as_str()] {
            let packed = pack(&mut deflate, &[Out::Json(text.into())]);
            let mut out = Vec::with_capacity(text.len() + 1024);
            inflate.decompress_vec(&packed, &mut out, flate2::FlushDecompress::Sync).unwrap();
            assert_eq!(&out[5..], text.as_bytes());
        }
    }
    #[test]
    fn a_draft_holds_no_control_characters() { assert_eq!(draft_pieces("a\r\nb\x1b[A\tc"), vec!["a\nb [A c"]); }
}
