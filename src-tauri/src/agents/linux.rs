use std::collections::{BTreeSet, HashMap};
use std::fs::{File, read_dir, read_link, read_to_string};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use tauri::AppHandle;

use super::{
    KEEP_DONE, Session, State, codex_hooks_path, codex_status, file_name, now_ms, publish,
};

static LIVE: LazyLock<Mutex<Vec<Session>>> = LazyLock::new(Mutex::default);
const TAIL: u64 = 2 * 1024 * 1024;

struct Reading {
    size: u64,
    modified: Option<SystemTime>,
    session: Session,
}

fn opened(root: &Path) -> BTreeSet<PathBuf> {
    let uid = unsafe { libc::geteuid() };
    read_dir("/proc")
        .into_iter()
        .flatten()
        .flatten()
        .filter(|entry| {
            entry
                .file_name()
                .to_str()
                .is_some_and(|pid| pid.parse::<u32>().is_ok())
                && entry.metadata().is_ok_and(|metadata| metadata.uid() == uid)
                && read_to_string(entry.path().join("comm"))
                    .is_ok_and(|name| name.trim_end() == "codex")
        })
        .flat_map(|entry| {
            read_dir(entry.path().join("fd"))
                .into_iter()
                .flatten()
                .flatten()
        })
        .filter_map(|fd| read_link(fd.path()).ok())
        .filter(|path| path.starts_with(root) && path.extension().is_some_and(|ext| ext == "jsonl"))
        .collect()
}

fn time(record: &Value) -> Option<u64> {
    let time = chrono::DateTime::parse_from_rfc3339(record.get("timestamp")?.as_str()?).ok()?;
    time.timestamp_millis().try_into().ok()
}

fn read(file: &mut File, size: u64, previous: Option<&Session>) -> Option<Session> {
    let head = if previous.is_none() {
        let mut line = Vec::new();
        BufReader::new((&mut *file).take(256 * 1024))
            .read_until(b'\n', &mut line)
            .ok()?;
        let head: Value = serde_json::from_slice(&line).ok()?;
        if head["type"] != "session_meta" {
            return None;
        }
        Some(head)
    } else {
        None
    };
    let mut tail = Vec::new();
    file.seek(SeekFrom::Start(size.saturating_sub(TAIL))).ok()?;
    file.take(TAIL).read_to_end(&mut tail).ok()?;
    let status = tail.rsplit(|byte| *byte == b'\n').find_map(|line| {
        let line = std::str::from_utf8(line).ok()?;
        if !["task_started", "task_complete", "turn_aborted"]
            .iter()
            .any(|kind| line.contains(kind))
        {
            return None;
        }
        let record: Value = serde_json::from_str(line).ok()?;
        if record["type"] != "event_msg" {
            return None;
        }
        let state = match record["payload"]["type"].as_str()? {
            "task_started" => State::Working,
            "task_complete" | "turn_aborted" => State::Done,
            _ => return None,
        };
        Some((state, time(&record)?))
    });
    let mut session = if let Some(previous) = previous {
        previous.clone()
    } else {
        let head = head?;
        let info = head.get("payload")?;
        let id = info
            .get("id")
            .or_else(|| info.get("session_id"))?
            .as_str()?;
        let cwd = info.get("cwd")?.as_str()?;
        let project = file_name(cwd);
        let created = time(&head).unwrap_or_else(now_ms);
        let window = crate::platform::agent_window(&project).map(|id| id as i64);
        Session {
            id: id.into(),
            agent: "codex".into(),
            project,
            state: State::Ready,
            tool: None,
            target: None,
            since: created,
            request: None,
            can_focus: window.is_some(),
            recent: Vec::new(),
            created,
            context: None,
            window,
            cwd: cwd.into(),
            updated: created,
            tool_running: false,
        }
    };
    if let Some((state, since)) = status
        && since >= session.since
    {
        session.state = state;
        session.since = since;
        session.updated = since;
    }
    Some(session)
}

pub(super) fn include(sessions: &mut Vec<Session>) {
    let live = LIVE.lock().unwrap_or_else(|error| error.into_inner());
    for session in live.iter() {
        if let Some(known) = sessions.iter_mut().find(|known| known.id == session.id) {
            if known.updated < session.updated && known.request.is_none() {
                known.state = session.state;
                known.since = session.since;
                known.tool = None;
                known.target = None;
            }
        } else {
            sessions.push(session.clone());
        }
    }
}

pub(super) fn watch(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let mut cache = HashMap::<PathBuf, Reading>::new();
        loop {
            let paths = if codex_status(&app) == "on" {
                codex_hooks_path(&app)
                    .and_then(|path| path.parent()?.join("sessions").canonicalize().ok())
                    .map(|root| opened(&root))
                    .unwrap_or_default()
            } else {
                BTreeSet::new()
            };
            cache.retain(|path, _| paths.contains(path));
            for path in paths {
                let Ok(mut file) = File::open(&path) else {
                    continue;
                };
                let Ok(metadata) = file.metadata() else {
                    continue;
                };
                let size = metadata.len();
                let modified = metadata.modified().ok();
                let previous = cache.get(&path);
                if previous.is_some_and(|value| value.size == size && value.modified == modified) {
                    continue;
                }
                if let Some(session) = read(&mut file, size, previous.map(|value| &value.session)) {
                    cache.insert(
                        path,
                        Reading {
                            size,
                            modified,
                            session,
                        },
                    );
                }
            }
            let now = now_ms();
            let mut list: Vec<_> = cache
                .values()
                .map(|value| &value.session)
                .filter(|session| {
                    session.state == State::Working
                        || now.saturating_sub(session.since) <= KEEP_DONE.as_millis() as u64
                })
                .cloned()
                .collect();
            list.sort_by(|a, b| a.created.cmp(&b.created).then_with(|| a.id.cmp(&b.id)));
            list.dedup_by(|a, b| a.id == b.id);
            let changed = {
                let mut live = LIVE.lock().unwrap_or_else(|error| error.into_inner());
                if *live == list {
                    false
                } else {
                    *live = list;
                    true
                }
            };
            if changed {
                publish(&app);
            }
            std::thread::sleep(Duration::from_secs(4));
        }
    });
}
