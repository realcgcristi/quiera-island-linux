use std::collections::{BTreeMap, HashMap};
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::time::Duration;

use gio::glib::Variant;
use serde_json::Value;

use crate::controls::{RadioKind, RawApp, RawControls, RawOutput};
use crate::peeks::{BluetoothKind, DeviceForm, PowerReading, SystemPeek, battery_low, power_peek};

use super::output;

type Properties = HashMap<String, Variant>;
type Objects = HashMap<gio::glib::variant::ObjectPath, HashMap<String, Properties>>;

fn pulse(args: &[&str]) -> Result<Value, String> {
    let result = output("pactl", args)?;
    serde_json::from_str(&result).map_err(|error| error.to_string())
}

fn list(kind: &str) -> Vec<Value> {
    pulse(&["-f", "json", "list", kind])
        .ok()
        .and_then(|value| value.as_array().cloned())
        .unwrap_or_default()
}

fn label<'a>(item: &'a Value, key: &str) -> &'a str {
    item[key].as_str().unwrap_or_default()
}

fn level(item: &Value) -> Option<(u8, bool)> {
    let volume = item["volume"]
        .as_object()?
        .values()
        .filter_map(|channel| channel["value"].as_f64())
        .fold(None, |max: Option<f64>, volume| {
            Some(max.unwrap_or(0.0).max(volume))
        })?;
    Some((
        (volume * 100.0 / 65536.0).round().clamp(0.0, 100.0) as u8,
        item["mute"].as_bool()?,
    ))
}

fn form(item: &Value) -> DeviceForm {
    let properties = &item["properties"];
    let port = label(item, "active_port").to_ascii_lowercase();
    let form = label(properties, "device.form_factor");
    if form == "headset" {
        DeviceForm::Headset
    } else if form == "headphone" || port.contains("headphone") {
        DeviceForm::Headphones
    } else if port.contains("speaker") || form == "speaker" {
        DeviceForm::Speakers
    } else {
        DeviceForm::Other
    }
}

fn master() -> Option<(Value, (u8, bool))> {
    let default = output("pactl", &["get-default-sink"]).ok()?;
    let sink = list("sinks")
        .into_iter()
        .find(|item| label(item, "name") == default.trim())?;
    let level = level(&sink)?;
    Some((sink, level))
}

fn identity(item: &Value) -> Option<PathBuf> {
    let properties = &item["properties"];
    let pid = label(properties, "application.process.id")
        .parse::<u32>()
        .ok()?;
    let path = std::fs::read_link(format!("/proc/{pid}/exe")).ok();
    path.or_else(|| {
        let binary = label(properties, "application.process.binary");
        (!binary.is_empty()).then(|| PathBuf::from(binary))
    })
}

pub fn read_controls() -> RawControls {
    let default = output("pactl", &["get-default-sink"]).unwrap_or_default();
    let mut master = None;
    let outputs = list("sinks")
        .into_iter()
        .filter_map(|sink| {
            let id = sink["name"].as_str()?.to_owned();
            let name = sink["description"].as_str().unwrap_or(&id).to_owned();
            let active = id == default.trim();
            if active {
                master = level(&sink);
            }
            Some(RawOutput {
                id,
                short: name.clone(),
                full: name.clone(),
                desc: name,
                form: form(&sink),
                default: active,
            })
        })
        .collect();
    let mut apps = BTreeMap::<PathBuf, RawApp>::new();
    for stream in list("sink-inputs") {
        let (Some(path), Some((level, muted))) = (identity(&stream), level(&stream)) else {
            continue;
        };
        let name = stream["properties"]["application.name"]
            .as_str()
            .or_else(|| path.file_name().and_then(|name| name.to_str()))
            .unwrap_or("Audio");
        let entry = apps.entry(path.clone()).or_insert_with(|| RawApp {
            path: path.clone(),
            name: name.to_owned(),
            level,
            muted,
        });
        entry.level = entry.level.max(level);
        entry.muted &= muted;
    }
    let mut radios = Vec::new();
    if let Ok(wifi) = output("nmcli", &["radio", "wifi"]) {
        radios.push((RadioKind::Wifi, wifi.trim() == "enabled"));
    }
    if let Some(adapters) = bluez() {
        let mut powered = adapters
            .values()
            .filter_map(|interfaces| {
                interfaces
                    .get("org.bluez.Adapter1")?
                    .get("Powered")?
                    .get::<bool>()
            })
            .peekable();
        if powered.peek().is_some() {
            radios.push((RadioKind::Bluetooth, powered.any(|powered| powered)));
        }
    }
    RawControls {
        radios,
        outputs,
        master,
        apps: apps.into_values().collect(),
    }
}

