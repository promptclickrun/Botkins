//! `zip.mjs` and `link/skill-import.mjs` against what Node (and its `yauzl`) answer.

mod common;

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use bk_base::{Json, Result, Value, js, json};
use bk_plugins::skill_import::{SkillFolders, upload_skill};
use bk_plugins::util::{cmp_utf16, sha256_hex};
use bk_plugins::zip::{ZipArchive, ZipFileEntry, ZipTime, zip};
use common::{expand_deep, golden, same, shrink};

const WHEN: ZipTime = ZipTime { year: 2024, month: 5, day: 17, hour: 13, minute: 45, second: 30 };

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// The files of a recipe: texts written out, `{ each }` as many files, `{ base64 }` as bytes.
fn materialize(files: &Value) -> Vec<ZipFileEntry> {
    let mut out = Vec::new();
    for file in expand_deep(files).as_array().unwrap() {
        if let Some(each) = file.get("each") {
            for i in 0..each.at("count").as_u64().unwrap() {
                out.push(entry(&each.text("path").unwrap().replace("{i}", &i.to_string()), each.text("data").unwrap().as_bytes().to_vec(), Some(WHEN)));
            }
        } else {
            let data = match file.at("data") {
                Value::String(text) => text.clone().into_bytes(),
                other => base64::engine::general_purpose::STANDARD.decode(other.text("base64").unwrap()).unwrap(),
            };
            out.push(entry(file.text("path").unwrap(), data, Some(WHEN)));
        }
    }
    out
}

fn entry(path: &str, data: Vec<u8>, time: Option<ZipTime>) -> ZipFileEntry {
    ZipFileEntry { path: path.to_owned(), data, time }
}

/// What `tests/gen/zipping.mjs` keeps of the folders handed over: where, which files, whether runnable.
struct Hold;

fn tree(folder: &Path, out: &mut Vec<(String, Value)>) {
    let mut pending = vec![folder.to_path_buf()];
    while let Some(at) = pending.pop() {
        for item in std::fs::read_dir(&at).unwrap() {
            let path = item.unwrap().path();
            if path.is_dir() {
                pending.push(path);
                continue;
            }
            let data = std::fs::read(&path).unwrap();
            #[cfg(unix)]
            let runnable = {
                use std::os::unix::fs::PermissionsExt as _;
                std::fs::metadata(&path).unwrap().permissions().mode() & 0o111 != 0
            };
            #[cfg(not(unix))]
            let runnable = false;
            let relative = path.strip_prefix(folder).unwrap().to_string_lossy().replace('\\', "/");
            let kept = if data.len() > 300 {
                json!({ "path": relative, "x": runnable, "n": data.len(), "sha": sha256_hex(&data) })
            } else {
                json!({ "path": relative, "x": runnable, "data": b64(&data) })
            };
            out.push((relative, kept));
        }
    }
}

impl SkillFolders for Hold {
    fn import_skill_folders(
        &self,
        folders: &[PathBuf],
        replace: &[String],
        enable: bool,
        standalone: &HashSet<PathBuf>,
        bots: Option<&Value>,
    ) -> Result<Value> {
        let root = folders[0].parent().unwrap().parent().unwrap().to_path_buf();
        let at = |folder: &Path| folder.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/");
        let mut kept = Vec::new();
        for folder in folders {
            let mut files = Vec::new();
            tree(folder, &mut files);
            files.sort_by(|a, b| cmp_utf16(&a.0, &b.0));
            kept.push(json!({ "at": at(folder), "files": files.into_iter().map(|(_, file)| file).collect::<Vec<_>>() }));
        }
        let mut alone: Vec<String> = standalone.iter().map(|folder| at(folder)).collect();
        alone.sort();
        Ok(json!({ "folders": kept, "replace": replace, "enable": enable, "standalone": alone, "bots": bots.cloned().unwrap_or(Value::Null) }))
    }
}

