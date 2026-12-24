cargo test -p bk-service --test certificates 2>&1 | tail -30
echo LOCKDIFF-BEGIN; git diff Cargo.lock; echo LOCKDIFF-END
