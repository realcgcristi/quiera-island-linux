use std::collections::HashMap;
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixDatagram;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, Ordering::Relaxed};
use std::sync::{Arc, LazyLock, Mutex, OnceLock};
use std::time::{Duration, Instant};

use gdkx11::X11Window;
use gtk::prelude::*;
use tauri::{DragDropEvent, WebviewEvent, WebviewWindow, WindowEvent};
use webkit2gtk::{
    CacheModel, PermissionRequestExt, SettingsExt, UserMediaPermissionRequestExt, WebContextExt,
    WebView, WebViewExt,
};
use x11rb::connection::Connection;
use x11rb::protocol::Event;
use x11rb::protocol::shape::{self, ConnectionExt as _};
use x11rb::protocol::xproto::{self as x, AtomEnum, ConnectionExt as _, ModMask};
use x11rb::rust_connection::RustConnection;

use crate::island::geometry::PhysRect;
use crate::settings::{Hotkey, Shortcut};

use super::super::{SystemEvent, WebviewFailure};

struct Display {
    conn: RustConnection,
    root: u32,
    atoms: Mutex<HashMap<&'static str, u32>>,
}

impl Display {
    fn connect() -> Option<Self> {
        let (conn, screen) = x11rb::connect(None).ok()?;
        let root = conn.setup().roots[screen].root;
        Some(Self {
            conn,
            root,
            atoms: Mutex::new(HashMap::new()),
        })
    }
}

type Handler = Arc<dyn Fn() + Send + Sync>;

#[derive(Default)]
struct Input {
    rects: Vec<PhysRect>,
    through: bool,
}

#[derive(Default)]
struct Binding {
    keys: Vec<(u8, ModMask)>,
    observe: Vec<u8>,
    double: bool,
    down: bool,
    last: Option<Instant>,
    handler: Option<Handler>,
}

static DISPLAY: LazyLock<Option<Display>> = LazyLock::new(Display::connect);
static HOTKEYS: LazyLock<Option<Display>> = LazyLock::new(Display::connect);
static HOTKEY_WAKE: OnceLock<UnixDatagram> = OnceLock::new();
static LOGIND: OnceLock<gio::DBusConnection> = OnceLock::new();
static ISLAND: OnceLock<Mutex<WebviewWindow>> = OnceLock::new();
static XID: AtomicU32 = AtomicU32::new(0);
static PREVIOUS: AtomicU32 = AtomicU32::new(0);
static INPUT: Mutex<Input> = Mutex::new(Input {
    rects: Vec::new(),
    through: false,
});
static LAUNCHER: LazyLock<Mutex<Binding>> = LazyLock::new(Mutex::default);
static TOGGLE: LazyLock<Mutex<Binding>> = LazyLock::new(Mutex::default);

fn atom(display: &Display, name: &'static str) -> Option<u32> {
    let mut atoms = display.atoms.lock().unwrap();
    if let Some(id) = atoms.get(name) {
        return Some(*id);
    }
    let id = display
        .conn
        .intern_atom(false, name.as_bytes())
        .ok()?
        .reply()
        .ok()?
        .atom;
    atoms.insert(name, id);
    Some(id)
}

fn property(display: &Display, window: u32, name: &'static str) -> Option<x::GetPropertyReply> {
    display
        .conn
        .get_property(false, window, atom(display, name)?, AtomEnum::ANY, 0, 2048)
        .ok()?
        .reply()
        .ok()
}

fn words(display: &Display, window: u32, name: &'static str) -> Option<Vec<u32>> {
    Some(property(display, window, name)?.value32()?.collect())
}

fn active(display: &Display) -> u32 {
    words(display, display.root, "_NET_ACTIVE_WINDOW")
        .and_then(|values| values.first().copied())
        .unwrap_or(0)
}

pub(super) fn island() -> Option<WebviewWindow> {
    Some(ISLAND.get()?.lock().ok()?.clone())
}

fn shape(input: &Input) {
    let Some(display) = DISPLAY.as_ref() else {
        return;
    };
    let id = XID.load(Relaxed);
    if id == 0 {
        return;
    }
    let rects: Vec<_> = input
        .rects
        .iter()
        .filter_map(|rect| {
            Some(x::Rectangle {
                x: rect.x.try_into().ok()?,
                y: rect.y.try_into().ok()?,
                width: rect.width.try_into().ok()?,
                height: rect.height.try_into().ok()?,
            })
        })
        .collect();
    let _ = display.conn.shape_rectangles(
        shape::SO::SET,
        shape::SK::INPUT,
        x::ClipOrdering::UNSORTED,
        id,
        0,
        0,
        if input.through { &[] } else { &rects },
    );
    let _ = display.conn.flush();
}

