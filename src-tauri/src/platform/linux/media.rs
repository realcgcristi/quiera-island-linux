use std::cell::Cell;
use std::collections::{BTreeMap, HashMap};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use gio::glib::Variant;
use gio::glib::variant::ToVariant;
use gio::prelude::*;
use gtk::gdk_pixbuf::{PixbufLoader, prelude::PixbufLoaderExt};

use crate::media::{Artwork, MediaSnapshot, MediaSource};
use crate::platform::{MediaCommand, MediaControl, RepeatMode};

type Properties = HashMap<String, Variant>;

const PREFIX: &str = "org.mpris.MediaPlayer2.";
const PATH: &str = "/org/mpris/MediaPlayer2";
const PLAYER: &str = "org.mpris.MediaPlayer2.Player";
const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
const DBUS: &str = "org.freedesktop.DBus";
const DBUS_PATH: &str = "/org/freedesktop/DBus";
const MAX_ART: u64 = 8 * 1024 * 1024;

struct Player {
    name: String,
    id: u32,
    properties: Properties,
}

impl Player {
    fn playing(&self) -> bool {
        value::<String>(&self.properties, "PlaybackStatus").as_deref() == Some("Playing")
    }

    fn track(&self) -> Option<gio::glib::variant::ObjectPath> {
        value(
            &value::<Properties>(&self.properties, "Metadata")?,
            "mpris:trackid",
        )
    }
}

fn call(
    bus: &gio::DBusConnection,
    name: &str,
    path: &str,
    interface: &str,
    method: &str,
    args: Option<&Variant>,
) -> Option<Variant> {
    bus.call_sync(
        Some(name),
        path,
        interface,
        method,
        args,
        None,
        gio::DBusCallFlags::NO_AUTO_START,
        400,
        gio::Cancellable::NONE,
    )
    .ok()
}

fn players(bus: &gio::DBusConnection) -> Option<Vec<Player>> {
    let (mut names,) = call(
        bus,
        DBUS,
        DBUS_PATH,
        DBUS,
        "ListNames",
        None,
    )?
    .get::<(Vec<String>,)>()?;
    names.retain(|name| name.starts_with(PREFIX));
    names.sort();
    Some(
        names
            .into_iter()
            .filter_map(|name| {
                let properties = properties(bus, &name)?;
                let mut hash = DefaultHasher::new();
                name.hash(&mut hash);
                Some(Player {
                    name,
                    id: hash.finish() as u32,
                    properties,
                })
            })
            .collect(),
    )
}

fn properties(bus: &gio::DBusConnection, name: &str) -> Option<Properties> {
    call(
        bus,
        name,
        PATH,
        PROPERTIES,
        "GetAll",
        Some(&(PLAYER,).to_variant()),
    )?
    .get::<(Properties,)>()
    .map(|(properties,)| properties)
}

