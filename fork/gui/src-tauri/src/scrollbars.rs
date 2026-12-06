//! Classic scrollbars in the window's web view.
//!
//! With GTK's overlay scrollbars, WebKitGTK 2.54 kept redrawing the transcript's scrollbar on every frame after the
//! transcript had scrolled itself to the end of a reply, until the next key or click: 11 to 31 % of a core and 3 to
//! 14 % of the GPU for a window doing nothing, growing with each reply. With
//! `GTK_OVERLAY_SCROLLING=0` the scrollbar is a classic one and the idle window uses 0.2 to 0.5 % of a core and no
//! GPU. The variable is set for the window only: its engines, and what the agent starts from them, do not get it.

use std::sync::atomic::{AtomicBool, Ordering};

const VAR: &str = "GTK_OVERLAY_SCROLLING";

static SET: AtomicBool = AtomicBool::new(false);

/// Whether to set the variable, from the environment (`var`): not when the user chose a value, even empty.
pub fn wanted(var: impl Fn(&str) -> Option<String>) -> bool {
    var(VAR).is_none()
}

/// Sets `GTK_OVERLAY_SCROLLING=0` when `wanted`; called first in `main`, before GTK starts and before any thread.
pub fn apply() {
    if wanted(|name| std::env::var(name).ok()) {
        std::env::set_var(VAR, "0");
        SET.store(true, Ordering::Relaxed);
    }
}

/// The variables this module set, which programs started by the window must not get.
pub fn ours() -> Vec<String> {
    if SET.load(Ordering::Relaxed) {
        vec![VAR.to_string()]
    } else {
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn set_unless_the_user_chose() {
        assert!(wanted(|_| None));
        assert!(!wanted(|name| (name == VAR).then(|| "1".to_string())), "the user's overlay scrollbars");
        assert!(!wanted(|name| (name == VAR).then(String::new)), "an empty value is a choice too");
    }
}