pub fn set_radio(kind: RadioKind, on: bool) -> Result<(), String> {
    let state = if on { "on" } else { "off" };
    match kind {
        RadioKind::Wifi => output("nmcli", &["radio", "wifi", state]),
        RadioKind::Bluetooth => output("bluetoothctl", &["power", state]),
    }
    .map(drop)
}

pub fn set_default_output(id: &str) -> Result<(), String> {
    if !list("sinks").iter().any(|sink| label(sink, "name") == id) {
        return Err("Unknown audio output".into());
    }
    output("pactl", &["set-default-sink", id]).map(drop)
}

pub fn set_master_volume(level: u8) -> Result<(), String> {
    output(
        "pactl",
        &[
            "set-sink-volume",
            "@DEFAULT_SINK@",
            &format!("{}%", level.min(100)),
        ],
    )
    .map(drop)
}

pub fn set_master_mute(muted: bool) -> Result<(), String> {
    output(
        "pactl",
        &[
            "set-sink-mute",
            "@DEFAULT_SINK@",
            if muted { "1" } else { "0" },
        ],
    )
    .map(drop)
}

fn apply(path: &Path, command: &str, value: &str) -> Result<(), String> {
    let mut found = false;
    for stream in list("sink-inputs") {
        if identity(&stream).as_deref() == Some(path)
            && let Some(index) = stream["index"].as_u64()
        {
            found = true;
            output("pactl", &[command, &index.to_string(), value])?;
        }
    }
    found
        .then_some(())
        .ok_or_else(|| "No active audio streams for this app".into())
}

pub fn set_app_volume(path: &Path, level: u8) -> Result<(), String> {
    apply(
        path,
        "set-sink-input-volume",
        &format!("{}%", level.min(100)),
    )
}

pub fn set_app_mute(path: &Path, muted: bool) -> Result<(), String> {
    apply(path, "set-sink-input-mute", if muted { "1" } else { "0" })
}

fn power() -> Option<PowerReading> {
    let mut plugged = false;
    let mut mains = false;
    let mut batteries = Vec::new();
    for supply in std::fs::read_dir("/sys/class/power_supply").ok()?.flatten() {
        let read = |file| std::fs::read_to_string(supply.path().join(file)).ok();
        if read("scope").is_some_and(|scope| scope.trim() == "Device") {
            continue;
        }
        if read("type")?.trim() == "Battery" {
            if read("present").is_none_or(|present| present.trim() != "0") {
                batteries.push(read("capacity").and_then(|value| value.trim().parse::<u8>().ok()));
            }
        } else if let Some(online) = read("online") {
            mains = true;
            plugged |= online.trim() == "1";
        }
    }
    if !mains || batteries.is_empty() {
        return None;
    }
    let values: Vec<_> = batteries.into_iter().flatten().map(u32::from).collect();
    Some(PowerReading {
        has_battery: true,
        plugged,
        percent: (!values.is_empty())
            .then(|| (values.iter().sum::<u32>() / values.len() as u32) as u8),
    })
}

fn bluez() -> Option<Objects> {
    let bus = gio::bus_get_sync(gio::BusType::System, gio::Cancellable::NONE).ok()?;
    bus.call_sync(
        Some("org.bluez"),
        "/",
        "org.freedesktop.DBus.ObjectManager",
        "GetManagedObjects",
        None,
        None,
        gio::DBusCallFlags::NO_AUTO_START,
        600,
        gio::Cancellable::NONE,
    )
    .ok()?
    .get::<(Objects,)>()
    .map(|(objects,)| objects)
}

fn property<T: gio::glib::variant::FromVariant>(properties: &Properties, key: &str) -> Option<T> {
    properties.get(key)?.get()
}

