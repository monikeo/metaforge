//! When the app may look for updates by itself. Everything else about updates needs an installed app: tests/desktop-update.cjs.

use metaforge_desktop::update::is_due;

const DAY: u64 = 24 * 60 * 60;
const NOW: u64 = 1_800_000_000;

#[test]
fn asks_once_a_day() {
    assert!(is_due(0, NOW), "the first start");
    assert!(!is_due(NOW, NOW));
    assert!(!is_due(NOW - DAY + 1, NOW));
    assert!(is_due(NOW - DAY, NOW));
}
#[test]
fn a_wrong_clock_does_not_stop_the_search_for_years() {
    assert!(is_due(NOW + 1, NOW));
    assert!(is_due(u64::MAX, NOW));
}
