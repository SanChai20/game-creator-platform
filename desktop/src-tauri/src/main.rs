// HearthCade for Windows, macOS and Linux: one window that opens https://hearthcade.com.
//
// The shell holds no copy of the web app. Every web deploy (pages, API, games) reaches it the next time a page loads,
// exactly as it reaches a browser tab, and the site's service worker (web/public/sw.js) covers being offline. The shell
// itself changes only for something the web cannot do, and those builds are installed by the Tauri updater: it checks
// in the background, downloads, and installs when the player quits, so the next launch is the new shell. Nobody
// downloads the app again. See docs/apps.md.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::sync::Mutex;
use std::time::Duration;

use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Update, UpdaterExt};

/// Where the window opens. Everything else the player sees comes from here.
const HOME: &str = "https://hearthcade.com/";
/// How often a running shell looks for a new shell build (it also looks at every launch).
const UPDATE_EVERY: Duration = Duration::from_secs(6 * 3600);

/// Pages that open inside the window: the platform, its game hosts, and Stripe's checkout (which returns to the
/// platform). Anything else (a creator's link, mail, the operator's site) opens in the player's own browser.
fn stays_inside(url: &Url) -> bool {
    match url.scheme() {
        "about" | "blob" | "data" | "tauri" => return true,
        "https" => {}
        _ => return false,
    }
    let host = url.host_str().unwrap_or_default();
    let under = |d: &str| host == d || host.ends_with(&format!(".{d}"));
    under("hearthcade.com") || under("hearthcade.app") || under("stripe.com") || under("stripe.network")
}

/// Only allow http/https URLs with a non-empty host to be forwarded to the OS URL opener.
fn is_safe_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https")
        && url.host_str().map(|h| !h.is_empty()).unwrap_or(false)
}

/// What the page can see of the shell. The web feature-detects `window.hearthcadeShell` and works without it.
fn shell_script() -> String {
    let os = if cfg!(target_os = "windows") { "windows" } else if cfg!(target_os = "macos") { "macos" } else { "linux" };
    format!(
        r#"(() => {{
  if (location.hostname !== 'hearthcade.com' && !location.hostname.endsWith('.hearthcade.com')) return;
  Object.defineProperty(window, 'hearthcadeShell', {{ value: Object.freeze({{ kind: 'desktop', os: '{os}', version: '{ver}' }}) }});
  // Windows: a game's element fullscreen fills only the window, so the window follows it into full screen.
  if ('{os}' === 'windows') document.addEventListener('fullscreenchange', () => {{
    try {{ window.__TAURI_INTERNALS__.invoke('set_fullscreen', {{ on: !!document.fullscreenElement }}); }} catch (e) {{}}
  }});
}})();"#,
        ver = env!("CARGO_PKG_VERSION")
    )
}

/// The window follows a game into and out of full screen (asked for by the page's fullscreenchange, Windows only).
#[tauri::command]
fn set_fullscreen(window: tauri::WebviewWindow, on: bool) {
    let _ = window.set_fullscreen(on);
}

/// A downloaded shell update, installed when the player quits.
#[derive(Default)]
struct Pending(Mutex<Option<(Update, Vec<u8>)>>);

fn look_for_updates(app: tauri::AppHandle) {
    std::thread::spawn(move || loop {
        let ready = app.state::<Pending>().0.lock().map(|p| p.is_some()).unwrap_or(true);
        if !ready {
            tauri::async_runtime::block_on(async {
                let Ok(updater) = app.updater() else { return };
                let Ok(Some(update)) = updater.check().await else { return };
                if let Ok(bytes) = update.download(|_, _| {}, || {}).await {
                    if let Ok(mut p) = app.state::<Pending>().0.lock() {
                        *p = Some((update, bytes));
                    }
                }
            });
        }
        std::thread::sleep(UPDATE_EVERY);
    });
}

