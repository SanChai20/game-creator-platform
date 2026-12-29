mod auth;
mod config;
mod mcp;
mod sync;

use auth::{device_login, encode_ci_auth, load_auth, save_auth};
use clap::{Parser, Subcommand};
use config::{
    auth_file, build_dir_for_engine, inside_folder, origin, project_of, read_config, report_lines,
    BUILD_DIRS, CONFIG_FILE, CliError, HearthcadeConfig, VERSION,
};
use mcp::McpClient;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use sync::sync_folder;

#[derive(Parser, Debug)]
#[command(
    name = "hearthcade",
    disable_help_flag = true,
    disable_help_subcommand = true,
    disable_version_flag = true
)]
struct Cli {
    #[arg(long = "help", short = 'h', global = true)]
    help: bool,

    #[arg(long = "version", short = 'V', global = true)]
    version: bool,

    #[command(subcommand)]
    command: Option<Commands>,
}

#[derive(Subcommand, Debug)]
enum Commands {
    Login {
        #[arg(long)]
        ci: bool,
        #[arg(long)]
        open: bool,
    },
    Logout,
    Init {
        #[arg(long)]
        engine: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        title: Option<String>,
        #[arg(long)]
        build: Option<String>,
        #[arg(long)]
        force: bool,
        #[arg(long)]
        config: Option<String>,
    },
    Deploy {
        folder: Option<String>,
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        note: Option<String>,
        #[arg(long)]
        publish: bool,
        #[arg(long = "patch-notes")]
        patch_notes: Option<String>,
        #[arg(long = "no-wait")]
        no_wait: bool,
        #[arg(long)]
        keep: bool,
        #[arg(long)]
        config: Option<String>,
    },
    Status {
        #[arg(long)]
        project: Option<String>,
        #[arg(long)]
        config: Option<String>,
    },
    Sync {
        folder: String,
        upload_url: String,
        #[arg(long)]
        clean: bool,
    },
    Version,
    Help,
}

fn help_text() -> String {
    let engines = BUILD_DIRS
        .iter()
        .map(|&(id, _)| id)
        .collect::<Vec<_>>()
        .join(", ");
    format!(
        "HearthCade CLI {VERSION}: publish a web game or an engine's web export.

  login [--ci] [--open] sign in (--ci prints the HEARTHCADE_AUTH secret for a CI job; --open opens the browser)
  init [--engine <id>] [--project <id|slug>] [--title <t>] [--build <folder>]
  deploy [folder] [--project <id|slug>] [--note <text>] [--publish] [--patch-notes <text>] [--no-wait] [--keep] [--config <hearthcade.json>]
  status [--project <id|slug>]
  sync <folder> <upload-url> [--clean]
  logout

Engines: {engines}. Server: {} (HEARTHCADE_URL changes it).",
        origin()
    )
}

fn cmd_login(ci: bool, open: bool) -> Result<(), CliError> {
    if ci {
        let a = device_login("hearthcade CI", open)?;
        let secret = encode_ci_auth(&a);
        println!(
            "\nSigned in for CI. Store this as the secret HEARTHCADE_AUTH (GitHub: Settings > Secrets and variables > Actions):\n\n{secret}\n\nIt lasts 30 days, until you run login --ci again or revoke \"hearthcade CI\" in the console's connected agents."
        );
        return Ok(());
    }
    let a = device_login("hearthcade CLI", open)?;
    save_auth(&a)?;
    println!("\nSigned in to {}. Saved in {}.", a.origin, auth_file().display());
    Ok(())
}

fn cmd_logout() -> Result<(), CliError> {
    let path = auth_file();
    if path.exists() {
        let _ = std::fs::remove_file(&path);
    }
    println!(
        "Signed out on this computer. To end the authorization everywhere, revoke \"hearthcade CLI\" in the console's connected agents."
    );
    Ok(())
}

