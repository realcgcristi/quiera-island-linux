use std::fs;
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

use serde::Serialize;

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Hardware {
    os: String,
    logo: Option<String>,
    kernel: String,
    cpu: Option<String>,
    threads: usize,
    gpus: Vec<Gpu>,
}

#[derive(Clone, Serialize)]
struct Gpu {
    name: String,
    #[serde(skip)]
    device: std::path::PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Overview {
    #[serde(flatten)]
    hardware: Hardware,
    uptime: u64,
    cpu_percent: Option<u8>,
    memory: Option<Capacity>,
    swap: Option<Capacity>,
    storage: Option<Capacity>,
    gpu_loads: Vec<Option<u8>>,
    temperature: Option<f64>,
    load: Option<[f64; 3]>,
    battery: Option<Battery>,
    network: Option<Network>,
}

#[derive(Serialize)]
struct Capacity {
    used: u64,
    total: u64,
}

#[derive(Serialize)]
struct Battery {
    percent: u8,
    status: String,
}

#[derive(Serialize)]
struct Network {
    interface: String,
    down: Option<f64>,
    up: Option<f64>,
}

type Counters = (String, Instant, u64, u64);
static NETWORK: Mutex<Option<Counters>> = Mutex::new(None);

static HARDWARE: LazyLock<Hardware> = LazyLock::new(hardware);
static CPU: Mutex<Option<(u64, u64)>> = Mutex::new(None);

fn hardware() -> Hardware {
    let release = fs::read_to_string("/etc/os-release").unwrap_or_default();
    let value = |key| {
        release
            .lines()
            .filter_map(|line| line.split_once('='))
            .find(|(name, _)| *name == key)
            .map(|(_, value)| value.trim_matches(['"', '\'']).to_owned())
    };
    let cpu = fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
    let model = cpu
        .lines()
        .filter_map(|line| line.split_once(':'))
        .find(|(key, _)| matches!(key.trim(), "model name" | "Hardware"))
        .map(|(_, value)| value.trim().to_owned());
    let threads = cpu
        .lines()
        .filter_map(|line| line.split_once(':'))
        .filter(|(key, _)| key.trim() == "processor")
        .count();
    let mut gpus: Vec<_> = fs::read_dir("/sys/class/drm")
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .and_then(|name| name.strip_prefix("card"))
                .is_some_and(|number| number.parse::<u32>().is_ok())
        })
        .filter_map(|entry| gpu(&entry.path().join("device")))
        .collect();
    gpus.sort_by(|a, b| a.device.cmp(&b.device));
    gpus.dedup_by(|a, b| a.device == b.device);
    let distro = value("ID").unwrap_or_else(|| "linux".into());
    let icon = value("LOGO").unwrap_or_else(|| distro.clone());
    Hardware {
        os: value("PRETTY_NAME")
            .or_else(|| value("NAME"))
            .unwrap_or_else(|| "Linux".into()),
        logo: logo(&icon, &distro),
        kernel: fs::read_to_string("/proc/sys/kernel/osrelease")
            .map(|kernel| kernel.trim().to_owned())
            .unwrap_or_default(),
        cpu: model,
        threads: threads.max(std::thread::available_parallelism().map_or(1, usize::from)),
        gpus,
    }
}

fn logo(icon: &str, distro: &str) -> Option<String> {
    let names = [
        icon.to_owned(),
        format!("{distro}-logo"),
        format!("{distro}-logo-icon"),
        if distro == "arch" {
            "archlinux-logo".into()
        } else {
            distro.to_owned()
        },
    ];
    let folders = [
        "/usr/share/icons",
        "/usr/share/pixmaps",
        "/usr/share/icons/hicolor/scalable/apps",
        "/usr/share/icons/hicolor/128x128/apps",
    ];
    for name in names {
        if !name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_-. ".contains(&byte))
            || name.starts_with('.')
        {
            continue;
        }
        for folder in folders {
            for extension in ["svg", "png"] {
                let path = Path::new(folder).join(format!("{name}.{extension}"));
                if let Ok(pixels) = gtk::gdk_pixbuf::Pixbuf::from_file_at_scale(path, 96, 96, true)
                    && let Ok(png) = pixels.save_to_bufferv("png", &[])
                {
                    return Some(format!(
                        "data:image/png;base64,{}",
                        gtk::glib::base64_encode(&png)
                    ));
                }
            }
        }
    }
    None
}