fn value<T: gio::glib::variant::FromVariant>(properties: &Properties, key: &str) -> Option<T> {
    properties.get(key)?.get()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn position(bus: &gio::DBusConnection, player: &Player) -> Option<(u64, u64)> {
    let before = now();
    let result = call(
        bus,
        &player.name,
        PATH,
        PROPERTIES,
        "Get",
        Some(&(PLAYER, "Position").to_variant()),
    )?;
    let after = now();
    let micros = result.get::<(Variant,)>()?.0.get::<i64>();
    Some((millis(micros)?, before + after.saturating_sub(before) / 2))
}

fn millis(value: Option<i64>) -> Option<u64> {
    Some(u64::try_from(value?).ok()? / 1_000)
}

fn snapshot(player: &Player, players: &[Player]) -> (MediaSnapshot, String) {
    let props = &player.properties;
    let metadata = value::<Properties>(props, "Metadata").unwrap_or_default();
    let playing = player.playing();
    let repeat = match value::<String>(props, "LoopStatus").as_deref() {
        Some("None") => Some(RepeatMode::None),
        Some("Track") => Some(RepeatMode::Track),
        Some("Playlist") => Some(RepeatMode::List),
        _ => None,
    };
    let shuffle = value(props, "Shuffle");
    let can = |key| value::<bool>(props, key).unwrap_or_default();
    let app = player.name.strip_prefix(PREFIX).unwrap_or(&player.name);
    let app = app.split('.').next().unwrap_or(app);
    let sources = players
        .iter()
        .map(|player| MediaSource {
            id: player.id,
            playing: player.playing(),
        })
        .collect();
    (
        MediaSnapshot {
            app_id: app.to_owned(),
            title: value(&metadata, "xesam:title").unwrap_or_default(),
            artist: value::<Vec<String>>(&metadata, "xesam:artist")
                .unwrap_or_default()
                .join(", "),
            album: value(&metadata, "xesam:album").unwrap_or_default(),
            playing,
            position_ms: millis(value(props, "Position")),
            duration_ms: millis(value(&metadata, "mpris:length")).filter(|length| *length > 0),
            rate: value::<f64>(props, "Rate").filter(|rate| rate.is_finite() && *rate > 0.0),
            seek_revision: None,
            position_at_ms: now(),
            can_seek: can("CanSeek"),
            can_previous: can("CanGoPrevious"),
            can_next: can("CanGoNext"),
            can_play_pause: if playing {
                can("CanPause")
            } else {
                can("CanPlay")
            },
            shuffle,
            repeat,
            can_shuffle: can("CanControl") && shuffle.is_some(),
            can_repeat: can("CanControl") && repeat.is_some(),
            artwork: None,
            sources,
            source: player.id,
        },
        value(&metadata, "mpris:artUrl").unwrap_or_default(),
    )
}

fn command(bus: &gio::DBusConnection, player: &Player, command: MediaCommand) -> bool {
    let (method, args) = match command {
        MediaCommand::PlayPause => ("PlayPause", None),
        MediaCommand::Next => ("Next", None),
        MediaCommand::Previous => ("Previous", None),
        MediaCommand::Seek(ms) => {
            let target = i64::try_from(ms.saturating_mul(1_000)).unwrap_or(i64::MAX);
            if let Some(track) = player.track()
                && call(
                    bus,
                    &player.name,
                    PATH,
                    PLAYER,
                    "SetPosition",
                    Some(&(track, target).to_variant()),
                )
                .is_some()
            {
                return true;
            }
            let Some((current, _)) = position(bus, player) else {
                return false;
            };
            let current = i64::try_from(current.saturating_mul(1_000)).unwrap_or(i64::MAX);
            ("Seek", Some((target - current,).to_variant()))
        }
        MediaCommand::SetShuffle(shuffle) => {
            return call(
                bus,
                &player.name,
                PATH,
                PROPERTIES,
                "Set",
                Some(&(PLAYER, "Shuffle", shuffle.to_variant()).to_variant()),
            )
            .is_some();
        }
        MediaCommand::SetRepeat(repeat) => {
            let repeat = match repeat {
                RepeatMode::None => "None",
                RepeatMode::Track => "Track",
                RepeatMode::List => "Playlist",
            };
            return call(
                bus,
                &player.name,
                PATH,
                PROPERTIES,
                "Set",
                Some(&(PLAYER, "LoopStatus", repeat.to_variant()).to_variant()),
            )
            .is_some();
        }
        MediaCommand::Select(_) => return false,
    };
    call(bus, &player.name, PATH, PLAYER, method, args.as_ref()).is_some()
}

#[derive(Default)]
struct Timeline {
    seek: Option<(u64, u64)>,
    zero: Option<u64>,
    reported: Option<(u64, u64)>,
    revision: u32,
}

impl Timeline {
    fn sample(
        &mut self,
        next: &mut MediaSnapshot,
        previous: Option<&MediaSnapshot>,
        sample: Option<(u64, u64)>,
    ) {
        next.seek_revision = Some(self.revision);
        let unchanged = sample.is_some_and(|(position, at)| {
            if self.reported.is_some_and(|(last, _)| last == position) {
                true
            } else {
                self.reported = Some((position, at));
                false
            }
        });
        let Some(previous) = previous.filter(|previous| previous.position_ms.is_some()) else {
            if let Some((position, at)) = sample {
                next.position_ms = Some(position);
                next.position_at_ms = at;
            }
            return;
        };
        let at = sample.map_or(next.position_at_ms, |(_, at)| at);
        let elapsed = at.saturating_sub(previous.position_at_ms);
        let last = previous.position_ms.unwrap_or_default();
        let advance = if previous.playing {
            (elapsed as f64 * previous.rate.unwrap_or(1.0)) as u64
        } else {
            0
        };
        let expected = last
            .saturating_add(advance)
            .min(next.duration_ms.unwrap_or(u64::MAX));
        let hold = |next: &mut MediaSnapshot| {
            if next.playing == previous.playing && next.rate == previous.rate {
                next.position_ms = previous.position_ms;
                next.position_at_ms = previous.position_at_ms;
            } else {
                next.position_ms = Some(expected);
                next.position_at_ms = at;
            }
        };

        let mut sought = false;
        if let Some((target, issued)) = self.seek {
            let age = at.saturating_sub(issued);
            let traveled = if next.playing {
                (age as f64 * next.rate.unwrap_or(1.0)) as u64
            } else {
                0
            };
            let landed = sample.is_some_and(|(position, _)| {
                position >= target.saturating_sub(75)
                    && position <= target.saturating_add(traveled).saturating_add(75)
            });
            if !landed && age < 900 {
                next.position_ms = Some(if previous.seek_revision != next.seek_revision {
                    target
                } else {
                    expected
                });
                next.position_at_ms = at;
                return;
            }
            self.seek = None;
            sought = landed;
        }

        let Some((position, _)) = sample else {
            hold(next);
            return;
        };

        if position == 0 && last > 1000 && !sought {
            let since = *self.zero.get_or_insert(at);
            if at.saturating_sub(since) < 700 {
                hold(next);
                return;
            }
        } else {
            self.zero = None;
        }

        if !sought && unchanged && (next.playing || previous.playing) {
            if next.playing != previous.playing {
                self.reported = Some((position, at));
            } else if self
                .reported
                .is_some_and(|(_, since)| at.saturating_sub(since) > 1400)
            {
                next.rate = Some(0.0);
            }
            hold(next);
            return;
        }

        if !sought
            && next.playing == previous.playing
            && next.rate == previous.rate
            && position.abs_diff(expected) <= 80
        {
            hold(next);
        } else {
            next.position_ms = Some(position);
            next.position_at_ms = at;
        }
    }
}

enum Update {
    Command(MediaCommand),
    Refresh,
    Artwork,
}

struct Bus {
    connection: gio::DBusConnection,
    subscriptions: Vec<gio::SignalSubscriptionId>,
}

impl Bus {
    fn connect(send: &mpsc::Sender<Update>, queued: &Arc<AtomicBool>) -> Option<Self> {
        let connection = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()?;
        let subscriptions = [
            (
                Some(DBUS),
                DBUS,
                "NameOwnerChanged",
                DBUS_PATH,
                Some("org.mpris.MediaPlayer2"),
                gio::DBusSignalFlags::MATCH_ARG0_NAMESPACE,
            ),
            (
                None,
                PROPERTIES,
                "PropertiesChanged",
                PATH,
                Some(PLAYER),
                gio::DBusSignalFlags::NONE,
            ),
            (None, PLAYER, "Seeked", PATH, None, gio::DBusSignalFlags::NONE),
        ]
        .into_iter()
        .map(|(sender, interface, signal, path, arg, flags)| {
            let send = send.clone();
            let queued = Arc::clone(queued);
            connection.signal_subscribe(
                sender,
                Some(interface),
                Some(signal),
                Some(path),
                arg,
                flags,
                move |_, _, _, _, _, _| {
                    if !queued.swap(true, Ordering::Relaxed) {
                        let _ = send.send(Update::Refresh);
                    }
                },
            )
        })
        .collect();
        Some(Self {
            connection,
            subscriptions,
        })
    }
}

impl Drop for Bus {
    fn drop(&mut self) {
        for id in self.subscriptions.drain(..) {
            self.connection.signal_unsubscribe(id);
        }
    }
}

fn cover(url: &str) -> Option<Artwork> {
    let mut bytes = Vec::new();
    if url.starts_with("file://") {
        let path = gio::File::for_uri(url).path()?;
        if !Path::new(&path).is_file() {
            return None;
        }
        std::fs::File::open(path)
            .ok()?
            .take(MAX_ART + 1)
            .read_to_end(&mut bytes)
            .ok()?;
    } else if url.starts_with("https://") || url.starts_with("http://") {
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(3)))
            .build()
            .into();
        agent
            .get(url)
            .call()
            .ok()?
            .body_mut()
            .as_reader()
            .take(MAX_ART + 1)
            .read_to_end(&mut bytes)
            .ok()?;
    }
    if bytes.len() as u64 > MAX_ART {
        return None;
    }
    let mime = if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        "image/png"
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        "image/jpeg"
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        "image/webp"
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        "image/gif"
    } else {
        return None;
    };
    if matches!(mime, "image/jpeg" | "image/png")
        && (mime == "image/jpeg" || !bytes.windows(4).any(|chunk| chunk == b"acTL"))
        && let Some(scaled) = thumbnail(&bytes, mime)
    {
        return Some(Artwork {
            bytes: scaled,
            mime: "image/png".into(),
        });
    }
    Some(Artwork {
        bytes,
        mime: mime.into(),
    })
}