fn cmd_init(
    engine_flag: Option<String>,
    project_flag: Option<String>,
    title_flag: Option<String>,
    build_flag: Option<String>,
    force: bool,
    config_flag: Option<String>,
) -> Result<(), CliError> {
    let mut tool = McpClient::new(load_auth()?);
    let cfg = read_config(config_flag.as_deref());
    let engine = engine_flag.or_else(|| cfg.engine.clone());
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    let project = match project_flag.or_else(|| cfg.project.clone()) {
        Some(p_id) => {
            let p = tool.call("list_projects", json!({ "project": p_id }))?;
            let id = p
                .get("project")
                .and_then(|v| v.as_str())
                .unwrap_or(&p_id)
                .to_string();
            let title = p.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let slug = p.get("slug").and_then(|v| v.as_str()).unwrap_or("");
            println!("Linked to {title} ({slug}).");
            id
        }
        None => {
            let default_title = cwd
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("game")
                .to_string();
            let title: String = title_flag
                .unwrap_or(default_title)
                .chars()
                .take(80)
                .collect();
            let p = tool.call("create_project", json!({ "title": title }))?;
            let id = p
                .get("project")
                .and_then(|v| v.as_str())
                .ok_or_else(|| CliError::new("create_project returned no project id"))?
                .to_string();
            let p_title = p.get("title").and_then(|v| v.as_str()).unwrap_or("");
            let slug = p.get("slug").and_then(|v| v.as_str()).unwrap_or("");
            let console = p.get("console_page").and_then(|v| v.as_str()).unwrap_or("");
            println!("Created the project {p_title} ({slug}): {console}");
            id
        }
    };

    let build = build_flag
        .or_else(|| cfg.build.clone())
        .or_else(|| engine.as_deref().and_then(build_dir_for_engine).map(String::from))
        .unwrap_or_else(|| "build".to_string());

    let next_cfg = HearthcadeConfig {
        project: Some(project),
        engine: engine.clone(),
        build: Some(build.clone()),
        dir: cwd.clone(),
    };
    let cfg_path = match config_flag {
        Some(ref p) => cwd.join(p),
        None => cwd.join(CONFIG_FILE),
    };
    let serialized = serde_json::to_string_pretty(&next_cfg)
        .map_err(|e| CliError::new(format!("Could not serialize config: {e}")))?;
    std::fs::write(&cfg_path, format!("{serialized}\n"))
        .map_err(|e| CliError::new(format!("Could not write {}: {e}", cfg_path.display())))?;
    println!("Wrote {CONFIG_FILE}: deploy uploads {build}/.");

    if let Some(eng) = engine {
        let kit = tool.call("engine_kit", json!({ "action": "files", "engine": eng }))?;
        if let Some(files) = kit.get("files").and_then(|v| v.as_array()) {
            for f in files {
                let raw_path = f.get("path").and_then(|v| v.as_str()).unwrap_or("");
                let text = f.get("text").and_then(|v| v.as_str()).unwrap_or("");
                let is_gcp = raw_path == "gcp.json" || raw_path.starts_with("gcp.json ");
                let target_rel = if is_gcp {
                    ".hearthcade/gcp.json".to_string()
                } else {
                    raw_path.split(" (").next().unwrap_or(raw_path).to_string()
                };
                if !is_gcp && !inside_folder(&target_rel, &cwd) {
                    println!("skipped  {target_rel} (not a path inside this folder)");
                    continue;
                }
                let target_path = cwd.join(&target_rel);
                if target_path.exists() && !force {
                    println!("kept     {target_rel} (it exists; --force replaces it)");
                    continue;
                }
                if let Some(parent) = target_path.parent() {
                    std::fs::create_dir_all(parent)
                        .map_err(|e| CliError::new(format!("Could not create dir: {e}")))?;
                }
                std::fs::write(&target_path, text)
                    .map_err(|e| CliError::new(format!("Could not write {target_rel}: {e}")))?;
                println!(
                    "wrote    {target_rel}{}",
                    if is_gcp {
                        " (deploy adds it to each export)"
                    } else {
                        ""
                    }
                );
            }
        }
        if let Some(plugin) = kit.get("editor_plugin") {
            let how = plugin.get("how").and_then(|v| v.as_str()).unwrap_or("");
            let hc_dir = cwd.join(".hearthcade");
            let _ = std::fs::create_dir_all(&hc_dir);
            // Try downloading hearthcade.mjs if server serves it so editor plugins stay happy
            let agent = auth::http_agent();
            if let Ok(mut r) = agent.get(&format!("{}/cli/hearthcade.mjs", origin())).call() {
                if (200..300).contains(&r.status().as_u16()) {
                    if let Ok(mjs) = r.body_mut().read_to_string() {
                        let _ = std::fs::write(hc_dir.join("hearthcade.mjs"), mjs);
                        println!("wrote    .hearthcade/hearthcade.mjs (the command line the editor plugin runs)");
                    }
                }
            }
            if !how.is_empty() {
                println!("\nEditor plugin: {how}");
            }
        }
        if let Some(note) = kit.get("note").and_then(|v| v.as_str()) {
            println!("\n{note}");
        }
        if let Ok(guide) = tool.call("engine_kit", json!({ "action": "guide", "engine": eng })) {
            if let Some(md) = guide.get("markdown").and_then(|v| v.as_str()) {
                let top: Vec<&str> = md.lines().take(6).collect();
                println!("\n{}\n\nThe whole guide: {}/guides/engines.md", top.join("\n"), origin());
            }
        }
    }

    println!("\nNext: export the game to {build}/, then run: hearthcade deploy");
    Ok(())
}

