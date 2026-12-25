//! Standalone fixture daemon used by the integrated browser E2E suite.
//!
//! Starts a `pt-sim` daemon, writes Polytoken-compatible session files under
//! `<data-dir>/sessions-v1/<session-id>`, seeds a realistic scripted turn and
//! plugin surface, and accepts JSON-line admin commands on stdin.

use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};

use clap::Parser;
use pt_sim::{
    ScriptedDiffPreview, ScriptedDiffPreviewLine, ScriptedInterrogative, ScriptedToolCall,
    ScriptedTurn, SimConfig, SimController, SimDaemon,
};
use pt_wire::{AskUserQuestion, AskUserQuestionMode, AskUserQuestionOption, PluginStatusEntry};
use serde_json::{json, Value};

#[derive(Parser)]
struct Args {
    #[arg(long)]
    data_dir: PathBuf,
    #[arg(long)]
    project_dir: PathBuf,
    #[arg(long)]
    session_id: Option<String>,
    #[arg(long)]
    title: Option<String>,
    #[arg(long, default_value = MODEL)]
    model: String,
    #[arg(long, default_value = "default")]
    scenario: String,
}

const MODEL: &str = "anthropic/claude-sonnet-4.5";

const ARCHITECTURE_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Latency Architecture</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 24px; color: #222; background: #faf9f5; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  h2 { font-size: 15px; margin: 22px 0 8px; }
  .cards { display: flex; gap: 12px; flex-wrap: wrap; }
  .metric { border: 1px solid #d9d3c6; border-radius: 8px; padding: 12px 14px; min-width: 140px; background: #fff; }
  .metric strong { display: block; font-size: 22px; }
  .bar { height: 10px; border-radius: 5px; background: linear-gradient(90deg, #e5c486, #ca5038); margin-top: 8px; }
  button { padding: 7px 12px; border-radius: 6px; border: 1px solid #b7ae9c; background: #fff; cursor: pointer; }
  #breakdown { margin-top: 10px; font-size: 13px; color: #555; }
</style>
</head>
<body>
<main>
  <h1>Latency Architecture</h1>
  <p>Median request latency across the desktop bridge and local daemon.</p>
  <section class="cards">
    <div class="metric" id="latency-p50"><span>p50 latency</span><strong>240 ms</strong><div class="bar" style="width: 40%"></div></div>
    <div class="metric" id="latency-p95"><span>p95 latency</span><strong>410 ms</strong><div class="bar" style="width: 65%"></div></div>
    <div class="metric" id="latency-p99"><span>p99 latency</span><strong>780 ms</strong><div class="bar" style="width: 95%"></div></div>
  </section>
  <h2>Request pipeline</h2>
  <ol>
    <li>Renderer RPC frame</li>
    <li>pt-core bridge dispatch</li>
    <li>Local daemon HTTP + SSE</li>
  </ol>
  <button id="toggle-breakdown" onclick="document.getElementById('breakdown').style.display = document.getElementById('breakdown').style.display === 'none' ? 'block' : 'none'">Toggle breakdown</button>
  <div id="breakdown">Bridge dispatch: 38 ms · daemon round-trip: 196 ms · render: 6 ms</div>
</main>
</body>
</html>
"#;

const METRICS_PLUGIN_HTML: &str = r#"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Metrics overview</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 22px; color: #222; background: #fbfaf6; }
  h1 { font-size: 20px; margin: 0 0 10px; }
  table { border-collapse: collapse; width: 100%; font-size: 13px; }
  th, td { text-align: left; padding: 7px 9px; border-bottom: 1px solid #e0dbcf; }
  .ok { color: #2f7d5a; font-weight: 600; }
</style>
</head>
<body>
<main>
  <h1>Metrics overview</h1>
  <table>
    <thead><tr><th>Signal</th><th>Value</th><th>State</th></tr></thead>
    <tbody>
      <tr><td>Turn completion rate</td><td>99.4%</td><td class="ok">healthy</td></tr>
      <tr><td>Cache warm hit rate</td><td>87%</td><td class="ok">healthy</td></tr>
      <tr><td>Bridge latency p95</td><td>410 ms</td><td class="ok">within budget</td></tr>
    </tbody>
  </table>
</main>
</body>
</html>
"#;

fn facets() -> Vec<Value> {
    vec![
        json!({
            "name": "plan",
            "description": "Research, design and hand off an implementation plan",
            "tools": ["file_read", "grep", "glob", "write_plan"],
            "tools_deny": ["file_write", "shell_exec"]
        }),
        json!({
            "name": "execute",
            "description": "Implement changes and run verification commands",
            "tools": ["file_read", "file_edit_search_replace", "shell_exec"],
            "tools_deny": []
        }),
        json!({
            "name": "orchestrate",
            "description": "Coordinate subagents and long-running implementation jobs",
            "tools": ["subagent", "list_jobs", "job_result"],
            "tools_deny": []
        }),
    ]
}

fn models() -> Vec<Value> {
    vec![
        json!({
            "name": MODEL,
            "label": "Claude Sonnet 4.5",
            "provider": "anthropic",
            "api_type": "chat",
            "reasoning_capability": {
                "type": "effort", "effort_set": "sim", "levels": ["low", "medium", "high"],
                "default_level": "medium", "can_disable": true
            }
        }),
        json!({
            "name": "openai/gpt-5.1",
            "label": "GPT-5.1",
            "provider": "openai",
            "api_type": "chat",
            "reasoning_capability": {
                "type": "effort", "effort_set": "sim", "levels": ["minimal", "medium", "high"],
                "default_level": "medium", "can_disable": true
            }
        }),
        json!({
            "name": "deepseek/deepseek-v4-flash",
            "label": "DeepSeek V4 Flash",
            "provider": "deepseek",
            "api_type": "chat",
            "reasoning_capability": {
                "type": "effort", "effort_set": "sim", "levels": ["low", "high"],
                "default_level": "low", "can_disable": true
            }
        }),
    ]
}

fn mcp_servers() -> Vec<Value> {
    vec![
        json!({
            "name": "filesystem",
            "transport": "stdio",
            "state": "ready",
            "enabled": true,
            "tool_count": 4
        }),
        json!({
            "name": "github",
            "transport": "http",
            "state": "disconnected",
            "enabled": false,
            "tool_count": 0,
            "oauth_required": true
        }),
    ]
}

fn metrics_plugin() -> PluginStatusEntry {
    PluginStatusEntry {
        name: "metrics-plugin".to_string(),
        version: "1.0.0".to_string(),
        package_digest: "fixture-digest".to_string(),
        state: json!({"type": "running"}),
        capabilities: vec!["http_surface".to_string()],
        provenance: json!({"kind": "local"}),
        tool_names: vec!["metrics_snapshot".to_string()],
        skill_count: 0,
        facet_count: 0,
        subagent_count: 0,
        health: None,
    }
}

fn scripted_turn() -> ScriptedTurn {
    ScriptedTurn::new()
        .with_prose_chunks(vec![
            "Let me read the dashboard layout and the latency helpers first.\n\n".to_string(),
            "I'll group the latency bars so they stack in one column.\n\n".to_string(),
        ])
        .with_tool_calls(vec![
            ScriptedToolCall::new(
                "file_read",
                json!({"path": "src/Dashboard.tsx"}),
                "export function Dashboard() {\n  return <LatencyPanel />;\n}\n",
            )
            .with_id("call-read-dashboard"),
            ScriptedToolCall::new(
                "file_read",
                json!({"path": "src/latency.ts"}),
                "export const latencySeries = ['p50', 'p95', 'p99'];\n",
            )
            .with_id("call-read-latency"),
            ScriptedToolCall::new(
                "file_edit_search_replace",
                json!({
                    "path": "src/Dashboard.tsx",
                    "old_string": "<LatencyBar />",
                    "new_string": "<LatencyBar stacked />"
                }),
                "Applied edit to src/Dashboard.tsx (+1 -1)\n",
            )
            .with_id("call-edit-dashboard"),
        ])
        .with_final_prose(
            "## Summary\n\n\
             - Grouped the latency bars in `src/Dashboard.tsx` so p50, p95 and p99 stack cleanly.\n\
             - Reused the existing latency helpers and left the metric copy unchanged.\n\n\
             The change is in the working copy. Review it through the compiled [`[jj:@]`](https://docs.polytoken.dev/jj) diff.\n",
        )
        .with_outcome("completed")
        .with_cache_warm_result(MODEL, "warm")
}

fn file_tools_turn(project_dir: &Path) -> ScriptedTurn {
    let ws_a = project_dir.join(".workspaces").join("a");
    let write_preview = ScriptedDiffPreview::new("Created generated.md (+2 -0)", "generated.md")
        .with_lines(vec![
            ScriptedDiffPreviewLine::Hunk { old_start: 0, old_len: 0, new_start: 1, new_len: 2 },
            ScriptedDiffPreviewLine::Added("# Generated in Workspace A".to_string()),
            ScriptedDiffPreviewLine::Added("Scripted file_write output.".to_string()),
        ]);
    let edit_preview = ScriptedDiffPreview::new("Edited notes.md (+1 -1)", "notes.md")
        .with_old_path("notes.md")
        .with_lines(vec![
            ScriptedDiffPreviewLine::Context("# Notes (workspace a)".to_string()),
            ScriptedDiffPreviewLine::Removed("Status: draft".to_string()),
            ScriptedDiffPreviewLine::Added("Status: updated via scripted edit".to_string()),
        ]);
    let delete_preview =
        ScriptedDiffPreview::new("Deleted src/obsolete.ts (+0 -1)", "src/obsolete.ts")
            .with_old_path("src/obsolete.ts")
            .with_lines(vec![ScriptedDiffPreviewLine::Removed("export const obsolete = true;".to_string())]);

    ScriptedTurn::new()
        .with_prose_chunks(vec!["Switching into `.workspaces/a` and applying scripted file changes.\n\n".to_string()])
        .with_tool_calls(vec![
            ScriptedToolCall::pushd(ws_a.to_string_lossy(), format!("Changed directory to {}", ws_a.display())).with_id("call-pushd-a"),
            ScriptedToolCall::file_write("generated.md", "# Generated in Workspace A\n", ws_a.join("generated.md").to_string_lossy(), write_preview).with_id("call-write-generated"),
            ScriptedToolCall::file_edit("notes.md", "Status: draft", "Status: updated via scripted edit", ws_a.join("notes.md").to_string_lossy(), edit_preview).with_id("call-edit-notes"),
            ScriptedToolCall::file_delete("src/obsolete.ts", project_dir.join("src").join("obsolete.ts").to_string_lossy(), delete_preview).with_id("call-delete-obsolete"),
        ])
        .with_final_prose("## File tool summary\n\n- Switched to `.workspaces/a` via `pushd`.\n- Created `generated.md`, updated `notes.md`, and deleted `src/obsolete.ts`.\n")
        .with_outcome("completed")
        .with_cache_warm_result(MODEL, "warm")
}

fn interview_request() -> ScriptedInterrogative {
    let questions = vec![
        AskUserQuestion {
            id: "q1".to_string(),
            question: "Which palette should the latency chart use?".to_string(),
            mode: AskUserQuestionMode::SingleSelect,
            allow_free_text: true,
            context: Some("The architecture artifact needs a readable contrast ratio.".to_string()),
            options: vec![
                AskUserQuestionOption {
                    id: "blue".to_string(),
                    label: "Blue".to_string(),
                    description: "Cool neutral tint for latency bars".to_string(),
                    justification: None,
                    unknown_fields: Default::default(),
                },
                AskUserQuestionOption {
                    id: "amber".to_string(),
                    label: "Amber".to_string(),
                    description: "Warm accent matching the gold rail".to_string(),
                    justification: None,
                    unknown_fields: Default::default(),
                },
            ],
            unknown_fields: Default::default(),
        },
        AskUserQuestion {
            id: "q2".to_string(),
            question: "How should we summarize the metric change?".to_string(),
            mode: AskUserQuestionMode::Text,
            allow_free_text: true,
            context: Some("One short sentence for the release note.".to_string()),
            options: Vec::new(),
            unknown_fields: Default::default(),
        },
    ];
    ScriptedInterrogative {
        id: Some("fixture-interview".to_string()),
        kind: pt_sim::ScriptedInterrogativeKind::AskUserQuestion,
        prompt_id: None,
        question: "Latency chart follow-up".to_string(),
        display: None,
        allowed_responses: Vec::new(),
        persistence_choices: Vec::new(),
        extension_context: None,
        clarification_options: None,
        goal_proposal: None,
        plan_handoff: None,
        permission_tool_call: None,
        permission_candidate_rule: None,
        permission_classifier_unsure_report: None,
        questions: Some(questions),
    }
}

fn handle_admin(controller: &SimController, project_dir: &Path, line: &str) {
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(error) => {
            eprintln!("pt-sim-fixture: invalid admin JSON: {error}");
            return;
        }
    };
    match value.get("cmd").and_then(Value::as_str) {
        Some("run_turn") => {
            let outcome = value.get("outcome").and_then(Value::as_str).unwrap_or("completed");
            controller.run_scripted_turn(ScriptedTurn::new().with_outcome(outcome));
        }
        Some("register_interview") => {
            controller.register_interrogative(interview_request());
        }
        Some("register_plan_handoff") => {
            controller.register_interrogative(ScriptedInterrogative::plan_handoff(
                "docs/wave4-plan.md",
                "Wave 4 UI hardening",
            ));
        }
        Some("enqueue_file_tools_turn") => {
            controller.enqueue_scripted_turn(file_tools_turn(project_dir));
        }
        Some("enqueue_prose_turn") => {
            let prose = value
                .get("prose")
                .and_then(Value::as_str)
                .unwrap_or("Done.");
            controller.enqueue_scripted_turn(
                ScriptedTurn::new()
                    .with_final_prose(prose)
                    .with_outcome("completed")
                    .with_cache_warm_result(MODEL, "warm"),
            );
        }
        Some("add_job") => {
            let handle = value
                .get("handle")
                .and_then(Value::as_str)
                .unwrap_or("job-1");
            let kind = value
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("shell");
            let status = value
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let stdout = value
                .get("stdout")
                .and_then(Value::as_str)
                .unwrap_or("ok\n");
            controller.add_job(handle, kind, status, stdout);
        }
        Some("emit_unknown_event") => {
            controller.emit_raw_daemon_event_json(json!({
                "type": "future_telemetry_ping_v2",
                "latency_ns": 9900
            }));
        }
        other => {
            eprintln!("pt-sim-fixture: unknown admin command: {other:?}");
        }
    }
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args = Args::parse();
    let data_dir = absolute_path(&args.data_dir)?;
    let project_dir = absolute_path(&args.project_dir)?;
    std::fs::create_dir_all(&project_dir)?;
    let sessions_v1 = data_dir.join("sessions-v1");
    std::fs::create_dir_all(&sessions_v1)?;

    let session_id = args
        .session_id
        .clone()
        .unwrap_or_else(|| "0fxtr0-wave4".to_string());
    let title = args
        .title
        .clone()
        .unwrap_or_else(|| "Latency dashboard review".to_string());
    let session_dir = sessions_v1.join(&session_id);

    let config = SimConfig {
        session_id: Some(session_id.clone()),
        project_path: Some(project_dir.to_string_lossy().into_owned()),
        session_dir: Some(session_dir.to_string_lossy().into_owned()),
        session_title: Some(title.clone()),
        model: Some(args.model),
        facet: Some("execute".to_string()),
        facets: facets(),
        models: models(),
        mcp: mcp_servers(),
        plugins: vec![metrics_plugin()],
        ..SimConfig::default()
    };
    let handle = SimDaemon::start(config).await?;
    let controller = handle.controller();
    let session_dir = handle.write_session_files(&sessions_v1)?;

    let scratch_dir = session_dir.join("scratch");
    std::fs::create_dir_all(&scratch_dir)?;
    std::fs::write(scratch_dir.join("architecture.html"), ARCHITECTURE_HTML)?;

    controller.register_plugin_with_html("metrics-plugin", METRICS_PLUGIN_HTML);
    controller.register_surface("metrics-plugin", "overview", "index.html");
    match args.scenario.as_str() {
        "file-tools" => controller.enqueue_scripted_turn(file_tools_turn(&project_dir)),
        _ => controller.enqueue_scripted_turn(scripted_turn()),
    }

    let startup = json!({
        "session_id": session_id,
        "base_url": handle.base_url(),
        "admin_info": {
            "stdin": "json-lines",
            "commands": [
                "run_turn",
                "register_interview",
                "register_plan_handoff",
                "enqueue_file_tools_turn",
                "emit_unknown_event"
            ],
            "scenario": args.scenario,
            "session_dir": session_dir.to_string_lossy(),
            "title": title
        }
    });
    {
        let mut stdout = std::io::stdout();
        writeln!(stdout, "{}", serde_json::to_string(&startup)?)?;
        stdout.flush()?;
    }

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in stdin.lock().lines() {
            match line {
                Ok(line) => {
                    if line.trim().is_empty() {
                        continue;
                    }
                    if tx.send(line).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });
    while let Some(line) = rx.recv().await {
        handle_admin(&controller, &project_dir, &line);
    }

    handle.shutdown().await;
    Ok(())
}

fn absolute_path(path: &Path) -> Result<PathBuf, std::io::Error> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()?.join(path))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn consecutive_file_tools_turns_keep_cwd_at_workspace_a() {
        let project_dir = PathBuf::from("/tmp/repo");
        let expected_cwd = project_dir.join(".workspaces").join("a");
        let expected_cwd_str = expected_cwd.to_string_lossy().into_owned();

        let handle = SimDaemon::start(
            SimConfig::new().with_project_path(project_dir.to_string_lossy().into_owned()),
        )
        .await
        .expect("start simulator");
        let controller = handle.controller();
        controller.enqueue_scripted_turn(file_tools_turn(&project_dir));
        controller.enqueue_scripted_turn(file_tools_turn(&project_dir));

        let client = reqwest::Client::new();
        for prompt in ["First file-tools turn", "Second file-tools turn"] {
            let resp = client
                .post(format!("{}/prompt", handle.base_url()))
                .bearer_auth(handle.token())
                .json(&json!({ "content": prompt }))
                .send()
                .await
                .expect("post prompt");
            assert!(resp.status().is_success(), "prompt failed: {}", resp.status());

            // Wait until the turn settles back to idle, then check /state cwd.
            let mut cwd = String::new();
            for _ in 0..100 {
                let state: Value = client
                    .get(format!("{}/state", handle.base_url()))
                    .bearer_auth(handle.token())
                    .send()
                    .await
                    .expect("get state")
                    .json()
                    .await
                    .expect("state json");
                cwd = state["cwd"].as_str().unwrap_or_default().to_string();
                if state["turn_in_flight"] == Value::Bool(false) && cwd == expected_cwd_str {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            assert_eq!(
                cwd, expected_cwd_str,
                "cwd drifted after `{prompt}` (got {cwd})"
            );
        }

        handle.shutdown().await;
    }
}
