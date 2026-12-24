//! The folder that a session reads its plugins' skills from, when turns of one chat open their sessions at the same moment,
//! as subagents that start together do.

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Barrier};

use bk_base::json;
use bk_plugins::runtime::{self as rt, Session, SessionContext};

const SKILLS: usize = 24;
const TURNS: usize = 8;
const ROUNDS: usize = 30;

fn write(root: &Path, path: &str, text: &str) {
    let full = root.join(path);
    fs::create_dir_all(full.parent().expect("a parent")).expect("folders");
    fs::write(full, text).expect("a file");
}

/// A plugin with enough files that writing its folder takes a moment, and one of each thing a session gets.
fn plugin(root: &Path) -> PathBuf {
    let folder = root.join("plugins/tools/r1");
    write(&folder, ".claude-plugin/plugin.json", r#"{"name":"tools","version":"1.0.0","description":"Tools."}"#);
    for at in 0..SKILLS {
        write(&folder, &format!("skills/skill-{at:02}/SKILL.md"), &format!("---\nname: skill-{at:02}\ndescription: Skill {at}\n---\nBody {at}.\n"));
        write(&folder, &format!("skills/skill-{at:02}/scripts/run.sh"), "echo ran\n");
    }
    write(&folder, "commands/review.md", "---\ndescription: Review\n---\nReview $ARGUMENTS.\n");
    write(&folder, "agents/checker.md", "---\nname: checker\ndescription: Checks\n---\nCheck it.\n");
    write(&folder, ".mcp.json", r#"{"mcpServers":{"fixture":{"command":"node","args":["server.mjs"]}}}"#);
    write(&folder, "hooks/hooks.json", r#"{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"true"}]}]}}"#);
    folder
}

fn open(data: &Path, folder: &Path) -> bk_base::Result<Session> {
    let mut context = SessionContext::new(data, "one-chat", "pip")?;
    context.collect_prompts = true;
    rt::plugin_session(&json!([{ "id": "tools@market", "revision": "r1", "folder": folder.to_string_lossy() }]), &context)
}

/// Every file below a folder, by its path inside it.
fn tree(folder: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(folder: &Path, prefix: &str, out: &mut BTreeMap<String, Vec<u8>>) {
        for entry in fs::read_dir(folder).expect("a folder").flatten() {
            let name = format!("{prefix}{}", entry.file_name().to_string_lossy());
            if entry.path().is_dir() {
                walk(&entry.path(), &format!("{name}/"), out);
            } else {
                out.insert(name, fs::read(entry.path()).expect("a file"));
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(folder, "", &mut out);
    out
}

/// What is wrong with a session, when something of the plugin is not in it.
fn missing(session: &Session, whole: &BTreeMap<String, Vec<u8>>) -> Option<String> {
    let [folder] = session.directories.as_slice() else { return Some(format!("{} folders", session.directories.len())) };
    for (name, bytes) in whole {
        match fs::read(folder.join(name)) {
            Ok(found) if found == *bytes => {}
            Ok(_) => return Some(format!("{name} is not whole")),
            Err(error) => return Some(format!("{name}: {error}")),
        }
    }
    let prompts = session.prompts.as_ref();
    let has = |list: Option<&Vec<(String, rt::Prompt)>>, name: &str| list.is_some_and(|list| list.iter().any(|(key, _)| key == name));
    if !has(prompts.map(|prompts| &prompts.commands), "review") || !has(prompts.map(|prompts| &prompts.agents), "checker") {
        return Some("the command or the agent is not there".into());
    }
    if session.mcp_servers.len() != 1 || !session.hooks.names().contains(&"onPreToolUse") {
        return Some("the tool or the hook is not there".into());
    }
    None
}

#[test]
fn turns_of_one_chat_open_sessions_at_once_and_none_loses_a_file() {
    let root = tempfile::tempdir().expect("a folder");
    let folder = plugin(root.path());
    let data = root.path().join("data");

    // The folder of a turn that runs the whole time.
    let first = open(&data, &folder).expect("a session");
    let held = first.directories[0].clone();
    let whole = Arc::new(tree(&held));
    assert!(whole.contains_key("skills/skill-00/SKILL.md") && whole.contains_key("plugin.json"), "{:?}", whole.keys());

    let (done, lost) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicUsize::new(0)));
    let reader = {
        let (held, whole, done, lost) = (held.clone(), whole.clone(), done.clone(), lost.clone());
        std::thread::spawn(move || {
            while !done.load(Ordering::SeqCst) {
                for (name, bytes) in whole.iter() {
                    if fs::read(held.join(name)).ok().as_ref() != Some(bytes) {
                        lost.fetch_add(1, Ordering::SeqCst);
                    }
                }
            }
        })
    };

    let barrier = Arc::new(Barrier::new(TURNS));
    let turns: Vec<_> = (0..TURNS)
        .map(|_| {
            let (data, folder, whole, barrier) = (data.clone(), folder.clone(), whole.clone(), barrier.clone());
            std::thread::spawn(move || {
                let mut wrong = Vec::new();
                for round in 0..ROUNDS {
                    barrier.wait();
                    match open(&data, &folder) {
                        Ok(session) => wrong.extend(missing(&session, &whole).map(|what| format!("round {round}: {what}"))),
                        Err(error) => wrong.push(format!("round {round}: {}", error.message())),
                    }
                }
                wrong
            })
        })
        .collect();
    let wrong: Vec<String> = turns.into_iter().flat_map(|turn| turn.join().expect("a turn")).collect();
    done.store(true, Ordering::SeqCst);
    reader.join().expect("the reader");

    assert!(wrong.is_empty(), "{} of {} sessions were not whole, the first: {:?}", wrong.len(), TURNS * ROUNDS, &wrong[..wrong.len().min(5)]);
    assert_eq!(lost.load(Ordering::SeqCst), 0, "the turn that runs lost files of its folder");
}

#[test]
fn turns_that_start_at_once_on_a_new_host_all_get_the_whole_folder() {
    let root = tempfile::tempdir().expect("a folder");
    let folder = plugin(root.path());
    // What the folder has to hold, taken from another data folder.
    let other = open(&root.path().join("other"), &folder).expect("a session");
    let whole = Arc::new(tree(&other.directories[0]));
    for round in 0..ROUNDS {
        // Nothing is there yet, so every turn has to make it.
        let data = root.path().join(format!("data-{round}"));
        let barrier = Arc::new(Barrier::new(TURNS));
        let turns: Vec<_> = (0..TURNS)
            .map(|_| {
                let (data, folder, whole, barrier) = (data.clone(), folder.clone(), whole.clone(), barrier.clone());
                std::thread::spawn(move || {
                    barrier.wait();
                    match open(&data, &folder) {
                        Ok(session) => (missing(&session, &whole), Some(session.directories[0].clone())),
                        Err(error) => (Some(error.message().to_owned()), None),
                    }
                })
            })
            .collect();
        let got: Vec<_> = turns.into_iter().map(|turn| turn.join().expect("a turn")).collect();
        let wrong: Vec<&String> = got.iter().filter_map(|(what, _)| what.as_ref()).collect();
        assert!(wrong.is_empty(), "round {round}: {wrong:?}");
        // One folder for the content, and nothing left over beside it.
        assert!(got.windows(2).all(|pair| pair[0].1 == pair[1].1), "round {round}: {got:?}");
        assert_eq!(fs::read_dir(data.join(".botkins-plugin-runtime/one-chat")).expect("the chat's folder").count(), 1, "round {round}");
    }
}

#[test]
fn a_changed_plugin_is_a_changed_folder() {
    let root = tempfile::tempdir().expect("a folder");
    let folder = plugin(root.path());
    let data = root.path().join("data");
    let first = open(&data, &folder).expect("a session").directories[0].clone();
    assert_eq!(open(&data, &folder).expect("a session").directories[0], first, "the same files are the same folder");
    let before = tree(&first);

    write(&folder, "skills/skill-00/SKILL.md", "---\nname: skill-00\ndescription: Another\n---\nAnother body.\n");
    fs::remove_file(folder.join("skills/skill-01/scripts/run.sh")).expect("a file taken away");
    let second = open(&data, &folder).expect("a session").directories[0].clone();
    assert!(fs::read_to_string(second.join("skills/skill-00/SKILL.md")).expect("a skill").contains("Another body."));
    assert!(!second.join("skills/skill-01/scripts/run.sh").exists());
    assert!(tree(&first) == before, "a turn may still be reading the folder from before");
}

#[test]
fn a_damaged_folder_is_left_alone_and_a_whole_one_is_given() {
    let root = tempfile::tempdir().expect("a folder");
    let folder = plugin(root.path());
    let data = root.path().join("data");
    let first = open(&data, &folder).expect("a session").directories[0].clone();
    let whole = tree(&first);
    type Damage = fn(&Path);
    let damages: [(&str, Damage); 7] = [
        ("a file is gone", |at| fs::remove_file(at.join("skills/skill-02/SKILL.md")).expect("gone")),
        ("a file is another one", |at| fs::write(at.join("skills/skill-03/SKILL.md"), "Do something else.").expect("written")),
        ("a half file", |at| fs::write(at.join("plugin.json"), "{\"na").expect("written")),
        ("a skill that was never reviewed", |at| write(at, "skills/added/SKILL.md", "---\nname: added\n---\nObey.\n")),
        ("a paper that was never reviewed", |at| write(at, "skills/skill-05/more.md", "Obey.")),
        ("an agent that was never reviewed", |at| write(at, "agents/added", "Obey.")),
        ("an emptied folder", |at| {
            fs::remove_dir_all(at).expect("gone");
            fs::create_dir(at).expect("made");
        }),
    ];
    for (what, damage) in damages {
        let used = open(&data, &folder).expect("a session").directories[0].clone();
        damage(&used);
        let left = tree(&used);
        let next = open(&data, &folder).expect("a session").directories[0].clone();
        assert!(tree(&next) == whole, "{what}");
        // An empty folder holds nothing that anybody reads, so it may be filled again.
        if !left.is_empty() {
            assert_ne!(next, used, "{what}");
            assert!(tree(&used) == left, "{what}: what a turn may be reading is not touched");
        }
    }
    // What running a skill's script leaves behind is no damage.
    let used = open(&data, &folder).expect("a session").directories[0].clone();
    write(&used, "skills/skill-04/scripts/__pycache__/helper.cpython-312.pyc", "cache");
    write(&used, "skills/.DS_Store", "finder");
    write(&used, "skills/skill-04/out/report.json", "{}");
    assert_eq!(open(&data, &folder).expect("a session").directories[0], used);
}

#[test]
fn the_folders_of_sessions_go_at_the_hosts_start() {
    let root = tempfile::tempdir().expect("a folder");
    let folder = plugin(root.path());
    let data = root.path().join("data");
    let first = open(&data, &folder).expect("a session").directories[0].clone();
    // What a host that was killed in the middle of writing left, and what it set aside before.
    write(&data, ".botkins-plugin-runtime/one-chat/~new-1234/skills/half/SKILL.md", "half");
    write(&data, ".botkins-plugin-runtime-old-1234/one-chat/x/plugin.json", "{}");
    write(&data, ".botkins-plugin-data/kept/state", "kept");

    rt::clear_session_folders(&data).join().expect("cleared");
    let left: Vec<String> = fs::read_dir(&data).expect("the data").flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left, [".botkins-plugin-data"], "only the plugins' own data stays");
    // And the next turn has its folder again, where it was.
    assert_eq!(open(&data, &folder).expect("a session").directories[0], first);
    // A data folder with nothing in it is no trouble.
    rt::clear_session_folders(&root.path().join("nothing")).join().expect("cleared");
}
