//! What an agent wrote, as Markdown. The screen shows an answer after the agent's TUI has drawn it: bold,
//! code, headings, links and LaTeX are gone from its text. Every agent also records its session, so the
//! answers are read there (never written) and the page puts each in place of the drawn copy it matches.
//!
//! - Claude Code: ~/.claude/sessions/<pid>.json names the session, ~/.claude/projects/<folder>/<id>.jsonl holds it
//! - Codex: ~/.codex/sessions/<y>/<m>/<d>/rollout-*.jsonl, the latest ones of the terminal's folder
//! - Antigravity: the presence lock its process holds names the conversation, brain/<id>/…/transcript_full.jsonl
//! - OpenCode: ~/.local/share/opencode/opencode.db, the sessions of the terminal's folder
//!
//! The record also holds the whole conversation, which no terminal does (some keep 400 lines, a full-screen
//! TUI none): its turns, a prompt and what followed, are what the chat shows above the screen's own.
//!
//! A wrong session does no harm: its answers match nothing on the screen. All of this blocks: it runs on
//! a thread of its own (main.rs), one reading at a time.
use serde_json::{json, Value};
use std::{collections::{HashMap, HashSet}, env, fs, hash::{DefaultHasher, Hash, Hasher}, io::{BufRead, BufReader, Read, Seek, SeekFrom}, path::{Path, PathBuf}, time::{Duration, Instant, SystemTime}};

/// how much of a record's end is read; more than one is expected to have, so that its first prompt is there
const FIRST_BYTES: u64 = 1024 * 1024 * 1024;
const KEEP: usize = 120;
/// a terminal's record is looked up again after this long (a /clear or /resume moves it)
const LOOKUP: Duration = Duration::from_secs(8);

#[derive(Clone)]
pub struct Target { pub address: String, pub agent: String, pub pids: Vec<u64>, pub cwd: String, pub title: String }
#[derive(Clone, Default)]
pub struct Sources {
    pub tag: String, pub messages: Vec<String>, pub model: Option<String>,
    /// names the record the turns are of, and each turn as the list shows it: [prompt, answers, tool calls, place]
    pub record: String, pub prompts: Value,
}
/// a prompt in the list is cut to this many characters
const TITLE: usize = 160;
/// what one asking for older turns gets, about: some seconds on a slow link are too many
const OLDER_BYTES: usize = 24 * 1024;
#[derive(Clone)]
enum Item { Text(String), Tool(String) }
#[derive(Clone, Default)]
struct Turn { user: String, items: Vec<Item>, /** where in the conversation it stands: one that comes to stand there later replaces it */ place: String }
impl Turn {
    fn texts(&self) -> usize { self.items.iter().filter(|i| matches!(i, Item::Text(_))).count() }
    fn json(&self) -> Value { json!({ "user": self.user, "items": self.items.iter().map(|i| match i { Item::Text(t) => json!(["t", t]), Item::Tool(t) => json!(["k", t]) }).collect::<Vec<_>>() }) }
    fn size(&self) -> usize { self.user.len() + self.items.iter().map(|i| match i { Item::Text(t) | Item::Tool(t) => t.len() }).sum::<usize>() }
}
fn prompt(turns: &mut Vec<Turn>, text: &str, place: &str) {
    let text = text.trim();
    // a queued prompt is recorded again when it is taken up; the same words sent again after an answer are a turn of their own
    if !text.is_empty() && turns.last().is_none_or(|t| t.user != text || !t.items.is_empty()) { turns.push(Turn { user: text.to_owned(), items: vec![], place: place.to_owned() }) }
}
fn add(turns: &mut Vec<Turn>, item: Item) { if turns.is_empty() { turns.push(Turn::default()) } turns.last_mut().unwrap().items.push(item) }
/// a tool call in one line: its name, and what it was about
fn tool(name: &str, input: &Value) -> Item {
    let about = ["description", "command", "cmd", "file_path", "path", "Path", "pattern", "query", "url"].iter().find_map(|k| input[k].as_str()).or_else(|| input.as_str())
        .or_else(|| input.as_object()?.values().find_map(Value::as_str)).unwrap_or("");
    let about: String = about.trim().lines().next().unwrap_or("").chars().take(100).collect();
    Item::Tool(if about.is_empty() { name.to_owned() } else { format!("{name}({about})") })
}
#[derive(Default)]
struct Tail { size: u64, end: u64, messages: Vec<String>, model: Option<String>, turns: Vec<Turn>, /** the entries read, by their id */ seen: HashSet<String>, /** a prompt recorded as it was queued: it is recorded once more when it is taken up */ queued: Option<String> }
impl Tail {
    /// Drops the turns from `at` on: the person went back there and wrote something else.
    fn rewind(&mut self, at: usize) {
        let texts: usize = self.turns.drain(at..).map(|t| t.texts()).sum();
        self.messages.truncate(self.messages.len().saturating_sub(texts));
    }
}
struct Lookup { at: Instant, key: String, paths: Vec<PathBuf> }

