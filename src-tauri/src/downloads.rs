use std::cell::RefCell;
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::rc::Rc;
use std::time::UNIX_EPOCH;

use gio::prelude::*;
use gtk::prelude::*;
use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow, ipc::Channel};
use tauri_plugin_opener::OpenerExt;

#[derive(Serialize)]
pub struct Download {
    name: String,
    bytes: u64,
    modified: u64,
}

fn complete(name: &str) -> bool {
    let suffix = name
        .rsplit_once('.')
        .map(|(_, suffix)| suffix.to_ascii_lowercase());
    !name.starts_with('.')
        && !matches!(
            suffix.as_deref(),
            Some("part" | "crdownload" | "download" | "filepart" | "tmp")
        )
}

#[tauri::command]
pub async fn downloads_list(app: AppHandle) -> Result<Vec<Download>, String> {
    let folder = app
        .path()
        .download_dir()
        .map_err(|error| error.to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        let scan = match fs::read_dir(folder) {
            Ok(scan) => scan,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error.to_string()),
        };
        let mut files = scan
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let name = entry.file_name().into_string().ok()?;
                if !complete(&name) || !entry.file_type().ok()?.is_file() {
                    return None;
                }
                let meta = entry.metadata().ok()?;
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0, |time| time.as_millis() as u64);
                Some(Download {
                    name,
                    bytes: meta.len(),
                    modified,
                })
            })
            .collect::<Vec<_>>();
        let order = |a: &Download, b: &Download| {
            b.modified
                .cmp(&a.modified)
                .then_with(|| a.name.cmp(&b.name))
        };
        const LIMIT: usize = 40;
        if files.len() > LIMIT {
            files.select_nth_unstable_by(LIMIT, order);
            files.truncate(LIMIT);
        }
        files.sort_unstable_by(order);
        Ok(files)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
pub fn downloads_open(app: AppHandle, name: Option<String>, reveal: bool) -> Result<(), String> {
    let folder = app
        .path()
        .download_dir()
        .map_err(|error| error.to_string())?;
    let Some(name) = name else {
        return app
            .opener()
            .open_path(folder.to_string_lossy(), None::<&str>)
            .map_err(|error| error.to_string());
    };
    let path = file(&folder, &name)?;
    if reveal {
        app.opener()
            .reveal_item_in_dir(&path)
            .map_err(|error| error.to_string())
    } else {
        app.opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|error| error.to_string())
    }
}

fn file(folder: &Path, name: &str) -> Result<PathBuf, String> {
    let mut parts = Path::new(name).components();
    if !matches!(parts.next(), Some(Component::Normal(part)) if part == name)
        || parts.next().is_some()
        || !complete(name)
    {
        return Err("Invalid download name".into());
    }
    let path = folder.join(name);
    if !fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_file()) {
        return Err("Download is unavailable".into());
    }
    Ok(path)
}

#[tauri::command]
pub fn downloads_drag(
    window: WebviewWindow,
    name: String,
    finished: Channel<bool>,
) -> Result<(), String> {
    if window.label() != crate::island::LABEL {
        return Err("Drag is only available from the island".into());
    }
    let folder = window
        .app_handle()
        .path()
        .download_dir()
        .map_err(|error| error.to_string())?;
    let path = file(&folder, &name)?;
    let uri = gio::File::for_path(path).uri();
    let target = window.clone();
    window
        .run_on_main_thread(move || {
            let Ok(widget) = target.gtk_window() else {
                let _ = finished.send(false);
                return;
            };
            let targets = gtk::TargetList::new(&[]);
            targets.add_uri_targets(0);
            let data = widget.connect_drag_data_get(move |_, _, selection, _, _| {
                selection.set_uris(&[uri.as_str()]);
            });
            let Some(context) = widget.drag_begin_with_coordinates(
                &targets,
                gtk::gdk::DragAction::COPY,
                1,
                None,
                -1,
                -1,
            ) else {
                widget.disconnect(data);
                let _ = finished.send(false);
                return;
            };
            let handlers = Rc::new(RefCell::new(vec![data]));
            let cleanup = handlers.clone();
            let end = widget.connect_drag_end(move |widget, _| {
                for handler in std::mem::take(&mut *cleanup.borrow_mut()) {
                    widget.disconnect(handler);
                }
                let _ = finished.send(true);
            });
            handlers.borrow_mut().push(end);
            if let Ok(icon) = gtk::gdk_pixbuf::Pixbuf::from_read(std::io::Cursor::new(
                include_bytes!("../icons/32x32.png"),
            )) {
                context.drag_set_icon_pixbuf(&icon, 0, 0);
            }
        })
        .map_err(|error| error.to_string())
}
