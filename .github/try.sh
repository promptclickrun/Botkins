set -eo pipefail
mkdir -p crates/bk-trust/tests
cat > crates/bk-trust/tests/zz_timing.rs <<'RS'
#[test]
fn how_long_the_store_takes() {
    for turn in ["first", "second"] {
        let started = std::time::Instant::now();
        let found = rustls_native_certs::load_native_certs();
        println!("TIMING {turn} read: {:?}, {} certificates, {} errors", started.elapsed(), found.certs.len(), found.errors.len());
    }
    let started = std::time::Instant::now();
    bk_trust::client().build().expect("a client");
    println!("TIMING first client (with the store): {:?}", started.elapsed());
    let started = std::time::Instant::now();
    bk_trust::client().build().expect("a client");
    println!("TIMING next client: {:?}", started.elapsed());
}
RS
perl -e 'alarm 900; exec @ARGV' cargo test --release -p bk-trust 2>&1 | grep -E "^test |test result|TIMING|error|warning: unused|panicked" 
for n in 1 2 3 4 5; do perl -e 'alarm 120; exec @ARGV' cargo test --release -q -p bk-trust --test zz_timing -- --nocapture 2>&1 | grep TIMING; done