pub struct Reader { claude: PathBuf, codex: PathBuf, opencode: PathBuf, files: HashMap<PathBuf, Tail>, lookups: HashMap<String, Lookup>, codex_cwd: HashMap<PathBuf, String>, dbs: HashMap<String, (String, Session)> }
/// an OpenCode session: its answers, its turns and its id (none when it is not known which one the terminal shows)
type Session = (Vec<String>, Vec<Turn>, String);

fn dirs(path: &Path) -> impl Iterator<Item = PathBuf> { fs::read_dir(path).into_iter().flatten().flatten().map(|e| e.path()) }
fn id_like(id: &str) -> bool { (8..=64).contains(&id.len()) && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-')) }
fn modified(path: &Path) -> Option<(u64, SystemTime)> { let m = fs::metadata(path).ok()?; Some((m.len(), m.modified().ok()?)) }

impl Reader {
    pub fn new() -> Self {
        let home = PathBuf::from(env::var_os("HOME").unwrap_or_default());
        let dir = |name: &str, or: &str| env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from).unwrap_or_else(|| home.join(or));
        Self { claude: dir("CLAUDE_CONFIG_DIR", ".claude"), codex: dir("CODEX_HOME", ".codex"), opencode: dir("XDG_DATA_HOME", ".local/share").join("opencode/opencode.db"),
            files: HashMap::new(), lookups: HashMap::new(), codex_cwd: HashMap::new(), dbs: HashMap::new() }
    }

    fn claude_paths(&self, t: &Target) -> Vec<PathBuf> {
        for pid in &t.pids {
            let Ok(raw) = fs::read(self.claude.join(format!("sessions/{pid}.json"))) else { continue };
            let Some(id) = serde_json::from_slice::<Value>(&raw).ok().and_then(|v| v["sessionId"].as_str().map(str::to_owned)).filter(|id| id_like(id)) else { continue };
            if let Some(path) = dirs(&self.claude.join("projects")).map(|d| d.join(format!("{id}.jsonl"))).find(|p| p.is_file()) { return vec![path]; }
        }
        vec![]
    }

    fn codex_paths(&mut self, t: &Target) -> Vec<PathBuf> {
        let mut found = Vec::new();
        for path in dirs(&self.codex.join("sessions")).flat_map(|y| dirs(&y)).flat_map(|m| dirs(&m)).flat_map(|d| dirs(&d)) {
            if !path.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl")) { continue }
            if !self.codex_cwd.contains_key(&path) {
                let mut head = Vec::new();
                if fs::File::open(&path).and_then(|f| f.take(4096).read_to_end(&mut head)).is_err() { continue }
                let head = String::from_utf8_lossy(&head);
                let Some(start) = head.find("\"cwd\":\"").map(|i| i + 6) else { continue };
                // the JSON string from its opening quote to the first quote not escaped
                let (mut end, bytes) = (start + 1, head.as_bytes());
                while end < bytes.len() && bytes[end] != b'"' { end += if bytes[end] == b'\\' { 2 } else { 1 } }
                let Some(cwd) = head.get(start..=end).and_then(|s| serde_json::from_str::<String>(s).ok()) else { continue };
                self.codex_cwd.insert(path.clone(), cwd);
            }
            if self.codex_cwd[&path] == t.cwd { if let Some((_, at)) = modified(&path) { found.push((at, path)) } }
        }
        found.sort_by(|a, b| b.0.cmp(&a.0));
        let mut paths: Vec<PathBuf> = found.into_iter().take(3).map(|f| f.1).collect();
        // the one its process holds open comes first
        let open = t.pids.iter().flat_map(|pid| dirs(Path::new(&format!("/proc/{pid}/fd")))).filter_map(|fd| fs::read_link(fd).ok()).find(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(|n| n.starts_with("rollout-") && n.ends_with(".jsonl")));
        if let Some(open) = open { paths.retain(|p| *p != open); paths.insert(0, open) }
        paths
    }

    fn agy_paths(&self, t: &Target) -> Vec<PathBuf> {
        for pid in &t.pids {
            for fd in dirs(Path::new(&format!("/proc/{pid}/fd"))) {
                let Some(lock) = fs::read_link(fd).ok().and_then(|p| p.to_str().map(str::to_owned)) else { continue };
                let Some((root, id)) = lock.strip_suffix(".lock").and_then(|l| l.rsplit_once("/presence/")).filter(|(_, id)| id.len() == 36 && id_like(id)) else { continue };
                let path = PathBuf::from(format!("{root}/brain/{id}/.system_generated/logs/transcript_full.jsonl"));
                return if path.is_file() { vec![path] } else { vec![] };
            }
        }
        vec![]
    }

    fn paths(&mut self, t: &Target) -> Vec<PathBuf> {
        let key = format!("{}|{}|{:?}", t.agent, t.cwd, t.pids);
        if let Some(hit) = self.lookups.get(&t.address) { if hit.key == key && hit.at.elapsed() < LOOKUP { return hit.paths.clone(); } }
        let paths = match t.agent.as_str() { "claude" => self.claude_paths(t), "codex" => self.codex_paths(t), _ => self.agy_paths(t) };
        self.lookups.insert(t.address.clone(), Lookup { at: Instant::now(), key, paths: paths.clone() });
        paths
    }

    /// A record only grows, so it is read whole once (its last part, when huge) and then only what was added.
    fn read_file(&mut self, agent: &str, path: &Path) -> std::io::Result<&Tail> {
        let size = fs::metadata(path)?.len();
        if self.files.len() > 60 && !self.files.contains_key(path) { self.files.clear() }
        let tail = self.files.entry(path.to_owned()).or_default();
        if size < tail.size { *tail = Tail::default() }
        if tail.size == 0 { tail.end = size.saturating_sub(FIRST_BYTES) }
        if size != tail.size {
            let mut file = fs::File::open(path)?;
            file.seek(SeekFrom::Start(tail.end))?;
            // line by line: a record full of pictures is tens of megabytes, and none of it needs to be held
            let (mut rest, mut line) = (BufReader::with_capacity(256 * 1024, file.take(size - tail.end)), Vec::new());
            loop {
                line.clear();
                let n = rest.read_until(b'\n', &mut line)?;
                // a last line still being written is read when it is whole; a first line cut in two is no JSON and drops out
                if line.last() != Some(&b'\n') { break }
                tail.end += n as u64;
                from_line(agent, &line[..n - 1], tail);
            }
            tail.size = size;
            let over = tail.messages.len().saturating_sub(KEEP);
            tail.messages.drain(..over);
        }
        Ok(tail)
    }

    fn read_opencode(&mut self, t: &Target) -> Option<&Session> {
        let stamp = |p: &Path| modified(p).map(|(size, at)| format!("{size}:{at:?}")).unwrap_or_default();
        // asked again only when the database (its log, while OpenCode runs) was written
        let key = format!("{},{},{}", stamp(&self.opencode), stamp(Path::new(&format!("{}-wal", self.opencode.display()))), t.title);
        if self.dbs.get(&t.address).is_none_or(|(had, _)| *had != key) {
            let session = self.query_opencode(t).ok()?;
            self.dbs.insert(t.address.clone(), (key, session));
        }
        self.dbs.get(&t.address).map(|(_, session)| session)
    }
    fn query_opencode(&self, t: &Target) -> rusqlite::Result<Session> {
        let db = rusqlite::Connection::open_with_flags(&self.opencode, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        db.busy_timeout(Duration::from_millis(250))?;
        // the terminal's title names the session on show ("OC | …", cut when long)
        let shown = t.title.trim_start_matches("OC | ").trim_end_matches(['…', '.']).to_owned();
        let id: Option<String> = db.prepare("SELECT id, title FROM session_v2 WHERE directory = ? AND parent_id IS NULL ORDER BY time_updated DESC")?
            .query_map([&t.cwd], |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?.unwrap_or_default())))?.flatten().find(|(_, title)| !shown.is_empty() && title.starts_with(&shown)).map(|(id, _)| id);
        let text = |data: String| serde_json::from_str::<Value>(&data).ok().and_then(|d| d["text"].as_str().map(str::to_owned)).filter(|text| !text.trim().is_empty());
        let Some(id) = id else {
            let mut query = db.prepare(&format!("SELECT p.data FROM session_part p JOIN session_message m ON m.id = p.message_id JOIN session_v2 s ON s.id = p.session_id \
                WHERE s.directory = ? AND p.type = 'text' AND m.type = 'assistant' ORDER BY p.time_created DESC LIMIT {KEEP}"))?;
            let mut messages: Vec<String> = query.query_map([&t.cwd], |row| row.get::<_, String>(0))?.flatten().filter_map(text).collect();
            messages.reverse();
            return Ok((messages, vec![], String::new()));
        };
        let (mut messages, mut turns) = (vec![], vec![]);
        // a tool's output can be long: only its name and input are fetched
        let mut query = db.prepare("SELECT m.type, CASE m.type WHEN 'user' THEN m.data END, p.type, CASE p.type WHEN 'text' THEN p.data END, json_extract(p.data, '$.name'), CASE p.type WHEN 'tool' THEN json_extract(p.data, '$.state.input') END \
            FROM session_message m LEFT JOIN session_part p ON p.message_id = m.id AND m.type = 'assistant' AND p.type IN ('text', 'tool') WHERE m.session_id = ? AND m.type IN ('user', 'assistant') ORDER BY m.seq, p.ordinal")?;
        let mut rows = query.query([&id])?;
        while let Some(row) = rows.next()? {
            if row.get::<_, String>(0)? == "user" { if let Some(user) = row.get::<_, Option<String>>(1)?.and_then(text) { prompt(&mut turns, &user, "") } continue }
            match row.get::<_, Option<String>>(2)?.as_deref() {
                Some("text") => if let Some(said) = row.get::<_, Option<String>>(3)?.and_then(text) { messages.push(said.clone()); add(&mut turns, Item::Text(said)) },
                Some("tool") => { let input = row.get::<_, Option<String>>(5).ok().flatten().and_then(|i| serde_json::from_str(&i).ok()).unwrap_or_default(); add(&mut turns, tool(row.get::<_, Option<String>>(4)?.as_deref().unwrap_or("tool"), &input)) }
                _ => {}
            }
        }
        let over = messages.len().saturating_sub(KEEP);
        messages.drain(..over);
        Ok((messages, turns, id))
    }

    /// The answers a terminal's agent has recorded, oldest first. A record that cannot be read is none: the screen still shows.
    pub fn read(&mut self, t: &Target) -> Sources {
        let mut out = Sources::default();
        let list = |turns: &[Turn]| turns.iter().map(|t| { let n = t.texts(); json!([t.user.chars().take(TITLE).collect::<String>(), n, t.items.len() - n, t.place.get(..8).unwrap_or(&t.place)]) }).collect::<Value>();
        let mut hash = DefaultHasher::new();
        let titles = |turns: &[Turn], hash: &mut DefaultHasher| for t in turns { (&t.user, &t.place).hash(hash) };
        match t.agent.as_str() {
            "opencode" => if let Some((messages, turns, id)) = self.read_opencode(t) { out.messages = messages.clone(); out.record = id.clone(); out.prompts = list(turns); titles(turns, &mut hash) },
            "claude" | "codex" | "agy" => for path in self.paths(t).iter().rev() {
                if let Ok(tail) = self.read_file(&t.agent, path) {
                    out.messages.extend_from_slice(&tail.messages);
                    if tail.model.is_some() { out.model = tail.model.clone() }
                    // the last one read is the terminal's own
                    out.record = path.file_stem().and_then(|n| n.to_str()).filter(|n| *n != "transcript_full").map_or_else(|| path.display().to_string(), str::to_owned);
                    out.prompts = list(&tail.turns);
                    titles(&tail.turns, &mut hash);
                }
            },
            _ => return out,
        }
        // a tool call alone is no news: it would send everything again
        (&out.messages, &out.model, &out.record).hash(&mut hash);
        out.tag = format!("{:x}", hash.finish());
        out
    }

    /// The turns before `to`, whole, from `from` on or as many as one answer should hold; with the number of the first.
    pub fn older(&mut self, t: &Target, to: usize, from: Option<usize>) -> (usize, Vec<Value>) {
        let turns = match t.agent.as_str() {
            "opencode" => self.read_opencode(t).map(|s| &s.1),
            "claude" | "codex" | "agy" => { let path = self.paths(t).into_iter().next(); path.and_then(|p| self.read_file(&t.agent, &p).ok()).map(|f| &f.turns) }
            _ => None,
        };
        let Some(turns) = turns else { return (0, vec![]) };
        let to = to.min(turns.len());
        let (mut first, mut size) = (to, 0);
        while first > 0 && (from.is_some_and(|f| first > f) || size == 0 || size + turns[first - 1].size() < OLDER_BYTES) { first -= 1; size += turns[first].size().max(1) }
        (first, turns[first..to].iter().map(Turn::json).collect())
    }
}

