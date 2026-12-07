//! urls of quiera's custom protocols as the web view loads them: windows
//! web views see custom schemes as `http://<scheme>.localhost`.

pub fn url(scheme: &str, path: &str) -> String {
    if cfg!(windows) {
        format!("http://{scheme}.localhost/{path}")
    } else {
        format!("{scheme}://localhost/{path}")
    }
}