fn main() {
    let app = tauri::Builder::default()
        // a second launch brings the open window forward instead of opening another
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.show();
                let _ = w.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(Pending::default())
        .invoke_handler(tauri::generate_handler![set_fullscreen])
        .setup(|app| {
            let nav = app.handle().clone();
            let popup = app.handle().clone();
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(HOME.parse().expect("home url")))
                .title("HearthCade")
                .inner_size(1280.0, 800.0)
                .min_inner_size(400.0, 560.0)
                .center()
                .initialization_script(&shell_script())
                .on_navigation(move |url| {
                    if stays_inside(url) {
                        return true;
                    }
                    if is_safe_external_url(url) {
                        let _ = nav.opener().open_url(url.as_str(), None::<&str>);
                    }
                    false
                })
                // links that open a new tab (target=_blank, window.open) go to the player's browser
                .on_new_window(move |url, _features| {
                    if is_safe_external_url(&url) {
                        let _ = popup.opener().open_url(url.as_str(), None::<&str>);
                    }
                    tauri::webview::NewWindowResponse::Deny
                })
                .build()?;
            look_for_updates(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("HearthCade could not start");

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            let pending = app.state::<Pending>().0.lock().ok().and_then(|mut p| p.take());
            if let Some((update, bytes)) = pending {
                // the player quit: install now, and the next launch is the new shell
                let _ = update.restart_after_install(false).install(bytes);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_http_and_https_with_host() {
        for raw in [
            "http://example.com",
            "http://example.com:8080/path?q=1",
            "https://hearthcade.com/games/123",
            "https://store.steampowered.com/app/1",
            "HTTP://EXAMPLE.ORG/upper",
            "HTTPS://127.0.0.1:8787/",
        ] {
            let url = Url::parse(raw).expect("valid http/https url");
            assert!(is_safe_external_url(&url), "expected safe external url: {raw}");
        }
    }

    #[test]
    fn rejects_unsafe_and_non_external_schemes() {
        for raw in [
            "file:///C:/Windows/System32/calc.exe",
            "file://attacker-server/share/payload.exe",
            "smb://attacker-server/share/payload.exe",
            "ms-msdt:/id PCWDiagnostic /skip force",
            "search-ms:displayname=Downloads&crumb=location:%5C%5Cattacker%5Cshare",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "blob:https://hearthcade.com/550e8400-e29b-41d4-a716-446655440000",
            "about:blank",
            "tauri://localhost/index.html",
            "mailto:user@example.com",
        ] {
            let url = Url::parse(raw).expect("valid url syntax");
            assert!(!is_safe_external_url(&url), "expected rejected external url: {raw}");
        }
    }

    #[test]
    fn rejects_empty_host_urls() {
        // Special schemes http/https reject empty hosts at parse time in WHATWG URL.
        for raw in ["http://", "https://", "http://:80/", "https://:443/path", "http:", "https:"] {
            assert!(Url::parse(raw).is_err(), "expected empty-host http/https parse error: {raw}");
        }
        // Non-special / file schemes can parse with empty (`Some("")`) or missing (`None`) host; all must be rejected.
        for raw in ["custom:///path", "custom://", "file:///etc/passwd", "ssh://", "mailto:user@example.com"] {
            let url = Url::parse(raw).expect("valid non-http url");
            assert!(
                url.host_str().map(|h| h.is_empty()).unwrap_or(true),
                "expected empty or missing host for {raw}"
            );
            assert!(!is_safe_external_url(&url), "expected rejected empty-host url: {raw}");
        }
    }

    #[test]
    fn stays_inside_matches_platform_and_checkout_only() {
        assert!(stays_inside(&Url::parse("https://hearthcade.com/").unwrap()));
        assert!(stays_inside(&Url::parse("https://creator.hearthcade.com/").unwrap()));
        assert!(stays_inside(&Url::parse("https://game.hearthcade.app/").unwrap()));
        assert!(stays_inside(&Url::parse("https://checkout.stripe.com/pay").unwrap()));
        assert!(stays_inside(&Url::parse("about:blank").unwrap()));
        assert!(stays_inside(&Url::parse("tauri://localhost").unwrap()));
        assert!(!stays_inside(&Url::parse("https://evil.example/").unwrap()));
        assert!(!stays_inside(&Url::parse("http://hearthcade.com/").unwrap()));
        assert!(!stays_inside(&Url::parse("file:///etc/passwd").unwrap()));
        assert!(!stays_inside(&Url::parse("ms-msdt:/id").unwrap()));
    }
}
