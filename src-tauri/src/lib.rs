mod agents;
mod agents_phone;
mod apply;
mod calendar;
mod clipboard;
mod controls;
#[cfg(target_os = "linux")]
mod downloads;
mod files;
mod i18n;
mod icon_cache;
mod island;
mod launcher;
mod lyrics;
mod media;
mod notifications;
mod peeks;
mod platform;
mod protocol;
mod recovery;
mod settings;
mod share;
mod shelf;
mod system;
#[cfg(target_os = "linux")]
mod system_overview;
mod tray;
mod updates;

use platform::Capabilities;
use tauri::Manager;

pub use agents::{EVENT_ARG as AGENT_EVENT_ARG, STATUS_ARG as AGENT_STATUS_ARG};

/// quiera started as an ai agent's hook: see `agents`.
pub fn run_agent_hook(source: &str) {
    agents::run_hook(source);
}

/// quiera started as claude code's status line: see `agents`.
pub fn run_agent_status(source: &str) {
    agents::run_status(source);
}

/// what this platform supports; the frontend hides modules accordingly.
#[tauri::command]
async fn get_capabilities(window: tauri::WebviewWindow) -> Capabilities {
    #[cfg(target_os = "linux")]
    {
        static READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        let mut caps = platform::capabilities();
        if window.label() == settings::WINDOW {
            caps.linux = Some(platform::linux_status());
        } else if window.label() == island::LABEL
            && !READY.swap(true, std::sync::atomic::Ordering::Relaxed)
            && std::env::args().nth(1).as_deref() == Some("--launcher")
        {
            launcher::launcher_open(window.app_handle().clone());
        }
        caps
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window;
        platform::capabilities()
    }
}

/// development aid: lets the frontend write to the log. ignored in release builds.
#[tauri::command]
fn dev_log(message: String) {
    if cfg!(debug_assertions) {
        log::info!("[dev] {message}");
    }
}

/// an error in the interface (a script error, a view that crashed), for
/// the log: the message and where, never what was on screen.
#[tauri::command]
fn frontend_error(message: String) {
    let message: String = message.chars().take(600).collect();
    log::error!("interface: {message}");
}

#[tauri::command]
async fn github_calendar(username: String) -> Result<String, String> {
    use std::{io::Read, time::Duration};

    if username.len() > 39
        || !username.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        || !username.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("Invalid GitHub username".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(6)))
            .max_redirects(0)
            .build()
            .into();
        let mut response = agent.get(format!("https://github.com/users/{username}/contributions"))
            .call().map_err(|error| error.to_string())?;
        if !response.status().is_success() {
            return Err("GitHub contributions are unavailable".into());
        }
        const LIMIT: u64 = 512 * 1024;
        let mut body = String::new();
        response.body_mut().as_reader().take(LIMIT + 1).read_to_string(&mut body)
            .map_err(|error| error.to_string())?;
        if body.len() as u64 > LIMIT {
            return Err("GitHub contribution calendar is too large".into());
        }
        Ok(body)
    }).await.map_err(|error| error.to_string())?
}

/// development aid: puts files on the shelf as if they had been dropped
/// (debug builds only), to check the shelf without a real drag.
#[tauri::command]
fn dev_shelf_add(app: tauri::AppHandle, paths: Vec<String>) {
    if cfg!(debug_assertions) {
        shelf::add_paths(&app, paths.into_iter().map(Into::into).collect());
    }
}

/// development aid: true when started with QUIERA_BENCH set (debug builds only).
#[tauri::command]
fn dev_bench_requested() -> bool {
    cfg!(debug_assertions) && std::env::var_os("QUIERA_BENCH").is_some()
}