fn thumbnail(bytes: &[u8], mime: &str) -> Option<Vec<u8>> {
    const SIZE: i32 = 256;
    let scaled = std::rc::Rc::new(Cell::new(false));
    let resize = scaled.clone();
    let loader = PixbufLoader::with_mime_type(mime).ok()?;
    loader.connect_size_prepared(move |loader, width, height| {
        let edge = width.max(height);
        if edge > SIZE && width > 0 && height > 0 {
            let fit = |side| ((i64::from(side) * i64::from(SIZE)) / i64::from(edge)).max(1) as i32;
            loader.set_size(fit(width), fit(height));
            resize.set(true);
        }
    });
    let written = loader.write(bytes);
    let closed = loader.close();
    written.ok()?;
    closed.ok()?;
    scaled.get().then(|| loader.pixbuf()?.save_to_bufferv("png", &[]).ok())?
}

pub fn start_media(
    on_update: impl Fn(Option<MediaSnapshot>) + Send + 'static,
) -> Option<MediaControl> {
    let (send, receive) = mpsc::channel();
    let updates = send.clone();
    std::thread::Builder::new()
        .name("quiera-mpris".into())
        .spawn(move || {
            let mut bus = None;
            let mut selected = None;
            let mut previous: Option<MediaSnapshot> = None;
            let (fetch, requests) = mpsc::channel::<String>();
            let (results, done) = mpsc::channel();
            let art_ready = updates.clone();
            std::thread::spawn(move || {
                while let Ok(mut url) = requests.recv() {
                    for next in requests.try_iter() {
                        url = next;
                    }
                    let art = cover(&url).map(Arc::new);
                    if results.send((url, art)).is_err() {
                        break;
                    }
                    let _ = art_ready.send(Update::Artwork);
                }
            });
            let mut cache = BTreeMap::new();
            let mut pending = String::new();
            let mut action = None;
            let mut scanned: Option<Instant> = None;
            let mut known = None;
            let mut track = None;
            let mut timeline = Timeline::default();
            let queued = Arc::new(AtomicBool::new(false));
            loop {
                if bus
                    .as_ref()
                    .is_none_or(|bus: &Bus| bus.connection.is_closed())
                {
                    bus = Bus::connect(&updates, &queued);
                    known = None;
                    scanned = None;
                }
                let connection = bus.as_ref().map(|bus| &bus.connection);
                let mut state = None;
                if let Some(connection) = connection
                    && scanned.is_none_or(|at| at.elapsed() >= Duration::from_secs(2))
                {
                    if let Some(current) = players(connection) {
                        known = Some(current);
                        scanned = Some(Instant::now());
                    }
                }
                if let Some(connection) = connection
                    && let Some(players) = &mut known
                {
                    if let Some(MediaCommand::Select(id)) = action {
                        selected = Some(id);
                    }
                    let chosen =
                        selected.and_then(|id| players.iter().position(|player| player.id == id));
                    if chosen.is_none() {
                        selected = None;
                    }
                    if let Some(index) = chosen
                        .or_else(|| players.iter().position(Player::playing))
                        .or_else(|| (!players.is_empty()).then_some(0))
                    {
                        let player = &mut players[index];
                        let before = player.track();
                        let acted =
                            action.is_some_and(|action| command(connection, player, action));
                        if acted {
                            if let Some(fresh) = properties(connection, &player.name) {
                                player.properties = fresh;
                            }
                        }
                        let player = &players[index];
                        let (mut snapshot, url) = snapshot(player, players);
                        let key = (player.id, player.track());
                        let previous = previous.as_ref().filter(|previous| {
                            track.as_ref() == Some(&key)
                                && previous.title == snapshot.title
                                && previous.artist == snapshot.artist
                                && previous.album == snapshot.album
                        });
                        if previous.is_none() {
                            timeline = Timeline::default();
                        }
                        if acted
                            && before == key.1
                            && let Some(MediaCommand::Seek(target)) = action
                        {
                            timeline.seek = Some((target, now()));
                            timeline.revision = timeline.revision.wrapping_add(1);
                        }
                        track = Some(key);
                        timeline.sample(&mut snapshot, previous, position(connection, player));
                        if let Some(previous) = previous
                            && snapshot.position_ms.is_none()
                            && previous.position_ms.is_none()
                        {
                            snapshot.position_at_ms = previous.position_at_ms;
                        }
                        for (url, art) in done.try_iter() {
                            if cache.len() >= 8 {
                                cache.clear();
                            }
                            cache.insert(url, art);
                        }
                        if let Some(art) = cache.get(&url) {
                            snapshot.artwork = art.clone();
                        } else if !url.is_empty() && url != pending {
                            pending.clone_from(&url);
                            let _ = fetch.send(url);
                        }
                        state = Some(snapshot);
                    }
                }
                if state.is_none() {
                    track = None;
                }
                if state != previous {
                    previous.clone_from(&state);
                    on_update(state);
                }
                let interval = if action.is_some() || timeline.seek.is_some() {
                    80
                } else if previous.as_ref().is_some_and(|snapshot| snapshot.playing) {
                    240
                } else {
                    700
                };
                action = match receive.recv_timeout(Duration::from_millis(interval)) {
                    Ok(Update::Command(command)) => Some(command),
                    Ok(Update::Refresh) => {
                        queued.store(false, Ordering::Relaxed);
                        scanned = None;
                        None
                    }
                    Ok(Update::Artwork) | Err(mpsc::RecvTimeoutError::Timeout) => None,
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                };
            }
        })
        .ok()?;
    Some(MediaControl::new(move |command| {
        let _ = send.send(Update::Command(command));
    }))
}