fn temperature() -> Option<f64> {
    let read = |file| {
        fs::read_to_string(file)
            .ok()?
            .trim()
            .parse::<f64>()
            .ok()
            .map(|value| value / 1000.0)
            .filter(|value| (-50.0..=170.0).contains(value))
    };
    for entry in fs::read_dir("/sys/class/hwmon")
        .into_iter()
        .flatten()
        .flatten()
    {
        let path = entry.path();
        if fs::read_to_string(path.join("name"))
            .ok()
            .is_some_and(|name| {
                matches!(
                    name.trim(),
                    "k10temp" | "zenpower" | "coretemp" | "cpu_thermal" | "cpu_thermal_sensor"
                )
            })
            && let Some(value) = read(path.join("temp1_input"))
        {
            return Some(value);
        }
    }
    fs::read_dir("/sys/class/thermal")
        .into_iter()
        .flatten()
        .flatten()
        .find_map(|entry| {
            let path = entry.path();
            let kind = fs::read_to_string(path.join("type")).ok()?;
            if matches!(kind.trim(), "x86_pkg_temp" | "cpu-thermal" | "cpu_thermal") {
                read(path.join("temp"))
            } else {
                None
            }
        })
}

fn load() -> Option<[f64; 3]> {
    let text = fs::read_to_string("/proc/loadavg").ok()?;
    let mut fields = text.split_whitespace().map(str::parse::<f64>);
    Some([
        fields.next()?.ok()?,
        fields.next()?.ok()?,
        fields.next()?.ok()?,
    ])
}

fn battery() -> Option<Battery> {
    fs::read_dir("/sys/class/power_supply")
        .ok()?
        .flatten()
        .find_map(|entry| {
            let path = entry.path();
            if fs::read_to_string(path.join("type")).ok()?.trim() != "Battery"
                || fs::read_to_string(path.join("scope"))
                    .is_ok_and(|scope| scope.trim() == "Device")
            {
                return None;
            }
            let percent = fs::read_to_string(path.join("capacity"))
                .ok()?
                .trim()
                .parse::<u8>()
                .ok()?;
            let status = fs::read_to_string(path.join("status"))
                .ok()?
                .trim()
                .to_owned();
            Some(Battery {
                percent: percent.min(100),
                status,
            })
        })
}

fn network() -> Option<Network> {
    let routes = fs::read_to_string("/proc/net/route").unwrap_or_default();
    let preferred = routes.lines().skip(1).find_map(|row| {
        let mut fields = row.split_whitespace();
        let name = fields.next()?;
        (fields.next()? == "00000000").then_some(name)
    });
    let text = fs::read_to_string("/proc/net/dev").ok()?;
    let mut interfaces = text.lines().filter_map(|line| {
        let (name, counts) = line.split_once(':')?;
        let name = name.trim();
        if name == "lo" {
            return None;
        }
        let mut counts = counts.split_whitespace();
        let down = counts.next()?.parse::<u64>().ok()?;
        let up = counts.nth(7)?.parse::<u64>().ok()?;
        Some((name, down, up))
    });
    let (name, down, up) = interfaces
        .clone()
        .find(|(name, _, _)| Some(*name) == preferred)
        .or_else(|| {
            interfaces.clone().find(|(name, _, _)| {
                Path::new("/sys/class/net")
                    .join(name)
                    .join("device")
                    .exists()
            })
        })
        .or_else(|| interfaces.next())?;
    let now = Instant::now();
    let before = NETWORK
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .replace((name.to_owned(), now, down, up));
    let rate = before.and_then(|(previous, at, rx, tx)| {
        let elapsed = now.duration_since(at).as_secs_f64();
        if previous != name || elapsed < 0.1 {
            return None;
        }
        Some((
            down.checked_sub(rx)? as f64 / elapsed,
            up.checked_sub(tx)? as f64 / elapsed,
        ))
    });
    Some(Network {
        interface: name.to_owned(),
        down: rate.map(|rate| rate.0),
        up: rate.map(|rate| rate.1),
    })
}

