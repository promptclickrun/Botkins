fn main() {
    // A build script runs on the build machine. Select the target, including for cross builds.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("macos") {
        return;
    }
    println!("cargo::rerun-if-changed=src/calendar.m");
    cc::Build::new().file("src/calendar.m").flag("-fobjc-arc").flag("-fblocks").compile("bk_calendar");
    println!("cargo::rustc-link-lib=objc");
    println!("cargo::rustc-link-lib=framework=Foundation");
    println!("cargo::rustc-link-lib=framework=EventKit");
}