pub fn prepare_island_window(window: &WebviewWindow) {
    let saved = ISLAND.get_or_init(|| Mutex::new(window.clone()));
    *saved.lock().unwrap() = window.clone();
    if let Ok(gtk) = window.gtk_window() {
        gtk.set_accept_focus(false);
        gtk.set_focus_on_map(false);
        gtk.set_keep_above(true);
        gtk.stick();
        gtk.realize();
        let id = gtk
            .window()
            .and_then(|window| window.downcast::<X11Window>().ok())
            .map_or(0, |window| window.xid() as u32);
        XID.store(id, Relaxed);
        if id != 0 {
            shape(&INPUT.lock().unwrap());
        }
    }
}

pub(super) fn passthrough() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_none()
}

pub fn set_island_click_through(on: bool) {
    if passthrough() && XID.load(Relaxed) != 0 {
        let mut input = INPUT.lock().unwrap();
        if input.through != on {
            input.through = on;
            shape(&input);
        }
    }
}

pub fn pointer() -> Option<(i32, i32, bool)> {
    if !passthrough() {
        return None;
    }
    let display = DISPLAY.as_ref()?;
    let pointer = display
        .conn
        .query_pointer(display.root)
        .ok()?
        .reply()
        .ok()?;
    pointer.same_screen.then_some((
        i32::from(pointer.root_x),
        i32::from(pointer.root_y),
        pointer.mask.contains(x::KeyButMask::BUTTON1),
    ))
}

pub fn show_island_window(window: &WebviewWindow) {
    let _ = window.show();
    if let Ok(position) = window.outer_position() {
        crate::island::passthrough::remember_origin(position.x, position.y);
    }
}

pub fn set_island_region(_window: &WebviewWindow, rects: &[PhysRect]) {
    let mut input = INPUT.lock().unwrap();
    if input.rects != rects {
        input.rects.clear();
        input.rects.extend_from_slice(rects);
        shape(&input);
    }
}

fn fullscreen(display: &Display) -> bool {
    let active = active(display);
    if active == 0 || active == XID.load(Relaxed) {
        return false;
    }
    let Some(fullscreen) = atom(display, "_NET_WM_STATE_FULLSCREEN") else {
        return false;
    };
    if !words(display, active, "_NET_WM_STATE").is_some_and(|states| states.contains(&fullscreen)) {
        return false;
    }
    let Ok(cookie) = display
        .conn
        .translate_coordinates(XID.load(Relaxed), active, 0, 0)
    else {
        return false;
    };
    let Ok(at) = cookie.reply() else { return false };
    let Ok(cookie) = display.conn.get_geometry(active) else {
        return false;
    };
    let Ok(geometry) = cookie.reply() else {
        return false;
    };
    at.dst_x >= 0
        && at.dst_y >= 0
        && (at.dst_x as u16) < geometry.width
        && (at.dst_y as u16) < geometry.height
}

pub fn start_system_watch(handler: impl Fn(SystemEvent) + Send + 'static) {
    let Some(window) = island() else { return };
    let handler = Arc::new(Mutex::new(handler));
    if let Ok(gtk) = window.gtk_window() {
        let local = Arc::clone(&handler);
        if let Some(screen) = gtk::prelude::WidgetExt::screen(&gtk) {
            screen.connect_monitors_changed(move |_| {
                (local.lock().unwrap())(SystemEvent::DisplayChanged)
            });
        }
        window.on_window_event(move |event| {
            if let WindowEvent::Moved(pos) = event {
                crate::island::passthrough::remember_origin(pos.x, pos.y);
            }
        });
    }
    if let Ok(bus) = gio::bus_get_sync(gio::BusType::System, gio::Cancellable::NONE) {
        let wake = Arc::clone(&handler);
        bus.signal_subscribe(
            Some("org.freedesktop.login1"),
            Some("org.freedesktop.login1.Manager"),
            Some("PrepareForSleep"),
            Some("/org/freedesktop/login1"),
            None,
            gio::DBusSignalFlags::NONE,
            move |_, _, _, _, _, parameters| {
                if parameters.get::<(bool,)>() == Some((false,)) {
                    wake.lock().unwrap()(SystemEvent::Resumed);
                }
            },
        );
        let _ = LOGIND.set(bus);
    }
    if let Some(display) = DISPLAY.as_ref() {
        std::thread::spawn(move || {
            let mut last = false;
            loop {
                let current = fullscreen(display);
                if current != last {
                    last = current;
                    (handler.lock().unwrap())(SystemEvent::Fullscreen(current));
                }
                std::thread::sleep(Duration::from_millis(300));
            }
        });
    }
}