pub(crate) fn local_lyrics(source: u32, title: &str, artist: &str) -> Option<String> {
    let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()?;
    let player = players(&bus)?
        .into_iter()
        .find(|player| player.id == source)?;
    let metadata = value::<Properties>(&player.properties, "Metadata")?;
    if value::<String>(&metadata, "xesam:title")?.as_str() != title
        || value::<Vec<String>>(&metadata, "xesam:artist")
            .unwrap_or_default()
            .join(", ")
            != artist
    {
        return None;
    }
    const LIMIT: u64 = 256 * 1024;
    if let Some(text) = value::<String>(&metadata, "xesam:asText")
        && text.len() as u64 <= LIMIT
        && text
            .lines()
            .any(|line| line.starts_with('[') && line.contains(':'))
    {
        return Some(text);
    }
    let url = value::<String>(&metadata, "xesam:url")?;
    if !url.starts_with("file://") {
        return None;
    }
    let path = gio::File::for_uri(&url).path()?;
    ["ttml", "lrc"].into_iter().find_map(|extension| {
        let path = path.with_extension(extension);
        if !path.is_file() {
            return None;
        }
        let mut text = String::new();
        std::fs::File::open(path)
            .ok()?
            .take(LIMIT + 1)
            .read_to_string(&mut text)
            .ok()?;
        (text.len() as u64 <= LIMIT && !text.trim().is_empty()).then_some(text)
    })
}