fn gpu(path: &Path) -> Option<Gpu> {
    let device = path.canonicalize().ok()?;
    let driver = device
        .join("driver")
        .read_link()
        .ok()
        .and_then(|path| path.file_name()?.to_str().map(str::to_owned));
    let name = device
        .file_name()
        .and_then(|name| name.to_str())
        .filter(|name| name.contains(':'))
        .and_then(|name| super::platform::linux_command("lspci", &["-s", name, "-mm"]).ok())
        .and_then(|line| line.lines().next()?.split('"').nth(5).map(str::to_owned))
        .filter(|name| !name.is_empty())
        .or_else(|| {
            fs::read_to_string(device.join("product_name"))
                .ok()
                .map(|name| name.trim().to_owned())
        })
        .or(driver)?;
    Some(Gpu { name, device })
}

fn cpu() -> Option<u8> {
    let stat = fs::read_to_string("/proc/stat").ok()?;
    let mut values = stat
        .lines()
        .next()?
        .strip_prefix("cpu ")?
        .split_whitespace()
        .take(8)
        .map(str::parse::<u64>);
    let user = values.next()?.ok()?;
    let nice = values.next()?.ok()?;
    let system = values.next()?.ok()?;
    let idle = values.next()?.ok()? + values.next()?.ok()?;
    let busy = user + nice + system + values.map_while(Result::ok).sum::<u64>();
    let total = idle + busy;
    let previous = CPU
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .replace((busy, total))?;
    let elapsed = total.checked_sub(previous.1)?;
    let active = busy.checked_sub(previous.0)?;
    (elapsed > 0).then(|| ((active * 100 + elapsed / 2) / elapsed).min(100) as u8)
}

fn memory(label: &str, free: &str, meminfo: &str) -> Option<Capacity> {
    let field = |key| {
        meminfo
            .lines()
            .find_map(|line| {
                let (field, value) = line.split_once(':')?;
                if field == key {
                    value.split_whitespace().next()?.parse::<u64>().ok()
                } else {
                    None
                }
            })
            .map(|kilobytes| kilobytes * 1024)
    };
    let total = field(label)?;
    (total > 0).then(|| Capacity {
        used: total.saturating_sub(field(free).unwrap_or(total)),
        total,
    })
}

fn storage() -> Option<Capacity> {
    let mut stat = std::mem::MaybeUninit::<libc::statvfs>::uninit();
    if unsafe { libc::statvfs(c"/".as_ptr(), stat.as_mut_ptr()) } != 0 {
        return None;
    }
    let stat = unsafe { stat.assume_init() };
    Some(Capacity {
        total: stat.f_blocks as u64 * stat.f_frsize as u64,
        used: stat.f_blocks.saturating_sub(stat.f_bfree) as u64 * stat.f_frsize as u64,
    })
}

#[tauri::command]
pub async fn system_overview() -> Result<Overview, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let uptime = fs::read_to_string("/proc/uptime")
            .ok()
            .and_then(|value| {
                value
                    .split_whitespace()
                    .next()?
                    .split('.')
                    .next()?
                    .parse()
                    .ok()
            })
            .unwrap_or_default();
        let meminfo = fs::read_to_string("/proc/meminfo").unwrap_or_default();
        let options = crate::settings::get().overview;
        let mut hardware = HARDWARE.clone();
        if !options.logo {
            hardware.logo = None;
        }
        let gpu_loads = hardware
            .gpus
            .iter()
            .map(|gpu| {
                fs::read_to_string(gpu.device.join("gpu_busy_percent"))
                    .ok()?
                    .trim()
                    .parse::<u8>()
                    .ok()
                    .map(|load| load.min(100))
            })
            .collect();
        Overview {
            hardware,
            uptime,
            cpu_percent: cpu(),
            memory: memory("MemTotal", "MemAvailable", &meminfo),
            swap: memory("SwapTotal", "SwapFree", &meminfo),
            storage: options.storage.then(storage).flatten(),
            gpu_loads,
            temperature: options.temperature.then(temperature).flatten(),
            load: options.load.then(load).flatten(),
            battery: options.battery.then(battery).flatten(),
            network: options.network.then(network).flatten(),
        }
    })
    .await
    .map_err(|error| error.to_string())
}
