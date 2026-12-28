//! The coding agents this app knows by name: how a terminal that runs one is recognised, and how it is started.
use serde_json::{json, Value};

/// `apps`: the words the agent reports in its OSC 7501 status (`status.app`); `bins`: the programs that are the agent.
pub struct Kind { pub id: &'static str, name: &'static str, color: &'static str, apps: &'static [&'static str], bins: &'static [&'static str] }
const AGENTS: &[Kind] = &[
    Kind { id: "claude", name: "Claude Code", color: "#d97757", apps: &["claude-code", "claude"], bins: &["claude"] },
    Kind { id: "codex", name: "Codex", color: "#6b9bd1", apps: &["codex", "codex-cli"], bins: &["codex"] },
    Kind { id: "opencode", name: "OpenCode", color: "#5eead4", apps: &["opencode"], bins: &["opencode"] },
    Kind { id: "agy", name: "Antigravity", color: "#8ab4f8", apps: &["antigravity", "agy"], bins: &["agy"] },
    Kind { id: "gemini", name: "Gemini CLI", color: "#7c9cff", apps: &["gemini", "gemini-cli"], bins: &["gemini"] },
    Kind { id: "copilot", name: "GitHub Copilot", color: "#b3b9c4", apps: &["copilot", "copilot-cli"], bins: &["copilot"] },
    Kind { id: "kimi", name: "Kimi Code", color: "#c9a0ff", apps: &["kimi-code", "kimi"], bins: &["kimi"] },
    Kind { id: "grok", name: "Grok Build", color: "#e8e8e8", apps: &["grok-build", "grok"], bins: &["grok"] },
    Kind { id: "cursor", name: "Cursor Agent", color: "#c8c8c8", apps: &["cursor-agent", "cursor"], bins: &["cursor-agent"] },
    Kind { id: "aider", name: "Aider", color: "#ff8a65", apps: &["aider"], bins: &["aider"] },
    Kind { id: "amp", name: "Amp", color: "#ffb454", apps: &["amp"], bins: &["amp"] },
    Kind { id: "qwen", name: "Qwen Code", color: "#8fd3ff", apps: &["qwen-code", "qwen"], bins: &["qwen"] },
    Kind { id: "iflow", name: "iFlow CLI", color: "#5ee0a0", apps: &["iflow"], bins: &["iflow"] },
    Kind { id: "omp", name: "Oh My Pi", color: "#f0a8d0", apps: &["omp"], bins: &["omp"] },
];

impl Kind { pub fn json(&self) -> Value { json!({ "id": self.id, "name": self.name, "color": self.color, "apps": self.apps, "bins": self.bins }) } }

/// The agent a terminal runs, from what it reports, else from the program in front, else from how it was started; None for a shell.
pub fn of(t: &Value) -> Option<&'static Kind> {
    let argv0 = t["argv"][0].as_str().map(|a| a.rsplit('/').next().unwrap_or(a));
    for word in [t["status"]["app"].as_str(), t["foreground"]["name"].as_str(), argv0].into_iter().flatten().filter(|w| !w.is_empty()) {
        let key = word.to_lowercase();
        let bare: String = key.chars().filter(|c| !"-_ ".contains(*c)).collect();
        for word in [&key, &bare] { if let Some(kind) = AGENTS.iter().find(|k| k.apps.iter().chain(k.bins).any(|w| w == word)) { return Some(kind) } }
    }
    // an app may name itself with a suffix ("claude-code-v2"): the longest listed name it contains wins, from the
    // agent's own report only (a program's name is matched exactly above: "amp" sits inside "example")
    let app = t["status"]["app"].as_str().unwrap_or("").to_lowercase();
    AGENTS.iter().rev().filter(|k| std::iter::once(&k.id).chain(k.apps).any(|w| w.len() >= 4 && app.contains(w))).max_by_key(|k| k.id.len())
}

/// The agents the New dialog offers, with where each is installed.
pub fn catalog() -> Value { AGENTS.iter().map(|k| json!({ "id": k.id, "name": k.name, "color": k.color, "bin": k.bins[0], "path": crate::which(k.bins[0]) })).collect() }

#[cfg(test)]
mod tests {
    use super::*;
    fn id(t: Value) -> &'static str { of(&t).map_or("", |k| k.id) }
    #[test]
    fn agents_are_recognised() {
        assert_eq!(id(json!({ "status": { "app": "claude-code" } })), "claude");
        assert_eq!(id(json!({ "status": { "app": "claude-code-v2" } })), "claude");
        assert_eq!(id(json!({ "foreground": { "name": "agy" }, "argv": ["/bin/bash"] })), "agy");
        assert_eq!(id(json!({ "status": null, "argv": ["/usr/bin/codex"] })), "codex");
        assert_eq!(id(json!({ "foreground": { "name": "example" }, "argv": ["/bin/bash"] })), "");
    }
}