pub fn watch_webview(window: &WebviewWindow, handler: impl Fn(WebviewFailure) + Send + 'static) {
    let _ = window.with_webview(move |webview| {
        webview
            .inner()
            .connect_web_process_terminated(move |_, _| handler(WebviewFailure::RendererGone));
    });
}

pub fn watch_file_drops(window: &WebviewWindow, handler: impl Fn(Vec<PathBuf>) + Send + 'static) {
    let handler = Mutex::new(handler);
    window.on_webview_event(move |event| {
        if let WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) = event {
            (handler.lock().unwrap())(paths.clone());
        }
    });
}

pub fn tune_webview(view: &WebView) {
    if let Some(context) = view.context() {
        context.set_cache_model(CacheModel::DocumentViewer);
    }
    if let Some(settings) = WebViewExt::settings(view) {
        settings.set_enable_page_cache(false);
    }
}

pub fn allow_island_camera(window: &WebviewWindow) {
    let _ = window.with_webview(|webview| {
        let view = webview.inner();
        tune_webview(&view);
        if let Some(settings) = WebViewExt::settings(&view) {
            settings.set_enable_media_stream(true);
        }
        view.connect_permission_request(|_, request| {
            if let Some(media) = request.downcast_ref::<webkit2gtk::UserMediaPermissionRequest>() {
                if media.is_for_video_device() && !media.is_for_audio_device() {
                    request.allow();
                    return true;
                }
            }
            request.deny();
            true
        });
    });
}

fn modifiers(hotkey: &Hotkey) -> ModMask {
    let mut mask = ModMask::default();
    for (held, modifier) in [
        (hotkey.ctrl, ModMask::CONTROL),
        (hotkey.alt, ModMask::M1),
        (hotkey.shift, ModMask::SHIFT),
        (hotkey.win, ModMask::M4),
    ] {
        if held {
            mask |= modifier;
        }
    }
    mask
}

fn symbols(key: u32) -> Vec<u32> {
    match key {
        0x10 => vec![0xffe1, 0xffe2],
        0x11 => vec![0xffe3, 0xffe4],
        0x12 => vec![0xffe9, 0xffea],
        0x5b | 0x5c => vec![0xffeb, 0xffec],
        0x41..=0x5a => vec![key + 32, key],
        0x20 | 0x30..=0x39 => vec![key],
        0x60..=0x69 => vec![0xffb0 + key - 0x60],
        0x70..=0x87 => vec![0xffbe + key - 0x70],
        0x08 | 0x09 | 0x0d => vec![0xff00 + key],
        0x13 => vec![0xff13],
        0x1b => vec![0xff1b],
        0x21 => vec![0xff55],
        0x22 => vec![0xff56],
        0x23 => vec![0xff57],
        0x24 => vec![0xff50],
        0x25..=0x28 => vec![0xff51 + key - 0x25],
        0x2d => vec![0xff63],
        0x2e => vec![0xffff],
        0x91 => vec![0xff14],
        0xba..=0xc0 => vec![u32::from(b";=,-./`"[(key - 0xba) as usize])],
        0xdb..=0xde => vec![u32::from(b"[\\]'"[(key - 0xdb) as usize])],
        _ => Vec::new(),
    }
}