fn battery(sink: &Value) -> Option<u8> {
    let properties = &sink["properties"];
    let address = ["api.bluez5.address", "device.string"]
        .iter()
        .find_map(|key| {
            properties[key]
                .as_str()
                .filter(|address| address.contains(':'))
        })?;
    bluez()?.values().find_map(|interfaces| {
        let device = interfaces.get("org.bluez.Device1")?;
        property::<String>(device, "Address")?
            .eq_ignore_ascii_case(address)
            .then(|| property(interfaces.get("org.bluez.Battery1")?, "Percentage"))
            .flatten()
    })
}

pub fn start_bluetooth_watch(handler: impl Fn(SystemPeek) + Send + Sync + 'static) {
    std::thread::spawn(move || {
        let mut last = HashMap::new();
        let mut ready = false;
        loop {
            let mut current = HashMap::new();
            for (path, interfaces) in bluez().unwrap_or_default() {
                let Some(device) = interfaces.get("org.bluez.Device1") else {
                    continue;
                };
                if property::<bool>(device, "Connected") != Some(true) {
                    continue;
                }
                let Some(level) = interfaces
                    .get("org.bluez.Battery1")
                    .and_then(|props| property::<u8>(props, "Percentage"))
                else {
                    continue;
                };
                let kind = match property::<String>(device, "Icon").as_deref() {
                    Some("input-keyboard") => BluetoothKind::Keyboard,
                    Some("input-mouse") => BluetoothKind::Mouse,
                    Some("input-gaming") => BluetoothKind::Gamepad,
                    Some("audio-headset" | "audio-headphones" | "audio-card") => continue,
                    _ => BluetoothKind::Other,
                };
                let before = last.get(&path).copied();
                current.insert(path, level);
                if ready
                    && (before.is_none()
                        || (battery_low(level) && before.is_some_and(|level| !battery_low(level))))
                    && let Some(name) = property::<String>(device, "Alias")
                {
                    handler(SystemPeek::Bluetooth {
                        name,
                        device: kind,
                        battery: level,
                        low: battery_low(level),
                    });
                }
            }
            ready = true;
            last = current;
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}

pub fn start_peek_watch(handler: impl Fn(SystemPeek) + Send + Sync + 'static) {
    let handler = Arc::new(handler);
    let system = Arc::clone(&handler);
    std::thread::spawn(move || {
        let mut last = None;
        let mut caps = None;
        let mut ticks = 0u32;
        loop {
            if ticks.is_multiple_of(10)
                && let Some(current) = power()
            {
                if let Some(peek) = power_peek(last, current) {
                    system(peek);
                }
                last = Some(current);
            }
            if let Some(current) = super::window::caps() {
                if caps.is_some_and(|before| before != current) {
                    system(SystemPeek::CapsLock { on: current });
                }
                caps = Some(current);
            }
            ticks = ticks.wrapping_add(1);
            std::thread::sleep(Duration::from_millis(150));
        }
    });
    if !super::desktop::available("pactl") {
        return;
    }
    std::thread::spawn(move || {
        let mut last = master();
        loop {
            if let Ok(mut child) = Command::new("pactl")
                .arg("subscribe")
                .env("LC_ALL", "C")
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .spawn()
            {
                if let Some(stdout) = child.stdout.take() {
                    for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                        if !line.contains("on sink #") && !line.contains("on server #") {
                            continue;
                        }
                        let current = master();
                        if let (Some((before, previous)), Some((sink, (level, muted)))) =
                            (&last, &current)
                        {
                            if before["name"] != sink["name"]
                                || before["active_port"] != sink["active_port"]
                            {
                                handler(SystemPeek::AudioDevice {
                                    name: label(sink, "description").to_owned(),
                                    form: form(sink),
                                    battery: battery(sink),
                                });
                            } else if *previous != (*level, *muted) {
                                handler(SystemPeek::Volume {
                                    level: *level,
                                    muted: *muted,
                                });
                            }
                        }
                        last = current;
                    }
                }
                let _ = child.wait();
            }
            std::thread::sleep(Duration::from_secs(3));
        }
    });
}
