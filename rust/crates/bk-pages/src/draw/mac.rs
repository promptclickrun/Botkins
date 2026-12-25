//! The Mac's own WebKit, through the script `page.js`: nothing to download.

use std::path::Path;
use std::time::Duration;

use bk_base::{Error, Json as _, Result, Value, js, json, refuse};
use tokio::process::Command;

use super::{METRICS, Shot, View, measured, prepared, tap_script};

const SCRIPT: &str = include_str!("page.js");
const TIME: Duration = Duration::from_secs(120);

pub(super) async fn draw(document: &str, views: &[View]) -> Result<Vec<Shot>> {
    let folder = std::env::temp_dir().join(format!("botkins-page-{}", bk_base::uuid()));
    std::fs::create_dir_all(&folder).map_err(|error| Error::system(error.to_string()))?;
    let result = run(&folder, document, views).await;
    let _ = std::fs::remove_dir_all(&folder);
    result
}

async fn run(folder: &Path, document: &str, views: &[View]) -> Result<Vec<Shot>> {
    let io = |error: std::io::Error| Error::system(error.to_string());
    let mut jobs = Vec::new();
    for (at, view) in views.iter().enumerate() {
        let page = folder.join(format!("{at}.html"));
        std::fs::write(&page, prepared(document, view.top)).map_err(io)?;
        let taps: Vec<Value> = view.tap.iter().map(|selector| json!({"selector": selector, "script": tap_script(selector)})).collect();
        jobs.push(json!({
            "document": page, "width": view.width, "height": view.height, "scale": view.scale, "taps": taps,
            "out": folder.join(format!("{at}.jpg")), "after": folder.join(format!("{at}-after.jpg")),
        }));
    }
    let script = folder.join("page.js");
    let job = folder.join("job.json");
    std::fs::write(&script, SCRIPT).map_err(io)?;
    std::fs::write(&job, js::stringify(&json!({"views": jobs, "metrics": METRICS}))).map_err(io)?;
    let mut command = Command::new("/usr/bin/osascript");
    command.args(["-l", "JavaScript"]).arg(&script).arg(&job).kill_on_drop(true);
    let Ok(done) = tokio::time::timeout(TIME, command.output()).await else { refuse!("The page took too long to draw.") };
    let done = done.map_err(io)?;
    if !done.status.success() {
        refuse!("The Mac's WebKit couldn't draw the page: {}", String::from_utf8_lossy(&done.stderr).trim());
    }
    let answers: Value = serde_json::from_slice(&done.stdout).unwrap_or(Value::Null);
    let mut shots = Vec::new();
    for (at, view) in views.iter().enumerate() {
        let answer = answers.get(at).unwrap_or(&Value::Null);
        let mut shot = Shot { label: view.label.clone(), width: view.width, height: view.height, ..Shot::default() };
        measured(&mut shot, answer.text("metrics").unwrap_or(""));
        shot.picture = std::fs::read(folder.join(format!("{at}.jpg"))).map_err(io)?;
        if let Some(after) = answer.text("after") {
            measured(&mut shot, after);
            shot.after = Some(std::fs::read(folder.join(format!("{at}-after.jpg"))).map_err(io)?);
        }
        for selector in answer.list("missed").iter().filter_map(Value::as_str) {
            shot.errors.push(format!("Nothing on the page matches {selector}, so it wasn't tapped."));
        }
        shots.push(shot);
    }
    Ok(shots)
}
