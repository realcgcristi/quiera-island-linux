use std::collections::BTreeSet;
use std::fs;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

use gio::prelude::*;
use gtk::prelude::*;

use crate::launcher::LaunchApp;

pub(super) fn available(program: &str) -> bool {
    std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|dir| {
            dir.join(program).metadata().is_ok_and(|metadata| {
                metadata.is_file() && metadata.permissions().mode() & 0o111 != 0
            })
        })
    })
}

pub fn list_apps() -> Vec<LaunchApp> {
    gio::AppInfo::all()
        .into_iter()
        .filter(|app| app.should_show())
        .filter_map(|app| {
            Some(LaunchApp {
                name: app.display_name().to_string(),
                id: app.id()?.to_string(),
            })
        })
        .collect()
}

pub fn launch_app(app_id: &str) -> Result<(), String> {
    gio::DesktopAppInfo::new(app_id)
        .ok_or_else(|| format!("Unknown application: {app_id}"))?
        .launch(&[], gio::AppLaunchContext::NONE)
        .map_err(|error| error.to_string())
}

pub fn fixed_drives() -> Vec<PathBuf> {
    let mut roots = BTreeSet::new();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        roots.insert(home);
    }
    for mount in gio::VolumeMonitor::get().mounts() {
        if let Some(path) = mount.root().path()
            && ["/media", "/run/media", "/mnt"]
                .iter()
                .any(|root| path.starts_with(root))
            && !roots.iter().any(|root| path.starts_with(root))
        {
            roots.insert(path);
        }
    }
    roots.into_iter().collect()
}

pub fn file_thumbnail(path: &Path, size: u32) -> Option<Vec<u8>> {
    let size = i32::try_from(size).ok()?;
    let desktop = path.to_str()?.strip_prefix("shell:AppsFolder\\");
    if desktop.is_none()
        && path.is_file()
        && matches!(
            path.extension()
                .and_then(|ext| ext.to_str())
                .map(str::to_ascii_lowercase)
                .as_deref(),
            Some("png" | "jpg" | "jpeg" | "webp" | "gif" | "bmp" | "avif")
        )
        && let Ok(pixels) = gtk::gdk_pixbuf::Pixbuf::from_file_at_scale(path, size, size, true)
    {
        return pixels.save_to_bufferv("png", &[]).ok();
    }
    if gtk::is_initialized_main_thread() {
        return icon(path, desktop, size);
    }
    let id = desktop.map(str::to_owned);
    let path = path.to_owned();
    let window = super::window::island()?;
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    window
        .run_on_main_thread(move || {
            let _ = send.send(icon(&path, id.as_deref(), size));
        })
        .ok()?;
    receive.recv_timeout(Duration::from_secs(2)).ok().flatten()
}

fn icon(path: &Path, id: Option<&str>, size: i32) -> Option<Vec<u8>> {
    let source = match id {
        Some(id) => gio::DesktopAppInfo::new(id)?.icon(),
        None => gio::File::for_path(path)
            .query_info(
                "standard::icon",
                gio::FileQueryInfoFlags::NONE,
                gio::Cancellable::NONE,
            )
            .ok()?
            .icon(),
    }?;
    gtk::IconTheme::default()?
        .lookup_by_gicon(&source, size, gtk::IconLookupFlags::FORCE_SIZE)?
        .load_icon()
        .ok()?
        .save_to_bufferv("png", &[])
        .ok()
}