fn cmd_deploy(
    folder_arg: Option<String>,
    project_flag: Option<String>,
    note_flag: Option<String>,
    publish: bool,
    patch_notes: Option<String>,
    no_wait: bool,
    keep: bool,
    config_flag: Option<String>,
) -> Result<(), CliError> {
    let cfg = read_config(config_flag.as_deref());
    let project = project_of(project_flag.as_deref(), &cfg)?;
    let mut tool = McpClient::new(load_auth()?);
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    let folder = match folder_arg {
        Some(f) => cwd.join(f),
        None => cfg.dir.join(cfg.build.as_deref().unwrap_or(".")),
    };
    if !folder.exists() {
        return Err(CliError::new(format!(
            "{} does not exist. Export the game there first, or name the folder: deploy <folder>.",
            folder.display()
        )));
    }

    let up = tool.call("create_upload_url", json!({ "project": project }))?;
    let plan_url = up
        .pointer("/sync_url/plan")
        .and_then(|v| v.as_str())
        .ok_or_else(|| CliError::new("create_upload_url returned no sync_url.plan"))?;
    let base = plan_url.strip_suffix("/plan").unwrap_or(plan_url);

    let display_folder = folder
        .strip_prefix(&cwd)
        .ok()
        .and_then(|p| p.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(".");
    println!("Uploading {display_folder} …");

    let own_gcp = cfg.dir.join(".hearthcade").join("gcp.json");
    let extra = if !folder.join("gcp.json").exists() && own_gcp.exists() {
        vec![(own_gcp, "gcp.json".to_string())]
    } else {
        vec![]
    };

    let sync = sync_folder(&folder, base, !keep, true, &extra)?;
    let note: String = note_flag
        .or_else(|| {
            std::env::var("GITHUB_SHA").ok().map(|sha| {
                let short: String = sha.chars().take(7).collect();
                format!("CI {short}")
            })
        })
        .unwrap_or_else(|| "Deployed with the hearthcade CLI".to_string())
        .chars()
        .take(200)
        .collect();

    println!(
        "Uploaded {} of {} files. Deploying a preview and checking it in a browser (one to two minutes)…",
        sync.uploaded, sync.files
    );

    let by = if std::env::var_os("CI").is_some() {
        "ci"
    } else {
        "cli"
    };
    let mut r = tool.call(
        "deploy_preview",
        json!({ "project": project, "note": note, "wait_seconds": 55, "by": by }),
    )?;
    if r.get("deployed").and_then(|v| v.as_bool()) == Some(false) {
        if let Some(errs) = r.get("errors").and_then(|v| v.as_array()) {
            for e in errs {
                let file = e.get("file").and_then(|v| v.as_str()).unwrap_or("");
                let msg = e.get("message").and_then(|v| v.as_str()).unwrap_or("");
                let hint = e.get("hint").and_then(|v| v.as_str()).unwrap_or("");
                let prefix = if file.is_empty() {
                    String::new()
                } else {
                    format!("{file}: ")
                };
                let fix = if hint.is_empty() {
                    String::new()
                } else {
                    format!("\n          fix: {hint}")
                };
                println!("  error   {prefix}{msg}{fix}");
            }
        }
        let reason = r
            .get("reason")
            .and_then(|v| v.as_str())
            .unwrap_or("Nothing was deployed.");
        return Err(CliError::new(reason));
    }

    if let Some(eng_rep) = r.get("engine_report") {
        let s = eng_rep
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| eng_rep.to_string());
        println!("Engine: {s}");
    }
    let n = r
        .get("version")
        .and_then(|v| v.as_i64())
        .ok_or_else(|| CliError::new("deploy_preview returned no version"))?;
    if let Some(warns) = r.get("warnings").and_then(|v| v.as_array()) {
        for w in warns {
            let file = w.get("file").and_then(|v| v.as_str()).unwrap_or("");
            let msg = w.get("message").and_then(|v| v.as_str()).unwrap_or("");
            let prefix = if file.is_empty() {
                String::new()
            } else {
                format!("{file}: ")
            };
            println!("  warning {prefix}{msg}");
        }
    }

    if no_wait {
        println!("Version {n} is deployed and being checked. hearthcade status shows the result.");
        return Ok(());
    }

    for _ in 0..20 {
        if r.get("verification").and_then(|v| v.as_str()) != Some("running") {
            break;
        }
        r = tool.call(
            "list_versions",
            json!({ "project": project, "version": n, "wait_seconds": 55 }),
        )?;
    }

    for line in report_lines(&r) {
        println!("{line}");
    }
    if let Some(page) = r.get("preview_page").and_then(|v| v.as_str()) {
        println!("Preview: {page}");
    }
    let ver = r.get("verification").and_then(|v| v.as_str()).unwrap_or("");
    if ver != "passed" {
        return Err(CliError::new(if ver == "running" {
            "The browser check is still running. hearthcade status shows it when it ends."
        } else {
            "Version failed verification, so it cannot be published."
        }));
    }

    if !publish {
        println!(
            "Verified. To make it live: hearthcade deploy --publish, or publish version {n} in the console."
        );
        return Ok(());
    }

    let mut pub_args = json!({ "project": project, "version": n });
    if let Some(pn) = patch_notes {
        let trimmed: String = pn.chars().take(5000).collect();
        pub_args["patch_notes"] = json!({ "body": trimmed });
    }
    let pub_res = tool.call("publish", pub_args)?;
    if pub_res.get("live").and_then(|v| v.as_bool()) != Some(true) {
        let next = pub_res
            .get("next")
            .and_then(|v| v.as_str())
            .map(String::from)
            .unwrap_or_else(|| format!("Version {n} is not live yet."));
        println!("{next}");
        return Ok(());
    }
    let game_page = pub_res
        .get("game_page")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    println!("Version {n} is live: {game_page}");
    if let Some(store) = pub_res.get("store") {
        let s = store
            .as_str()
            .map(String::from)
            .unwrap_or_else(|| store.to_string());
        println!("{s}");
    }
    Ok(())
}