pub fn run() {
    log_panics();
    recovery::on_startup();
    tauri::Builder::default()
        // must be registered first so a second launch exits before doing anything.
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            match args.get(1).map(String::as_str).filter(|_| cfg!(target_os = "linux")) {
                Some("--launcher") => launcher::launcher_open(app.clone()),
                Some("--settings") => settings::open_window_at(app, Some("linux")),
                Some("--toggle") => {
                    use tauri::Emitter;
                    platform::raise_island();
                    let _ = app.emit(island::TOGGLE_EVENT, ());
                }
                _ => log::info!("second instance blocked"),
            }
        }))
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .timezone_strategy(tauri_plugin_log::TimezoneStrategy::UseLocal)
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_drag::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .register_uri_scheme_protocol(media::ART_SCHEME, |_ctx, request| {
            media::serve_artwork(request.uri().path())
        })
        .register_uri_scheme_protocol(notifications::ICON_SCHEME, |_ctx, request| {
            notifications::serve_icon(request.uri().path())
        })
        .register_uri_scheme_protocol(clipboard::CLIP_SCHEME, |_ctx, request| {
            clipboard::serve_thumbnail(request.uri().path())
        })
        .register_asynchronous_uri_scheme_protocol(
            launcher::ICON_SCHEME,
            |_ctx, request, responder| {
                launcher::serve_icon(request.uri().path(), responder);
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            controls::APP_ICON_SCHEME,
            |_ctx, request, responder| {
                controls::serve_icon(request.uri().path(), responder);
            },
        )
        .register_asynchronous_uri_scheme_protocol(
            shelf::THUMB_SCHEME,
            |_ctx, request, responder| {
                shelf::queue_thumbnail(request.uri().path().to_owned(), responder);
            },
        )
        .setup(|app| {
            platform::install_crash_logger();
            settings::load(app.handle());
            tray::create(app)?;
            island::setup(app.handle())?;
            island::passthrough::start(app.handle());
            recovery::watch(app.handle());
            shelf::watch_drops(app.handle());
            system::start(app.handle());
            media::start(app.handle());
            peeks::start(app.handle());
            clipboard::start(app.handle());
            notifications::start(app.handle());
            launcher::start(app.handle());
            island::start_shortcut(app.handle());
            files::start();
            apply::at_start(app.handle());
            updates::start(app.handle());
            calendar::start(app.handle());
            agents::start(app.handle());
            if cfg!(target_os = "linux") && std::env::args().nth(1).as_deref() == Some("--settings") {
                settings::open_window_at(app.handle(), Some("linux"));
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != island::LABEL {
                return;
            }
            if let tauri::WindowEvent::ScaleFactorChanged { .. } = event
                && let Some(island) = window.app_handle().get_webview_window(island::LABEL)
                && let Err(e) = island::place(&island)
            {
                log::warn!("could not re-place the island after a scale change: {e}");
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_capabilities,
            #[cfg(target_os = "linux")]
            system_overview::system_overview,
            frontend_error,
            github_calendar,
            agents::agents_sessions,
            agents::agents_status,
            agents::agents_connect,
            agents::agents_decide,
            agents::agents_focus,
            agents::agents_open,
            agents::agents_usage,
            agents::agents_quiet,
            agents::agents_sound,
            agents::agents_keyboard,
            agents::agents_launch,
            agents_phone::agents_phone_start,
            agents_phone::agents_phone_stop,
            calendar::calendar_events,
            calendar::calendar_refresh,
            calendar::calendar_check,
            island::set_island_region,
            island::passthrough::island_pass_through,
            island::island_shortcut_held,
            island::island_shortcut_recording,
            island::island_editing,
            system::get_fullscreen,
            media::get_media,
            media::media_play_pause,
            media::media_select,
            media::media_next,
            media::media_previous,
            media::media_seek,
            media::media_set_shuffle,
            media::media_set_repeat,
            lyrics::lyrics_word_synced,
            lyrics::lyrics_better,
            #[cfg(target_os = "linux")]
            lyrics::lyrics_local,
            settings::settings_get,
            settings::settings_set,
            settings::settings_open,
            settings::welcome_needed,
            settings::welcome_done,
            launcher::launcher_open,
            updates::updates_status,
            updates::updates_check,
            updates::updates_install,
            island::settings_monitors,
            island::island_memory,
            launcher::launcher_shortcut,
            launcher::launcher_apps,
            launcher::launcher_launch,
            launcher::launcher_close,
            launcher::launcher_files,
            launcher::launcher_open_file,
            controls::controls_state,
            controls::controls_set_radio,
            controls::controls_set_output,
            controls::controls_set_volume,
            controls::controls_set_mute,
            controls::controls_set_app_volume,
            controls::controls_set_app_mute,
            notifications::notifications_items,
            notifications::notification_open,
            notifications::notification_dismiss,
            notifications::notifications_clear,
            notifications::open_link,
            clipboard::clipboard_items,
            clipboard::clipboard_copy,
            clipboard::clipboard_pin,
            clipboard::clipboard_remove,
            clipboard::clipboard_clear,
            shelf::shelf_items,
            shelf::shelf_remove,
            shelf::shelf_clear,
            shelf::shelf_open,
            shelf::shelf_reveal,
            shelf::shelf_drag_icon,
            #[cfg(target_os = "linux")]
            downloads::downloads_list,
            #[cfg(target_os = "linux")]
            downloads::downloads_open,
            #[cfg(target_os = "linux")]
            downloads::downloads_drag,
            share::shelf_share_phone,
            share::shelf_share_stop,
            share::shelf_share_windows,
            dev_log,
            dev_bench_requested,
            dev_shelf_add
        ])
        .run(tauri::generate_context!())
        .expect("error while running Quiera");
}

/// sends panics to the log file before the default handler runs.
fn log_panics() {
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("panic: {info}");
        default(info);
    }));
}
