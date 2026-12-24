//! How long a rebuild of what bots know of people takes. Run by hand, on a folder that `tests/cost.mjs` made.

mod common;

use bk_base::Value;
use bk_memory::people::{rebuild_all_domains, rebuild_all_people_indexes};

#[test]
#[ignore = "a measurement: BOTKINS_COST_DIR=<folder> cargo test --release -p bk-memory --test cost -- --ignored --nocapture"]
fn a_rebuild_is_timed() {
    let dir = std::path::PathBuf::from(std::env::var_os("BOTKINS_COST_DIR").expect("BOTKINS_COST_DIR"));
    let spec: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("world.json")).expect("world.json")).expect("JSON");
    let world = common::World::new(&spec, dir);
    let begun = std::time::Instant::now();
    rebuild_all_people_indexes(&world, None, 1_700_086_400_000).expect("people");
    println!("Rust people: {} ms", begun.elapsed().as_millis());
    let begun = std::time::Instant::now();
    rebuild_all_domains(&world, None).expect("domains");
    println!("Rust domains: {} ms", begun.elapsed().as_millis());
}