pub fn set_autostart(enabled: bool) -> Result<(), String> {
    let config = std::env::var_os("XDG_CONFIG_HOME")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
        .or_else(|| std::env::var_os("HOME").map(|home| PathBuf::from(home).join(".config")))
        .ok_or("Could not locate the user configuration directory")?;
    let dir = config.join("autostart");
    let path = dir.join("app.quiera.desktop");
    if !enabled {
        return match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.to_string()),
        };
    }
    let exe = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .or_else(|| std::env::current_exe().ok())
        .ok_or("Could not locate Quiera")?;
    let exe = exe.to_str().ok_or("Quiera's path is not UTF-8")?;
    if exe.contains(['\n', '\r']) {
        return Err("Quiera's path contains a line break".into());
    }
    let exe = exe
        .replace('\\', "\\\\\\\\")
        .replace('"', "\\\\\"")
        .replace('$', "\\\\$")
        .replace('`', "\\\\`")
        .replace('%', "%%");
    fs::create_dir_all(&dir).map_err(|error| error.to_string())?;
    let temp = dir.join(format!(".app.quiera.{}.tmp", std::process::id()));
    fs::write(
        &temp,
        format!("[Desktop Entry]\nType=Application\nName=Quiera\nExec=\"{exe}\"\nIcon=quiera\n"),
    )
    .and_then(|()| fs::rename(&temp, &path))
    .inspect_err(|_| {
        let _ = fs::remove_file(&temp);
    })
    .map_err(|error| error.to_string())
}

pub fn lan_addresses() -> Vec<Ipv4Addr> {
    let mut list = Vec::new();
    let mut head = std::ptr::null_mut();
    unsafe {
        if libc::getifaddrs(&mut head) != 0 {
            return list;
        }
        let mut next = head;
        while let Some(interface) = next.as_ref() {
            if !interface.ifa_addr.is_null()
                && (*interface.ifa_addr).sa_family as i32 == libc::AF_INET
                && interface.ifa_flags & libc::IFF_UP as u32 != 0
                && interface.ifa_flags & libc::IFF_LOOPBACK as u32 == 0
            {
                let address = &*(interface.ifa_addr.cast::<libc::sockaddr_in>());
                let ip = Ipv4Addr::from(address.sin_addr.s_addr.to_ne_bytes());
                if !ip.is_unspecified() && !ip.is_link_local() && !list.contains(&ip) {
                    list.push(ip);
                }
            }
            next = interface.ifa_next;
        }
        libc::freeifaddrs(head);
    }
    if let Ok(socket) = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        && socket.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).is_ok()
        && let Ok(SocketAddr::V4(address)) = socket.local_addr()
        && let Some(index) = list.iter().position(|ip| ip == address.ip())
    {
        list.swap(0, index);
    }
    list
}

pub fn wait_for_process_exit(pid: u32, timeout: Duration) {
    let path = PathBuf::from(format!("/proc/{pid}/stat"));
    let started = Instant::now();
    while started.elapsed() < timeout {
        let alive = fs::read_to_string(&path).ok().is_some_and(|stat| {
            stat.rsplit_once(") ")
                .is_some_and(|(_, fields)| !fields.starts_with("Z "))
        });
        if !alive {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

pub fn process_running(name: &str) -> bool {
    let name = name.strip_suffix(".exe").unwrap_or(name);
    fs::read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .any(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|id| id.bytes().all(|b| b.is_ascii_digit()))
                && fs::read_to_string(entry.path().join("comm"))
                    .is_ok_and(|command| command.trim_end() == name)
        })
}

pub(super) fn terminal() -> Option<(&'static str, &'static [&'static str])> {
    let candidates: &[(&str, &[&str])] = &[
        ("xdg-terminal-exec", &[]),
        ("konsole", &["-e"]),
        ("gnome-terminal", &["--"]),
        ("xfce4-terminal", &["-x"]),
        ("kgx", &["--"]),
        ("kitty", &[]),
        ("alacritty", &["-e"]),
        ("xterm", &["-e"]),
    ];
    candidates
        .iter()
        .copied()
        .find(|(terminal, _)| available(terminal))
}

pub fn start_in_terminal(program: &Path, task: &str, folder: &Path) -> Result<(), String> {
    let (terminal, args) = terminal().ok_or("No supported terminal found")?;
    let mut child = Command::new(terminal)
        .args(args)
        .arg(program)
        .arg(task)
        .current_dir(folder)
        .spawn()
        .map_err(|error| error.to_string())?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}
