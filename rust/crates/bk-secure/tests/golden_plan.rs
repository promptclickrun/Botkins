//! What a secure request is checked against, replayed from the JavaScript (`tests/golden/plan.json`).

mod common;

use bk_base::{Json, Value};
#[cfg(unix)]
use bk_secure::plan::validate_env_exec;
use bk_secure::plan::{clean_submit, describe, parse_target, secure_answer, validate_https_header};
use common::{cases, check, golden, words};

#[test]
fn a_request_is_described_or_refused_in_the_javascripts_words() {
    let file = golden("plan");
    let list = cases(&file, "describes");
    assert!(list.len() >= 40);
    for case in list {
        check(case, words(describe(case.at("args"), case.at("allowLocalHttp").as_bool() == Some(true))));
    }
}

#[test]
fn targets_are_read_the_way_the_javascript_reads_them() {
    let file = golden("plan");
    for case in cases(&file, "targets") {
        let got = parse_target(case.at("target"), case.at("operation").as_str().unwrap_or(""));
        check(case, words(got).map(|map| map.map_or(Value::Null, Value::Object)));
    }
}

#[test]
fn a_submit_step_is_cleaned_or_dropped() {
    let file = golden("plan");
    for case in cases(&file, "submits") {
        check(case, words(clean_submit(case.at("submit"))).map(|map| map.map_or(Value::Null, Value::Object)));
    }
}

#[test]
fn an_answer_is_checked_against_the_fields_it_was_asked_for() {
    let file = golden("plan");
    let list = cases(&file, "answers");
    assert!(list.len() >= 60);
    for case in list {
        check(case, words(secure_answer(case.at("view"), case.at("answer"))));
    }
}

#[test]
fn an_https_header_is_checked_and_its_extras_kept_or_dropped() {
    let file = golden("plan");
    let list = cases(&file, "headers");
    assert!(list.len() >= 40);
    for case in list {
        check(case, words(validate_https_header(case.at("input"))).map(|header| header.to_value()));
    }
}

#[cfg(unix)]
mod programs {
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::{Path, PathBuf};

    use sha2::{Digest, Sha256};

    use super::*;

    pub struct Tree {
        pub dir: PathBuf,
        pub elsewhere: PathBuf,
        _keep: (tempfile::TempDir, tempfile::TempDir),
    }

    fn script(at: &Path, name: &str, body: &str, mode: u32) {
        std::fs::write(at.join(name), body).expect("a file");
        std::fs::set_permissions(at.join(name), std::fs::Permissions::from_mode(mode)).expect("a mode");
    }

    /// The programs `tests/generate.mjs` made, with the same bytes.
    pub fn tree() -> Tree {
        let (one, two) = (tempfile::tempdir().expect("a folder"), tempfile::tempdir().expect("a folder"));
        let (dir, elsewhere) = (std::fs::canonicalize(one.path()).expect("a path"), std::fs::canonicalize(two.path()).expect("a path"));
        for (name, body, mode) in [
            ("tool", "#!/bin/sh\necho tool\n", 0o755),
            ("git", "#!/bin/sh\necho git\n", 0o755),
            ("sh", "#!/bin/sh\necho sh\n", 0o755),
            ("bash", "#!/bin/sh\necho bash\n", 0o755),
            ("plain", "not executable\n", 0o644),
            ("other", "#!/bin/sh\necho other\n", 0o755),
        ] {
            script(&dir, name, body, mode);
        }
        symlink(dir.join("tool"), dir.join("link")).expect("a link");
        script(&elsewhere, "tool", "#!/bin/sh\necho elsewhere\n", 0o755);
        Tree { dir, elsewhere, _keep: (one, two) }
    }

    fn sha(path: &Path) -> String {
        Sha256::digest(std::fs::read(path).expect("a file")).iter().map(|byte| format!("{byte:02x}")).collect()
    }

    impl Tree {
        pub fn fill(&self, text: &str) -> String {
            let upper = sha(&self.dir.join("tool")).to_uppercase();
            let lower = sha(&self.dir.join("tool"));
            let dir = self.dir.to_string_lossy();
            text.replace("@real", &dir)
                .replace("@dir", &dir)
                .replace("@elsewhere", &self.elsewhere.to_string_lossy())
                .replace("@SHA:tool", &upper)
                .replace("@sha:tool", &lower)
        }

        pub fn unfill(&self, text: &str) -> String {
            text.replace(&sha(&self.dir.join("tool")), "@sha:tool")
                .replace(&sha(&self.elsewhere.join("tool")), "@sha:elsewhere")
                .replace(&*self.dir.to_string_lossy(), "@dir")
                .replace(&*self.elsewhere.to_string_lossy(), "@elsewhere")
        }

        pub fn fill_value(&self, value: &Value) -> Value {
            match value {
                Value::String(text) => Value::String(self.fill(text)),
                Value::Array(items) => Value::Array(items.iter().map(|item| self.fill_value(item)).collect()),
                Value::Object(map) => Value::Object(map.iter().map(|(key, item)| (key.clone(), self.fill_value(item))).collect()),
                other => other.clone(),
            }
        }
    }

    #[test]
    fn a_command_for_a_secret_is_resolved_verified_and_limited() {
        let file = golden("plan");
        let list = cases(&file, "execs");
        assert!(list.len() >= 45);
        let tree = tree();
        let dirs = vec![tree.dir.to_string_lossy().into_owned()];
        for case in list {
            let input = tree.fill_value(case.at("input"));
            let got = words(validate_env_exec(&input, Some(&dirs))).map(|spec| spec.to_value());
            let got = got.map(|value| serde_json::from_str::<Value>(&tree.unfill(&value.to_string())).expect("json")).map_err(|error| tree.unfill(&error));
            check(case, got);
        }
    }
}
