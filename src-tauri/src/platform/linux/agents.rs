use std::io::{BufRead, BufReader, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::MetadataExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

const LIMIT: u64 = 64 * 1024;

fn socket() -> Option<PathBuf> {
    let dir = std::env::var_os("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(format!("/run/user/{}", unsafe { libc::geteuid() })));
    let metadata = dir.metadata().ok()?;
    (dir.is_absolute()
        && metadata.is_dir()
        && metadata.uid() == unsafe { libc::geteuid() }
        && metadata.mode() & 0o077 == 0)
        .then(|| dir.join("app.quiera.agent.sock"))
}

fn line(stream: &UnixStream) -> Option<String> {
    let mut line = String::new();
    BufReader::new(stream.take(LIMIT))
        .read_line(&mut line)
        .ok()?;
    (line.ends_with('\n') && !line.trim().is_empty()).then(|| line.trim_end().to_owned())
}

fn alive(stream: &UnixStream) -> bool {
    let mut poll = libc::pollfd {
        fd: stream.as_raw_fd(),
        events: libc::POLLRDHUP,
        revents: 0,
    };
    (unsafe { libc::poll(&mut poll, 1, 0) >= 0 })
        && (poll.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLRDHUP | libc::POLLNVAL) == 0)
}

pub fn serve_agent_pipe(
    handler: impl Fn(String, &dyn Fn() -> bool) -> Option<String> + Send + Sync + 'static,
) {
    let Some(path) = socket() else { return };
    let listener = match UnixListener::bind(&path) {
        Ok(listener) => listener,
        Err(error) if error.kind() == std::io::ErrorKind::AddrInUse => {
            if !UnixStream::connect(&path)
                .is_err_and(|error| error.kind() == std::io::ErrorKind::ConnectionRefused)
            {
                return;
            }
            if std::fs::remove_file(&path).is_err() {
                return;
            }
            let Ok(listener) = UnixListener::bind(&path) else {
                return;
            };
            listener
        }
        Err(error) => {
            log::warn!("could not listen for agent events: {error}");
            return;
        }
    };
    let handler = Arc::new(handler);
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            let handler = Arc::clone(&handler);
            std::thread::spawn(move || {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
                if let Some(message) = line(&stream)
                    && let Some(reply) = handler(message, &|| alive(&stream))
                {
                    let _ = writeln!(stream, "{reply}");
                }
            });
        }
    });
}

pub fn send_agent_message(message: &str, reply: bool) -> Option<String> {
    let mut stream = UnixStream::connect(socket()?).ok()?;
    stream
        .set_write_timeout(Some(Duration::from_secs(2)))
        .ok()?;
    writeln!(stream, "{message}").ok()?;
    if reply {
        stream
            .set_read_timeout(Some(Duration::from_secs(3600)))
            .ok()?;
        line(&stream)
    } else {
        None
    }
}
