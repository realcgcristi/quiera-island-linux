#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // started by an ai agent's hook: pass its event on and exit, without
    // starting the app.
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some(quiera_lib::AGENT_EVENT_ARG) => {
            quiera_lib::run_agent_hook(&args.next().unwrap_or_default());
            return;
        }
        Some(quiera_lib::AGENT_STATUS_ARG) => {
            quiera_lib::run_agent_status(&args.next().unwrap_or_default());
            return;
        }
        _ => {}
    }
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("DISPLAY").is_none_or(|display| display.is_empty()) {
            eprintln!("Quiera needs an X11 or XWayland display");
            std::process::exit(1);
        }
        gtk::gdk::set_allowed_backends("x11");
    }
    quiera_lib::run()
}