fn bind(binding: &Mutex<Binding>, key: u32, mask: ModMask, double: bool) -> bool {
    let Some(display) = HOTKEYS.as_ref() else {
        return key == 0;
    };
    let mut binding = binding.lock().unwrap();
    for (code, mask) in binding.keys.drain(..) {
        let _ = display.conn.ungrab_key(code, display.root, mask);
    }
    binding.observe.clear();
    binding.double = double;
    binding.down = false;
    binding.last = None;
    if key == 0 {
        return display.conn.flush().is_ok();
    }
    let setup = display.conn.setup();
    let Ok(cookie) = display
        .conn
        .get_keyboard_mapping(setup.min_keycode, setup.max_keycode - setup.min_keycode + 1)
    else {
        return false;
    };
    let Ok(mapping) = cookie.reply() else {
        return false;
    };
    let symbols = symbols(key);
    let codes: Vec<_> = mapping
        .keysyms
        .chunks(usize::from(mapping.keysyms_per_keycode).max(1))
        .enumerate()
        .filter(|(_, group)| group.iter().any(|sym| symbols.contains(sym)))
        .map(|(index, _)| setup.min_keycode + index as u8)
        .collect();
    if mask == ModMask::default() && (double || matches!(key, 0x10..=0x12 | 0x5b | 0x5c)) {
        binding.observe = codes;
        return !binding.observe.is_empty();
    }
    for code in codes {
        for locks in [
            ModMask::default(),
            ModMask::LOCK,
            ModMask::M2,
            ModMask::LOCK | ModMask::M2,
        ] {
            let mask = mask | locks;
            let grabbed = display
                .conn
                .grab_key(
                    false,
                    display.root,
                    mask,
                    code,
                    x::GrabMode::ASYNC,
                    x::GrabMode::ASYNC,
                )
                .is_ok_and(|cookie| cookie.check().is_ok());
            if !grabbed {
                for (code, mask) in binding.keys.drain(..) {
                    let _ = display.conn.ungrab_key(code, display.root, mask);
                }
                let _ = display.conn.flush();
                return false;
            }
            binding.keys.push((code, mask));
        }
    }
    !binding.keys.is_empty()
}

fn rebind(binding: &Mutex<Binding>, key: u32, mask: ModMask, double: bool) -> bool {
    let bound = bind(binding, key, mask, double);
    if let Some(wake) = HOTKEY_WAKE.get() {
        let _ = wake.send(&[0]);
    }
    bound
}

fn pressed(binding: &Mutex<Binding>, keys: &[u8; 32]) -> Option<Handler> {
    let mut binding = binding.lock().unwrap();
    let down = binding
        .observe
        .iter()
        .any(|key| keys[usize::from(*key / 8)] & (1 << (*key % 8)) != 0);
    let released = std::mem::replace(&mut binding.down, down) && !down;
    let chord = keys.iter().enumerate().any(|(index, byte)| {
        let observed = binding
            .observe
            .iter()
            .filter(|key| usize::from(**key / 8) == index)
            .fold(0, |mask, key| mask | (1 << (*key % 8)));
        byte & !observed != 0
    });
    if chord {
        binding.down = false;
        binding.last = None;
        return None;
    }
    if !released {
        return None;
    }
    let now = Instant::now();
    if binding.double
        && !binding
            .last
            .take()
            .is_some_and(|last| now - last < Duration::from_millis(350))
    {
        binding.last = Some(now);
        return None;
    }
    binding.handler.clone()
}

pub fn start_launcher_hotkey(handler: impl Fn() + Send + 'static) {
    let handler = Mutex::new(handler);
    LAUNCHER.lock().unwrap().handler = Some(Arc::new(move || handler.lock().unwrap()()));
    let Some(display) = HOTKEYS.as_ref() else {
        return;
    };
    let wake = UnixDatagram::pair().ok().and_then(|(read, write)| {
        read.set_nonblocking(true).ok()?;
        write.set_nonblocking(true).ok()?;
        HOTKEY_WAKE.set(write).ok()?;
        Some(read)
    });
    std::thread::spawn(move || {
        let mut held = None;
        loop {
            while let Ok(Some(event)) = display.conn.poll_for_event() {
                match event {
                    Event::KeyPress(event) => {
                        if held == Some(event.detail) {
                            continue;
                        }
                        let mask = ModMask::from(u16::from(event.state) & 0xff);
                        for binding in [&*LAUNCHER, &*TOGGLE] {
                            let handler = {
                                let binding = binding.lock().unwrap();
                                binding
                                    .keys
                                    .contains(&(event.detail, mask))
                                    .then(|| binding.handler.clone())
                                    .flatten()
                            };
                            if let Some(handler) = handler {
                                held = Some(event.detail);
                                handler();
                                break;
                            }
                        }
                    }
                    Event::KeyRelease(event) if held == Some(event.detail) => {
                        held = None;
                    }
                    _ => {}
                }
            }
            let observe = !TOGGLE.lock().unwrap().observe.is_empty();
            if observe
                && let Ok(cookie) = display.conn.query_keymap()
                && let Ok(keys) = cookie.reply()
                && let Some(handler) = pressed(&TOGGLE, &keys.keys)
            {
                handler();
            }
            let Some(wake) = &wake else {
                std::thread::sleep(Duration::from_millis(16));
                continue;
            };
            let mut fds = [
                libc::pollfd {
                    fd: display.conn.stream().as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
                libc::pollfd {
                    fd: wake.as_raw_fd(),
                    events: libc::POLLIN,
                    revents: 0,
                },
            ];
            let timeout = if observe { 16 } else { -1 };
            unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout) };
            if fds[0].revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL) != 0 {
                break;
            }
            while wake.recv(&mut [0]).is_ok() {}
        }
    });
}