/// What a person typed, out of what Claude Code records as the user's: None for what it or a command put there.
fn typed(text: &str) -> Option<String> {
    let mut text = text.to_owned();
    while let (Some(a), Some(b)) = (text.find("<system-reminder>"), text.find("</system-reminder>")) { if b < a { break } text.replace_range(a..b + "</system-reminder>".len(), "") }
    unwrap_pasted(&mut text);
    let tag = |name: &str| text.split_once(&format!("<{name}>")).and_then(|(_, rest)| rest.split_once(&format!("</{name}>"))).map(|(inside, _)| inside.trim().to_owned());
    let text = text.trim();
    if text.starts_with("<command-") { return tag("command-name").map(|name| format!("{name} {}", tag("command-args").unwrap_or_default()).trim().to_owned()) }
    if text.starts_with("<bash-input>") { return tag("bash-input").map(|run| format!("! {run}")) }
    if ["<local-command-", "<bash-std", "<task-notification>", "[Request interrupted", "Tool loaded."].iter().any(|p| text.starts_with(p)) { return None }
    (!text.is_empty()).then(|| text.to_owned())
}

/// Claude Code records text that was pasted (every message of several lines hc sends) between two lines of its own:
/// `<pasted_content id="e2cb">`, `</pasted_content id="e2cb">`. The screen shows the message without them.
fn unwrap_pasted(text: &mut String) {
    let mut from = 0;
    while let Some(a) = text[from..].find("<pasted_content id=\"").map(|i| i + from) {
        let own_line = |a: usize, b: usize| (a == 0 || text.as_bytes()[a - 1] == b'\n') && (b == text.len() || text.as_bytes()[b] == b'\n');
        let Some(open) = text[a..].find('>').map(|i| a + i + 1) else { return };
        let close = format!("</{}", &text[a + 1..open]);
        let end = text[open..].find(&close).map(|i| i + open).filter(|&z| own_line(a, open) && own_line(z, z + close.len()));
        let Some(z) = end else { from = open; continue };
        let inside = text[open..z].trim_matches('\n').to_owned();
        text.replace_range(a..z + close.len(), &inside); from = a + inside.len();
    }
}

