pub mod auth;
pub mod diagnostics;
pub mod open_external;
pub mod sse;
pub mod system_info;
pub mod updates;
pub mod uptime;
pub mod recovery;
pub mod window;

#[cfg(target_os = "windows")]
pub mod appbar_win;

#[cfg(target_os = "windows")]
pub mod gpu_win;