pub fn on_island_hotkey(handler: impl Fn() + Send + Sync + 'static) {
    TOGGLE.lock().unwrap().handler = Some(Arc::new(handler));
}

pub fn set_island_hotkey(hotkey: &Hotkey) -> bool {
    rebind(&TOGGLE, hotkey.key, modifiers(hotkey), hotkey.double)
}

pub fn set_launcher_hotkey(shortcut: Option<Shortcut>) -> bool {
    let (key, mask) = match shortcut {
        Some(Shortcut::AltSpace) => (0x20, ModMask::M1),
        Some(Shortcut::CtrlAltSpace) => (0x20, ModMask::CONTROL | ModMask::M1),
        Some(Shortcut::CtrlShiftSpace) => (0x20, ModMask::CONTROL | ModMask::SHIFT),
        Some(Shortcut::AltQ) => (0x51, ModMask::M1),
        None => (0, ModMask::default()),
    };
    rebind(&LAUNCHER, key, mask, false)
}

pub fn raise_island() {
    if let Some(window) = island() {
        let main = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(gtk) = main.gtk_window()
                && let Some(surface) = gtk.window()
            {
                surface.raise();
            }
        });
    }
}

pub fn focus_island(window: &WebviewWindow) {
    if let Some(display) = DISPLAY.as_ref() {
        let active = active(display);
        if active != XID.load(Relaxed) {
            PREVIOUS.store(active, Relaxed);
        }
    }
    let main = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(gtk) = main.gtk_window() {
            gtk.set_accept_focus(true);
        }
        let _ = main.set_focus();
        let id = XID.load(Relaxed);
        if id != 0 {
            focus_window(id as isize);
        }
    });
}

pub fn restore_focus() {
    let previous = PREVIOUS.swap(0, Relaxed);
    if previous != 0 && island_has_focus() {
        focus_window(previous as isize);
    }
    if let Some(window) = island() {
        let main = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(gtk) = main.gtk_window() {
                gtk.set_accept_focus(false);
            }
        });
    }
}

pub fn island_has_focus() -> bool {
    DISPLAY
        .as_ref()
        .is_none_or(|display| active(display) == XID.load(Relaxed))
}

pub fn focus_window(window: isize) -> bool {
    let Some(display) = DISPLAY.as_ref() else {
        return false;
    };
    let Some(atom) = atom(display, "_NET_ACTIVE_WINDOW") else {
        return false;
    };
    display
        .conn
        .send_event(
            false,
            display.root,
            x::EventMask::SUBSTRUCTURE_NOTIFY | x::EventMask::SUBSTRUCTURE_REDIRECT,
            x::ClientMessageEvent::new(32, window as u32, atom, [2, 0, active(display), 0, 0]),
        )
        .is_ok_and(|cookie| cookie.check().is_ok())
}

pub fn window_in_front(window: isize) -> bool {
    DISPLAY
        .as_ref()
        .is_some_and(|display| active(display) == window as u32)
}

pub fn window_title(window: isize) -> String {
    DISPLAY
        .as_ref()
        .and_then(|display| property(display, window as u32, "_NET_WM_NAME"))
        .map(|reply| String::from_utf8_lossy(&reply.value).into_owned())
        .unwrap_or_default()
}

pub fn agent_window(project: &str) -> Option<isize> {
    let display = DISPLAY.as_ref()?;
    let project = std::path::Path::new(project).file_name()?.to_str()?;
    words(display, display.root, "_NET_CLIENT_LIST_STACKING")?
        .into_iter()
        .rev()
        .find(|window| {
            *window != XID.load(Relaxed)
                && window_title(*window as isize)
                    .split(|c: char| !c.is_alphanumeric() && !matches!(c, '_' | '-'))
                    .any(|word| word == project)
        })
        .map(|window| window as isize)
}

pub(super) fn caps() -> Option<bool> {
    let display = DISPLAY.as_ref()?;
    let position = display
        .conn
        .query_pointer(display.root)
        .ok()?
        .reply()
        .ok()?;
    Some(position.mask.contains(x::KeyButMask::LOCK))
}
