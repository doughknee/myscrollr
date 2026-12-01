pub mod hyprland;
pub mod kwin;
pub mod sway;

use std::sync::OnceLock;

/// Which Wayland compositor (if any) is managing the session.
pub enum Compositor {
    Hyprland,
    Sway,
    Kwin(String), // path to qdbus binary
    Fallback,
}

/// Cached compositor result — env vars don't change at runtime.
static COMPOSITOR: OnceLock<Compositor> = OnceLock::new();

/// Detect the running compositor from environment variables.
/// Result is cached on first call since the compositor cannot change
/// during the lifetime of the process.
pub fn detect() -> &'static Compositor {
    COMPOSITOR.get_or_init(detect_inner)
}

fn detect_inner() -> Compositor {
    if std::env::var("HYPRLAND_INSTANCE_SIGNATURE").is_ok() {
        return Compositor::Hyprland;
    }
    if std::env::var("SWAYSOCK").is_ok() {
        return Compositor::Sway;
    }
    if is_kde() {
        if let Some(qdbus) = find_qdbus() {
            return Compositor::Kwin(qdbus);
        }
    }
    Compositor::Fallback
}

/// Check if running under KDE Plasma.
fn is_kde() -> bool {
    std::env::var("XDG_CURRENT_DESKTOP")
        .map(|d| d.to_uppercase().contains("KDE"))
        .unwrap_or(false)
}

/// Find qdbus6 (Plasma 6) or qdbus (Plasma 5) binary.
fn find_qdbus() -> Option<String> {
    for cmd in &["qdbus6", "qdbus"] {
        if std::process::Command::new("which")
            .arg(cmd)
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false)
        {
            return Some(cmd.to_string());
        }
    }
    None
}

/// Resolve a user-private directory for transient KWin scripts (`SEC-2.3`):
/// `$XDG_RUNTIME_DIR/scrollr`, else `$XDG_CACHE_HOME/scrollr`, else
/// `$HOME/.cache/scrollr`, falling back to `temp_dir/scrollr-kwin`.
fn private_kwin_dir() -> std::path::PathBuf {
    if let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|v| !v.is_empty()) {
        return std::path::PathBuf::from(dir).join("scrollr");
    }
    if let Some(dir) = std::env::var_os("XDG_CACHE_HOME").filter(|v| !v.is_empty()) {
        return std::path::PathBuf::from(dir).join("scrollr");
    }
    if let Some(home) = std::env::home_dir() {
        return home.join(".cache").join("scrollr");
    }
    std::env::temp_dir().join("scrollr-kwin")
}

/// RAII guard that removes a transient KWin script file on every exit path.
struct TempScriptFile(std::path::PathBuf);

impl Drop for TempScriptFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// Write a transient KWin script into a `0700` user-private directory using a
/// randomized filename created exclusively (`O_CREAT | O_EXCL`) with `0600`
/// permissions so no local user can pre-create or race-replace `/tmp/*.js`.
fn write_private_kwin_script(
    dir: &std::path::Path,
    script_name: &str,
    script_content: &str,
) -> Result<TempScriptFile, String> {
    use rand::RngCore;
    use std::io::Write;

    std::fs::create_dir_all(dir).map_err(|e| format!("create private script dir: {e}"))?;
    let meta = std::fs::symlink_metadata(dir).map_err(|e| format!("stat private script dir: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_dir() {
        return Err("private script directory is not a real directory".into());
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("chmod private script dir: {e}"))?;
    }

    let safe_prefix: String = script_name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let prefix = if safe_prefix.is_empty() {
        "scrollr".to_string()
    } else {
        safe_prefix
    };

    let mut rand_bytes = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut rand_bytes);
    let suffix: String = rand_bytes.iter().map(|b| format!("{b:02x}")).collect();
    let path = dir.join(format!("{prefix}-{suffix}.js"));

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(&path)
        .map_err(|e| format!("create private temp script: {e}"))?;
    if let Err(e) = file
        .write_all(script_content.as_bytes())
        .and_then(|_| file.flush())
    {
        let _ = std::fs::remove_file(&path);
        return Err(format!("write temp script: {e}"));
    }

    Ok(TempScriptFile(path))
}

/// Load, run, and clean up a one-shot KWin script via D-Bus.
/// Used by both position and pin operations to avoid duplicating
/// the load → run → stop → unload → delete-temp-file boilerplate.
pub fn run_kwin_script(qdbus: &str, script_content: &str, script_name: &str) -> Result<(), String> {
    let dir = private_kwin_dir();
    let tmp = write_private_kwin_script(&dir, script_name, script_content)?;
    let tmp_path = tmp.0.to_str().ok_or("invalid temp path")?;

    // Unload any previous instance (ignore errors — may not exist)
    std::process::Command::new(qdbus)
        .args([
            "org.kde.KWin",
            "/Scripting",
            "org.kde.kwin.Scripting.unloadScript",
            script_name,
        ])
        .output()
        .ok();

    // Load the script → returns a numeric script ID
    let load = std::process::Command::new(qdbus)
        .args([
            "org.kde.KWin",
            "/Scripting",
            "org.kde.kwin.Scripting.loadScript",
            tmp_path,
            script_name,
        ])
        .output()
        .map_err(|e| format!("{qdbus} loadScript failed: {e}"))?;

    let script_id = String::from_utf8_lossy(&load.stdout).trim().to_string();
    if script_id.is_empty() || !load.status.success() {
        let stderr = String::from_utf8_lossy(&load.stderr);
        return Err(format!("loadScript failed: {stderr}"));
    }

    // Run the script
    let run_path = format!("/Scripting/Script{script_id}");
    std::process::Command::new(qdbus)
        .args(["org.kde.KWin", &run_path, "org.kde.kwin.Script.run"])
        .output()
        .map_err(|e| format!("{qdbus} run failed: {e}"))?;

    // Stop and unload — script is one-shot, clean up immediately
    std::process::Command::new(qdbus)
        .args(["org.kde.KWin", &run_path, "org.kde.kwin.Script.stop"])
        .output()
        .ok();

    std::process::Command::new(qdbus)
        .args([
            "org.kde.KWin",
            "/Scripting",
            "org.kde.kwin.Scripting.unloadScript",
            script_name,
        ])
        .output()
        .ok();

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn private_kwin_script_uses_unique_randomized_path_and_cleans_up() {
        let base = std::env::temp_dir().join(format!("scrollr-kwin-test-{}", std::process::id()));
        let first = write_private_kwin_script(&base, "scrollr_pos", "var x = 1;").unwrap();
        let second = write_private_kwin_script(&base, "scrollr_pos", "var x = 2;").unwrap();

        assert_ne!(first.0, second.0);
        assert!(first.0.exists());
        assert_eq!(std::fs::read_to_string(&first.0).unwrap(), "var x = 1;");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(&base).unwrap().permissions().mode() & 0o777;
            let file_mode = std::fs::metadata(&first.0).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

        let first_path = first.0.clone();
        drop(first);
        assert!(!first_path.exists());
        drop(second);
        let _ = std::fs::remove_dir_all(&base);
    }
}