/// What the Mac recorded, as it can be here: Windows has no modes, so no file that was written there is a program by one.
fn as_here(expected: &Value) -> Value {
    if cfg!(unix) {
        return expected.clone();
    }
    serde_json::from_str(&js::stringify(expected).replace("\"x\":true", "\"x\":false")).unwrap()
}

fn upload(args: Option<&Value>) -> Value {
    match upload_skill(&Hold, args) {
        Ok(value) => json!({ "ok": shrink(value) }),
        Err(error) => json!({ "error": error.message() }),
    }
}

fn archive_bytes(case: &Value) -> Vec<u8> {
    match case.text("b64") {
        Some(data) => base64::engine::general_purpose::STANDARD.decode(data).unwrap(),
        None => zip(&materialize(case.at("files"))).unwrap(),
    }
}

#[test]
fn archives_are_unpacked_and_refused_as_node_does() {
    let golden = golden("skill-import");
    for case in golden.list("archives") {
        let name = case.text("name").unwrap();
        let args = json!({ "filename": "bundle.zip", "data": b64(&archive_bytes(case)) });
        same(&format!("archive {name}"), &upload(Some(&args)), &as_here(case.at("out")));
    }
}

#[test]
fn archives_under_other_names_and_with_replacements() {
    let golden = golden("skill-import");
    let archives = golden.list("archives");
    for case in golden.list("named") {
        let name = case.text("name").unwrap();
        let source = archives.iter().find(|item| item.text("name") == Some(name)).unwrap();
        let args = json!({ "filename": case.at("filename"), "data": b64(&archive_bytes(source)), "replace": ["old-one"], "bots": ["b1", "b2"] });
        same(&format!("archive {name} as {}", js::stringify(case.at("filename"))), &upload(Some(&args)), &as_here(case.at("out")));
    }
}

#[test]
fn uploads_are_checked_as_node_checks_them() {
    let golden = golden("skill-import");
    for case in golden.list("uploads") {
        let args = case.get("args").map(expand_deep);
        same(&format!("upload {}", case.text("what").unwrap()), &upload(args.as_ref()), &as_here(case.at("out")));
    }
}

#[test]
fn what_the_writer_writes_the_reader_reads() {
    let golden = golden("zip-writer");
    for case in golden.list("cases") {
        let files: Vec<ZipFileEntry> = expand_deep(case.at("files"))
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                let time = file.list("time");
                let time = ZipTime {
                    year: time[0].as_i64().unwrap() as i32,
                    month: time[1].as_u64().unwrap() as u32,
                    day: time[2].as_u64().unwrap() as u32,
                    hour: time[3].as_u64().unwrap() as u32,
                    minute: time[4].as_u64().unwrap() as u32,
                    second: time[5].as_u64().unwrap() as u32,
                };
                let data = match file.at("data") {
                    Value::String(text) => text.clone().into_bytes(),
                    other => base64::engine::general_purpose::STANDARD.decode(other.text("base64").unwrap()).unwrap(),
                };
                entry(file.text("path").unwrap(), data, Some(time))
            })
            .collect();
        let out = match zip(&files) {
            Err(error) => json!({ "error": error.message() }),
            Ok(bytes) => {
                let mut archive = ZipArchive::open(&bytes).unwrap();
                let mut read = Vec::new();
                while let Some(item) = archive.next_entry().unwrap() {
                    let data = archive.read(&item).unwrap();
                    let kept = if data.len() > 300 { json!({ "n": data.len(), "sha": sha256_hex(&data) }) } else { json!({ "base64": b64(&data) }) };
                    read.push(json!({
                        "name": item.file_name, "size": item.uncompressed_size, "method": item.compression_method, "attrs": item.external_file_attributes,
                        "flags": item.general_purpose_bit_flag, "crc": item.crc32, "date": item.last_mod_file_date, "time": item.last_mod_file_time, "data": kept
                    }));
                }
                json!({ "ok": read })
            }
        };
        same(&format!("writer {}", js::stringify(case.at("files"))), &out, case.at("out"));
    }
}
