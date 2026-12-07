mod agents;
mod clipboard;
mod controls;
mod desktop;
mod media;
mod window;

use std::path::{Path, PathBuf};
use std::process::Command;

use gio::glib::variant::ToVariant;
use serde::Serialize;
use tauri::WebviewWindow;

use super::Capabilities;

pub use agents::{send_agent_message, serve_agent_pipe};
pub use clipboard::{start_clipboard_watch, write_clipboard};
pub use controls::{
    read_controls, set_app_mute, set_app_volume, set_default_output, set_master_mute,
    set_master_volume, set_radio, start_bluetooth_watch, start_peek_watch,
};
pub use desktop::{
    file_thumbnail, fixed_drives, lan_addresses, launch_app, list_apps, process_running,
    set_autostart, start_in_terminal, wait_for_process_exit,
};
pub(crate) use media::local_lyrics;
pub use media::start_media;
pub use window::{
    agent_window, allow_island_camera, focus_island, focus_window, island_has_focus,
    on_island_hotkey, pointer, prepare_island_window, raise_island, restore_focus,
    set_island_click_through, set_island_hotkey, set_island_region, set_launcher_hotkey,
    show_island_window, start_launcher_hotkey, start_system_watch, tune_webview, watch_file_drops,
    watch_webview,
    window_in_front, window_title,
};

pub fn capabilities() -> Capabilities {
    Capabilities {
        platform: "linux",
        island_window: std::env::var_os("DISPLAY").is_some(),
        media: true,
        volume: desktop::available("pactl"),
        power: Path::new("/sys/class/power_supply").is_dir(),
        pass_through: Some(window::passthrough()),
        linux: None,
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LinuxStatus {
    desktop: Option<String>,
    session: &'static str,
    players: Option<usize>,
    audio: bool,
    wifi: bool,
    bluetooth: bool,
    camera: bool,
    camera_stack: Option<bool>,
    claude: bool,
    codex: bool,
    terminal: bool,
}

fn names(bus: gio::BusType) -> Option<Vec<String>> {
    gio::bus_get_sync(bus, gio::Cancellable::NONE)
        .ok()?
        .call_sync(
            Some("org.freedesktop.DBus"),
            "/org/freedesktop/DBus",
            "org.freedesktop.DBus",
            "ListNames",
            None,
            None,
            gio::DBusCallFlags::NO_AUTO_START,
            500,
            gio::Cancellable::NONE,
        )
        .ok()?
        .get::<(Vec<String>,)>()
        .map(|(names,)| names)
}

fn camera() -> bool {
    if std::fs::read_dir("/dev")
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            let name = entry.file_name();
            name.to_str()
                .and_then(|name| name.strip_prefix("video"))
                .is_some_and(|id| id.parse::<u32>().is_ok())
        })
    {
        return true;
    }
    let Ok(bus) = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE) else {
        return false;
    };
    bus.call_sync(
        Some("org.freedesktop.portal.Desktop"),
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.DBus.Properties",
        "Get",
        Some(&("org.freedesktop.portal.Camera", "IsCameraPresent").to_variant()),
        None,
        gio::DBusCallFlags::NO_AUTO_START,
        500,
        gio::Cancellable::NONE,
    )
    .ok()
    .and_then(|reply| reply.get::<(gio::glib::Variant,)>()?.0.get::<bool>())
    .unwrap_or(false)
}

pub fn linux_status() -> LinuxStatus {
    let system = names(gio::BusType::System).unwrap_or_default();
    let service = |name| system.iter().any(|running| running == name);
    let home = std::env::var_os("HOME").map(PathBuf::from);
    LinuxStatus {
        desktop: std::env::var("XDG_CURRENT_DESKTOP")
            .ok()
            .filter(|name| !name.is_empty()),
        session: if window::passthrough() {
            "X11"
        } else {
            "XWayland"
        },
        players: names(gio::BusType::Session).map(|names| {
            names
                .iter()
                .filter(|name| name.starts_with("org.mpris.MediaPlayer2."))
                .count()
        }),
        audio: desktop::available("pactl") && output("pactl", &["info"]).is_ok(),
        wifi: service("org.freedesktop.NetworkManager") && desktop::available("nmcli"),
        bluetooth: service("org.bluez") && desktop::available("bluetoothctl"),
        camera: camera(),
        camera_stack: desktop::available("gst-inspect-1.0")
            .then(|| output("gst-inspect-1.0", &["autoaudiosink"]).is_ok()),
        claude: crate::agents::find_agent("claude", home.as_deref()).is_some(),
        codex: crate::agents::find_agent("codex", home.as_deref()).is_some(),
        terminal: desktop::terminal().is_some(),
    }
}

pub(crate) fn output(program: &str, args: &[&str]) -> Result<String, String> {
    let output = Command::new(program)
        .env("LC_ALL", "C")
        .args(args)
        .output()
        .map_err(|error| format!("{program}: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "{program}: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

pub fn start_notification_watch(
    _handler: impl Fn(crate::notifications::NotificationEvent) + Send + 'static,
) {
}

pub fn dismiss_notification(_id: u32) {}

pub fn notifications_quiet() -> bool {
    use gio::glib::Variant;
    gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE)
        .ok()
        .and_then(|bus| {
            bus.call_sync(
                Some("org.freedesktop.Notifications"),
                "/org/freedesktop/Notifications",
                "org.freedesktop.DBus.Properties",
                "Get",
                Some(&("org.freedesktop.Notifications", "Inhibited").to_variant()),
                None,
                gio::DBusCallFlags::NO_AUTO_START,
                500,
                gio::Cancellable::NONE,
            )
            .ok()
        })
        .and_then(|result| result.get::<(Variant,)>()?.0.get::<bool>())
        .unwrap_or(false)
}

pub fn install_crash_logger() {}

pub fn set_webview_memory_low(_window: &WebviewWindow, low: bool) {
    #[cfg(target_env = "gnu")]
    if low {
        tauri::async_runtime::spawn_blocking(|| unsafe { libc::malloc_trim(0) });
    }
    #[cfg(not(target_env = "gnu"))]
    let _ = low;
}

pub fn lower_thread_priority() {
    unsafe { libc::nice(5) };
}

pub fn share_files(_window: &WebviewWindow, _paths: &[PathBuf]) -> Result<(), String> {
    Err("The system share panel is unavailable on Linux".into())
}

pub fn system_prefers_french() -> bool {
    ["LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()))
        .is_some_and(|locale| locale.to_lowercase().starts_with("fr"))
}

pub fn play_system_sound(_alias: &str) {
    std::thread::spawn(|| {
        let _ = Command::new("canberra-gtk-play")
            .args(["--id", "message-new-instant"])
            .status();
    });
}