fn cmd_status(project_flag: Option<String>, config_flag: Option<String>) -> Result<(), CliError> {
    let cfg = read_config(config_flag.as_deref());
    let project = project_of(project_flag.as_deref(), &cfg)?;
    let mut tool = McpClient::new(load_auth()?);
    let l = tool.call("list_versions", json!({ "project": project }))?;
    let status = l.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let live_v = l
        .get("live_version")
        .and_then(|v| v.as_i64())
        .map(|n| n.to_string())
        .unwrap_or_else(|| "-".to_string());
    let prev_v = l
        .get("preview_version")
        .and_then(|v| v.as_i64())
        .map(|n| n.to_string())
        .unwrap_or_else(|| "-".to_string());
    println!("Status {status}; live version {live_v}; preview version {prev_v}");

    if let Some(versions) = l.get("versions").and_then(|v| v.as_array()) {
        for v in versions.iter().take(8) {
            let ver = v
                .get("version")
                .and_then(|x| x.as_i64())
                .map(|x| x.to_string())
                .unwrap_or_default();
            let st = v.get("status").and_then(|x| x.as_str()).unwrap_or("");
            let sum = v.get("summary").and_then(|x| x.as_str()).unwrap_or("");
            let live = if v.get("live").and_then(|x| x.as_bool()) == Some(true) {
                "  (live)"
            } else {
                ""
            };
            println!("  v{ver}  {st:<9} {sum}{live}");
        }
    }
    Ok(())
}

