use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use gtk::gdk;
use gtk::gdk_pixbuf::{Colorspace, Pixbuf};
use gtk::glib::Bytes;
use gtk::prelude::*;

use crate::clipboard::ClipContent;
use crate::shelf::Rgba;

fn image(pixbuf: &Pixbuf) -> Option<Rgba> {
    let width = usize::try_from(pixbuf.width()).ok()?;
    let height = usize::try_from(pixbuf.height()).ok()?;
    if width.checked_mul(height)? > 16_000_000 {
        return None;
    }
    let stride = pixbuf.rowstride() as usize;
    let channels = pixbuf.n_channels() as usize;
    let bytes = pixbuf.read_pixel_bytes();
    let mut pixels = Vec::with_capacity(width * height * 4);
    for y in 0..height {
        let row = bytes.get(y * stride..y * stride + width * channels)?;
        for pixel in row.chunks_exact(channels) {
            pixels.extend_from_slice(&pixel[..3]);
            pixels.push(pixel.get(3).copied().unwrap_or(255));
        }
    }
    Some(Rgba {
        width: width as u32,
        height: height as u32,
        pixels,
    })
}

pub fn start_clipboard_watch(handler: impl Fn(ClipContent) + Send + 'static) {
    let handler = Arc::new(Mutex::new(handler));
    let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    let generation = std::rc::Rc::new(std::cell::Cell::new(0u64));
    let changed = move |clipboard: &gtk::Clipboard| {
        let current = generation.get().wrapping_add(1);
        generation.set(current);
        if !crate::settings::get().clipboard.enabled {
            return;
        }
        let generation = generation.clone();
        let handler = Arc::clone(&handler);
        clipboard.request_contents(&gdk::Atom::intern("TARGETS"), move |clipboard, data| {
            let Some(targets) = data.targets() else {
                return;
            };
            if generation.get() != current
                || targets.iter().any(|target| {
                    let name = target.name().to_ascii_lowercase();
                    name.contains("concealed") || name.contains("password")
                })
            {
                return;
            }
            let generation = generation.clone();
            let handler = Arc::clone(&handler);
            if targets
                .iter()
                .any(|target| target.name().starts_with("image/"))
            {
                clipboard.request_image(move |_, pixbuf| {
                    if generation.get() == current
                        && let Some(content) = pixbuf.and_then(image)
                    {
                        handler.lock().unwrap()(ClipContent::Image(content));
                    }
                });
            } else {
                clipboard.request_text(move |_, text| {
                    if generation.get() == current
                        && let Some(text) = text
                    {
                        handler.lock().unwrap()(ClipContent::Text(text.to_string()));
                    }
                });
            }
        });
    };
    clipboard.connect_local("owner-change", false, move |values| {
        changed(&values[0].get::<gtk::Clipboard>().ok()?);
        None
    });
}

pub fn write_clipboard(content: &ClipContent) -> Result<(), String> {
    let window = super::window::island().ok_or("No island window")?;
    let content = match content {
        ClipContent::Text(text) => ClipContent::Text(text.clone()),
        ClipContent::Image(image) => ClipContent::Image(Rgba {
            width: image.width,
            height: image.height,
            pixels: image.pixels.clone(),
        }),
    };
    let (send, receive) = mpsc::sync_channel(1);
    window
        .run_on_main_thread(move || {
            let clipboard = gtk::Clipboard::get(&gdk::SELECTION_CLIPBOARD);
            match content {
                ClipContent::Text(text) => clipboard.set_text(&text),
                ClipContent::Image(image) => clipboard.set_image(&Pixbuf::from_bytes(
                    &Bytes::from_owned(image.pixels),
                    Colorspace::Rgb,
                    true,
                    8,
                    image.width as i32,
                    image.height as i32,
                    (image.width * 4) as i32,
                )),
            }
            let _ = send.send(());
        })
        .map_err(|error| error.to_string())?;
    receive
        .recv_timeout(Duration::from_secs(2))
        .map_err(|error| error.to_string())
}
