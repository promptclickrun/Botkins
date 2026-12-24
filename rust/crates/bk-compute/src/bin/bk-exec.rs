//! The program the engine's shell runs through. See `bk_compute::helper`.

fn main() {
    bk_base::os::node_environment();
    let helper = bk_compute::Helper::new(std::env::current_exe().unwrap_or_else(|_| "bk-exec".into()), Vec::new());
    std::process::exit(bk_compute::helper::main(helper, std::env::args().skip(1).collect()));
}