fn cmd_sync(folder: &str, upload_url: &str, clean: bool) -> Result<(), CliError> {
    let path = Path::new(folder);
    if !path.exists() {
        return Err(CliError::new(format!("Folder does not exist: {folder}")));
    }
    let out = sync_folder(path, upload_url, clean, false, &[])?;
    println!("Done. {}", out.next.unwrap_or_default());
    Ok(())
}

fn run(cli: Cli) -> Result<ExitCode, CliError> {
    if cli.version {
        println!("{VERSION}");
        return Ok(ExitCode::SUCCESS);
    }
    if cli.help {
        println!("{}", help_text());
        return Ok(ExitCode::SUCCESS);
    }
    match cli.command {
        None | Some(Commands::Help) => {
            println!("{}", help_text());
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Version) => {
            println!("{VERSION}");
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Login { ci, open }) => {
            cmd_login(ci, open)?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Logout) => {
            cmd_logout()?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Init {
            engine,
            project,
            title,
            build,
            force,
            config,
        }) => {
            cmd_init(engine, project, title, build, force, config)?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Deploy {
            folder,
            project,
            note,
            publish,
            patch_notes,
            no_wait,
            keep,
            config,
        }) => {
            cmd_deploy(
                folder,
                project,
                note,
                publish,
                patch_notes,
                no_wait,
                keep,
                config,
            )?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Status { project, config }) => {
            cmd_status(project, config)?;
            Ok(ExitCode::SUCCESS)
        }
        Some(Commands::Sync {
            folder,
            upload_url,
            clean,
        }) => {
            cmd_sync(&folder, &upload_url, clean)?;
            Ok(ExitCode::SUCCESS)
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    // Filter bare "--" to match hearthcade.mjs & sync.mjs
    let filtered: Vec<String> = std::iter::once("hearthcade".to_string())
        .chain(args.into_iter().filter(|a| a != "--"))
        .collect();
    let cli = match Cli::try_parse_from(filtered) {
        Ok(c) => c,
        Err(_) => {
            println!("{}", help_text());
            return ExitCode::from(2);
        }
    };
    match run(cli) {
        Ok(code) => code,
        Err(e) => {
            eprintln!("\n{}", e.message);
            ExitCode::from(1)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use auth::{check_server, decode_ci_auth, AuthState};
    use sync::{encode_uri_component, redact_upload_url};

    #[test]
    fn clap_parses_deploy_flags_before_or_after_positional() {
        let a = Cli::try_parse_from([
            "hearthcade",
            "deploy",
            "out",
            "--publish",
            "--note",
            "hi",
            "--project=p1",
        ])
        .unwrap();
        match a.command.unwrap() {
            Commands::Deploy {
                folder,
                publish,
                note,
                project,
                ..
            } => {
                assert_eq!(folder.as_deref(), Some("out"));
                assert!(publish);
                assert_eq!(note.as_deref(), Some("hi"));
                assert_eq!(project.as_deref(), Some("p1"));
            }
            _ => panic!("expected deploy"),
        }

        let b = Cli::try_parse_from(["hearthcade", "deploy", "--publish", "out"]).unwrap();
        match b.command.unwrap() {
            Commands::Deploy {
                folder, publish, ..
            } => {
                assert_eq!(folder.as_deref(), Some("out"));
                assert!(publish);
            }
            _ => panic!("expected deploy"),
        }
    }

    #[test]
    fn ci_auth_roundtrip_and_server_check() {
        let a = AuthState {
            origin: "https://sandbox.hearthcade.com".to_string(),
            client_id: "cid_123".to_string(),
            access_token: "tok".to_string(),
            refresh_token: "ref_456".to_string(),
            expires_at: 999999,
            ci: true,
        };
        let encoded = encode_ci_auth(&a);
        let decoded = decode_ci_auth(&encoded).unwrap();
        assert_eq!(decoded.origin, "https://sandbox.hearthcade.com");
        assert_eq!(decoded.client_id, "cid_123");
        assert_eq!(decoded.refresh_token, "ref_456");
        assert!(decoded.ci);

        assert!(check_server(decoded.clone(), Some("https://sandbox.hearthcade.com")).is_ok());
        assert!(check_server(decoded, Some("https://hearthcade.com")).is_err());
    }

    #[test]
    fn inside_folder_guards_traversal_and_drive_letters() {
        let root = Path::new("F:\\tmp\\proj");
        assert!(inside_folder("addons/hearthcade/plugin.gd", root));
        assert!(!inside_folder("", root));
        assert!(!inside_folder("../escape.txt", root));
        assert!(!inside_folder("C:\\Windows\\system32", root));
        assert!(!inside_folder("/etc/passwd", root));
    }

    #[test]
    fn browser_command_validates_origin_and_scheme() {
        assert_eq!(
            auth::browser_command(
                "https://hearthcade.com/oauth/device?code=123",
                "windows",
                "https://hearthcade.com"
            ),
            Some((
                "rundll32".to_string(),
                vec![
                    "url.dll,FileProtocolHandler".to_string(),
                    "https://hearthcade.com/oauth/device?code=123".to_string()
                ]
            ))
        );
        assert_eq!(
            auth::browser_command(
                "https://evil.example/phish",
                "windows",
                "https://hearthcade.com"
            ),
            None
        );
        assert_eq!(
            auth::browser_command(
                "javascript:alert(1)",
                "windows",
                "https://hearthcade.com"
            ),
            None
        );
    }

    #[test]
    fn report_lines_parity() {
        let v = json!({
            "version": 3,
            "verification": "failed",
            "report": {
                "summary": "x",
                "checks": [{ "ok": false, "label": "Boots", "hint": "h" }]
            }
        });
        let joined = report_lines(&v).join("\n");
        assert!(joined.contains("Version 3: verification failed: x\n  failed  Boots\n          fix: h"));
    }

    #[test]
    fn url_redaction_and_uri_encoding() {
        assert_eq!(
            redact_upload_url("https://hearthcade.com/api/upload/secret_tok/plan?x=1"),
            "https://hearthcade.com/api/upload/…/plan"
        );
        assert_eq!(encode_uri_component("a b/c+d.js"), "a%20b%2Fc%2Bd.js");
    }
}
