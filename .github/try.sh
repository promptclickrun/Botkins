set -o pipefail
cargo test --locked -p bk-service --test golden_misc 2>&1 | grep -v -E "^ +(Compiling|Downloaded)" | tail -40 | cut -c1-600