/// Antigravity's number of a step
fn place_of(d: &Value) -> String { d["step_index"].as_str().map_or_else(|| d["step_index"].to_string(), str::to_owned) }

fn from_line(agent: &str, line: &[u8], out: &mut Tail) {
    // most lines are tool output: only those that can hold a prompt, an answer or a call are parsed
    let has = |mark: &str| memchr::memmem::find(line, mark.as_bytes()).is_some();
    let wanted = match agent {
        "claude" => has("\"type\":\"assistant\"") || has("\"queued_command\"") || (has("\"type\":\"user\"") && !has("\"tool_use_id\"")),
        "codex" => has("\"output_text\"") || has("\"input_text\"") || has("tool_call\"") || has("\"function_call\""),
        _ => has("\"PLANNER_RESPONSE\"") || has("\"USER_INPUT\""),
    };
    if !wanted { return }
    let Ok(d) = serde_json::from_slice::<Value>(line) else { return };
    match agent {
        "claude" => {
            // a compaction writes the last entries once more, under the ids they had
            if d["uuid"].as_str().is_some_and(|id| !out.seen.insert(id.to_owned())) { return }
            // gone back to and written anew: both prompts follow the same entry
            if let Some(after) = d["parentUuid"].as_str().filter(|_| d["type"] == "user" && d["isMeta"] != true) { if let Some(at) = out.turns.iter().position(|t| t.place == after) { out.rewind(at) } }
        }
        "agy" if d["type"] == "USER_INPUT" => {
            // going back makes the step numbers start again from there
            let step = |v: &str| v.parse::<i64>().ok();
            if let Some(now) = step(&place_of(&d)) { if let Some(at) = out.turns.iter().position(|t| step(&t.place).is_some_and(|had| had >= now)) { out.rewind(at) } }
        }
        _ => {}
    }
    let Tail { messages, model, turns, queued, .. } = out;
    let mut keep = |turns: &mut Vec<Turn>, text: &str| if !text.trim().is_empty() { messages.push(text.to_owned()); add(turns, Item::Text(text.to_owned())) };
    let parts = |v: &Value, kind: &str| v.as_array().into_iter().flatten().filter(|c| c["type"] == kind).filter_map(|c| c["text"].as_str().map(str::to_owned)).collect::<Vec<_>>();
    match agent {
        "claude" => {
            if d["isSidechain"] == true || d["isMeta"] == true || d["isCompactSummary"] == true { return }
            let content = &d["message"]["content"];
            if d["type"] == "user" {
                let text = content.as_str().map_or_else(|| parts(content, "text").join("\n"), str::to_owned);
                if let Some(text) = typed(&text) { if d["promptSource"] == "queued" { *queued = Some(text.clone()) } prompt(turns, &text, d["parentUuid"].as_str().unwrap_or("")) }
            } else if d["attachment"]["type"] == "queued_command" && d["attachment"]["commandMode"] == "prompt" {
                if let Some(text) = d["attachment"]["prompt"].as_str().and_then(typed) { if queued.take().as_ref() != Some(&text) { prompt(turns, &text, "") } }
            } else if d["type"] == "assistant" {
                for part in content.as_array().into_iter().flatten() {
                    if part["type"] == "text" { keep(turns, part["text"].as_str().unwrap_or("")) } else if part["type"] == "tool_use" { add(turns, tool(part["name"].as_str().unwrap_or("tool"), &part["input"])) }
                }
                if let Some(name) = d["message"]["model"].as_str().filter(|m| m.starts_with("claude-")) { *model = Some(name.to_owned()) }
            }
        }
        "codex" => {
            let p = &d["payload"];
            if d["type"] != "response_item" { return }
            match (p["type"].as_str().unwrap_or(""), p["role"].as_str().unwrap_or("")) {
                ("message", "assistant") => keep(turns, &parts(&p["content"], "output_text").concat()),
                // its own preamble comes as the user's too
                ("message", "user") => prompt(turns, &parts(&p["content"], "input_text").into_iter().filter(|t| !t.starts_with('<') && !t.starts_with("# AGENTS.md")).collect::<Vec<_>>().join("\n"), ""),
                ("function_call" | "custom_tool_call", _) => {
                    let input = p["arguments"].as_str().and_then(|a| serde_json::from_str(a).ok()).unwrap_or_else(|| p["input"].clone());
                    add(turns, tool(p["name"].as_str().unwrap_or("tool"), &input))
                }
                _ => {}
            }
        }
        _ => {
            let said = d["content"].as_str().unwrap_or("");
            if d["type"] == "USER_INPUT" { prompt(turns, said.split_once("<USER_REQUEST>").and_then(|(_, r)| r.split_once("</USER_REQUEST>")).map_or(said, |(r, _)| r), &place_of(&d)) }
            else if d["type"] == "PLANNER_RESPONSE" { keep(turns, said); for call in d["tool_calls"].as_array().into_iter().flatten() { add(turns, tool(call["name"].as_str().unwrap_or("tool"), &call["args"])) } }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn read(agent: &str, lines: &[Value]) -> Tail { let mut t = Tail::default(); for l in lines { from_line(agent, l.to_string().as_bytes(), &mut t) } t }
    #[test]
    fn pasted_text_is_the_message() {
        assert_eq!(typed("\n\n<pasted_content id=\"e2cb\">\none\n2. two\n</pasted_content id=\"e2cb\">\n").unwrap(), "one\n2. two");
        assert_eq!(typed("look:\n<pasted_content id=\"a\">\nx\n</pasted_content id=\"a\">\nand\n<pasted_content id=\"b\">\ny\n</pasted_content id=\"b\">").unwrap(), "look:\nx\nand\ny");
        // one that is talked about stays
        for said in ["why <pasted_content id=\"a\">x</pasted_content id=\"a\"> twice", "<pasted_content id=\"a\">\nx"] { assert_eq!(typed(said).unwrap(), said) }
    }
    #[test]
    fn claude_turns_are_what_a_person_typed() {
        let user = |text: &str| json!({ "type": "user", "message": { "content": text } });
        let t = read("claude", &[
            json!({ "type": "user", "isMeta": true, "message": { "content": "caveat" } }), user("<command-name>/model</command-name><command-args>opus</command-args>"), user("<local-command-stdout>ok</local-command-stdout>"),
            user("first<system-reminder>x</system-reminder>"), json!({ "type": "assistant", "message": { "model": "claude-opus-5-6", "content": [{ "type": "text", "text": "hi" }, { "type": "tool_use", "name": "Bash", "input": { "command": "ls", "description": "List" } }] } }),
            json!({ "type": "user", "message": { "content": [{ "type": "tool_result", "tool_use_id": "1", "content": "out" }] } }), json!({ "type": "user", "isCompactSummary": true, "message": { "content": "This session" } }),
            json!({ "type": "attachment", "attachment": { "type": "queued_command", "commandMode": "prompt", "prompt": "second" } }), user("second")]);
        assert_eq!(t.turns.iter().map(|t| t.user.as_str()).collect::<Vec<_>>(), ["/model opus", "first", "second"]);
        assert_eq!(t.turns[1].json(), json!({ "user": "first", "items": [["t", "hi"], ["k", "Bash(List)"]] }));
        assert_eq!(t.messages, ["hi"]);
    }
    #[test]
    fn nothing_is_told_twice() {
        let say = |id: &str, text: &str| json!({ "type": "assistant", "uuid": id, "message": { "content": [{ "type": "text", "text": text }] } });
        let ask = |id: &str, after: &str, text: &str| json!({ "type": "user", "uuid": id, "parentUuid": after, "message": { "content": text } });
        let list = |t: &Tail| t.turns.iter().map(|t| (t.user.clone(), t.texts())).collect::<Vec<_>>();
        // written again by a compaction
        let t = read("claude", &[ask("1", "0", "go"), say("2", "one"), say("2", "one"), say("3", "two")]);
        assert_eq!((list(&t), t.messages.len()), (vec![("go".into(), 2)], 2));
        // the same words sent twice are two turns; queued ones, recorded twice, are one
        let t = read("claude", &[ask("1", "0", "go on"), say("2", "one"), ask("3", "2", "go on"), ask("4", "3", "go on"), say("5", "two")]);
        assert_eq!(list(&t), [("go on".into(), 1), ("go on".into(), 1)]);
        let mut queued = ask("3", "2", "more"); queued["promptSource"] = "queued".into();
        let taken = json!({ "type": "attachment", "uuid": "9", "attachment": { "type": "queued_command", "commandMode": "prompt", "prompt": "more" } });
        assert_eq!(list(&read("claude", &[ask("1", "0", "go"), say("2", "one"), queued, say("4", "two"), taken.clone(), say("5", "three")])), [("go".into(), 1), ("more".into(), 2)]);
        assert_eq!(list(&read("claude", &[ask("1", "0", "more"), say("2", "one"), taken, say("5", "two")])), [("more".into(), 1), ("more".into(), 1)]);
        // gone back and written anew
        let t = read("claude", &[ask("1", "0", "a"), say("2", "one"), ask("3", "2", "b"), say("4", "two"), ask("5", "2", "c"), say("6", "three")]);
        assert_eq!((list(&t), t.messages), (vec![("a".into(), 1), ("c".into(), 1)], vec!["one".to_owned(), "three".into()]));
        let step = |n: &str, kind: &str, text: &str| json!({ "type": kind, "step_index": n, "content": text });
        let t = read("agy", &[step("0", "USER_INPUT", "a"), step("1", "PLANNER_RESPONSE", "one"), step("2", "USER_INPUT", "b"), step("3", "PLANNER_RESPONSE", "two"), step("2", "USER_INPUT", "b2"), step("3", "PLANNER_RESPONSE", "three")]);
        assert_eq!((list(&t), t.messages), (vec![("a".into(), 1), ("b2".into(), 1)], vec!["one".to_owned(), "three".into()]));
    }
    #[test]
    fn antigravity_and_codex_turns() {
        let t = read("agy", &[json!({ "type": "USER_INPUT", "content": "<USER_REQUEST>\nask\n</USER_REQUEST>\n<X>" }), json!({ "type": "PLANNER_RESPONSE", "content": "said", "tool_calls": [{ "name": "read_file", "args": { "Path": "/a" } }] })]);
        assert_eq!((t.turns[0].user.as_str(), t.turns[0].items.len()), ("ask", 2));
        let m = |role: &str, kind: &str, text: &str| json!({ "type": "response_item", "payload": { "type": "message", "role": role, "content": [{ "type": kind, "text": text }] } });
        let t = read("codex", &[m("user", "input_text", "<environment_context>"), m("user", "input_text", "go"), m("assistant", "output_text", "done")]);
        assert_eq!(t.turns.len(), 1); assert_eq!(t.turns[0].user, "go");
    }

    #[test]
    fn a_record_is_read_as_it_grows() {
        let path = env::temp_dir().join(format!("samaritan-test-{}.jsonl", std::process::id()));
        let line = |v: Value| format!("{v}\n");
        let (ask, said) = (line(json!({ "type": "user", "uuid": "1", "message": { "content": "ask" } })), line(json!({ "type": "assistant", "uuid": "2", "message": { "content": [{ "type": "text", "text": "said" }] } })));
        let mut reader = Reader::new();
        // the second line is only half written at first
        fs::write(&path, format!("{ask}{}", &said[..20])).unwrap();
        assert_eq!(reader.read_file("claude", &path).unwrap().messages.len(), 0);
        fs::write(&path, format!("{ask}{said}")).unwrap();
        let tail = reader.read_file("claude", &path).unwrap();
        assert_eq!((tail.turns.len(), tail.turns[0].user.as_str(), tail.messages.as_slice()), (1, "ask", &["said".to_owned()][..]));
        fs::remove_file(&path).unwrap();
    }
}
