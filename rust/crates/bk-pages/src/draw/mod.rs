//! Draws a document in WebKit at each view and says what went wrong in it.

mod mac;
mod process;
mod webkit;

use bk_base::{Json as _, Result, Value, json};

use crate::engine::{self, Engine};

/// One box to draw the page in.
#[derive(Clone, Debug, Default)]
pub struct View {
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// Room above the page's start, under an app's floating controls.
    pub top: u32,
    /// Pixels per point of the picture.
    pub scale: f64,
    /// CSS selectors to tap in order, for a second picture of the page after they changed it.
    pub tap: Vec<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Shot {
    pub label: String,
    pub width: u32,
    pub height: u32,
    /// A JPEG of the box as the page loaded.
    pub picture: Vec<u8>,
    /// And after the taps.
    pub after: Option<Vec<u8>>,
    pub errors: Vec<String>,
    /// Wider than `width`: the page scrolls sideways.
    pub page_width: u32,
    pub page_height: u32,
    /// Pictures that didn't load.
    pub broken: u32,
}

/// Runs before anything of the page's: keeps its errors and what the sandbox refused.
const COLLECTOR: &str = r#"<script>(()=>{const seen=window.__botkinsErrors=[];const keep=(t)=>{if(seen.length<20)seen.push(String(t).slice(0,300))};addEventListener("error",(e)=>keep(e.message||((e.target&&e.target.tagName)||"A resource")+" didn't load"),true);addEventListener("unhandledrejection",(e)=>keep(e.reason&&e.reason.message||e.reason));addEventListener("securitypolicyviolation",(e)=>keep("The sandbox refused "+e.violatedDirective+" "+e.blockedURI));const log=console.error.bind(console);console.error=(...a)=>{keep(a.join(" "));log(...a)}})()</script>"#;

/// What is asked of a drawn page.
const METRICS: &str = r#"(()=>{const d=document.documentElement;return JSON.stringify({errors:window.__botkinsErrors||[],width:d.scrollWidth,height:d.scrollHeight,broken:[...document.images].filter((i)=>i.complete&&!i.naturalWidth).length})})()"#;

/// Taps what the selector finds, and says whether it found anything.
fn tap_script(selector: &str) -> String {
    format!(r#"(()=>{{try{{const at=document.querySelector({});if(!at)return "none";at.click();return "ok"}}catch(e){{return "none"}}}})()"#, json!(selector))
}

/// The document of one view: the collector and the room on top go in right after the doctype.
fn prepared(document: &str, top: u32) -> String {
    let style = if top > 0 { format!("<style>html{{padding-top:{top}px}}</style>") } else { String::new() };
    let start = if document.get(..15).is_some_and(|head| head.eq_ignore_ascii_case("<!doctype html>")) { 15 } else { 0 };
    format!("{}{COLLECTOR}{style}{}", &document[..start], &document[start..])
}

fn measured(shot: &mut Shot, answer: &str) {
    let answer: Value = serde_json::from_str(answer).unwrap_or(Value::Null);
    let whole = |key: &str| answer.whole(key).and_then(|n| u32::try_from(n).ok()).unwrap_or(0);
    (shot.page_width, shot.page_height, shot.broken) = (whole("width"), whole("height"), whole("broken"));
    for error in answer.list("errors").iter().filter_map(Value::as_str) {
        if !shot.errors.iter().any(|known| known == error) {
            shot.errors.push(error.to_owned());
        }
    }
}

pub async fn draw(engine: &Engine, document: &str, views: &[View]) -> Result<Vec<Shot>> {
    match engine {
        Engine::System => mac::draw(document, views).await,
        Engine::Downloaded(dir) => webkit::draw(&engine::launcher(dir), document, views).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_collector_runs_first_and_the_doctype_stays_first() {
        let page = prepared("<!doctype html><p>x</p>", 40);
        assert!(page.starts_with("<!doctype html><script>(()=>{const seen"));
        assert!(page.ends_with("<style>html{padding-top:40px}</style><p>x</p>"));
        assert!(prepared("<p>é</p>", 0).starts_with("<script>"));
    }

    #[test]
    fn a_pages_answer_is_read_without_repeating_an_error() {
        let mut shot = Shot { errors: vec!["boom".into()], ..Shot::default() };
        measured(&mut shot, r#"{"errors":["boom","late"],"width":420,"height":900,"broken":1}"#);
        assert_eq!((shot.page_width, shot.page_height, shot.broken, shot.errors.len()), (420, 900, 1, 2));
    }

    /// Draws with the WebKit of this computer, downloading it first. Run by hand or by a release's check:
    /// `cargo test -p bk-pages -- --ignored`.
    #[tokio::test]
    #[ignore = "downloads WebKit"]
    async fn webkit_draws_a_page_and_keeps_it_off_the_network() {
        let data = std::env::var_os("BOTKINS_PAGES_TEST_DIR").map(std::path::PathBuf::from);
        let temporary = tempfile::tempdir().unwrap();
        let pages = crate::Pages::new(data.as_deref().unwrap_or(temporary.path()));
        let document = "<!doctype html><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><style>body{margin:0;background:#2040ff}</style><h1 id=\"h\">one</h1><img src=\"https://example.com/x.png\"><button onclick=\"h.textContent='two';fetch('https://example.com/').catch(()=>{});location.href='https://example.com/'\">go</button><script>console.error('said')</script>";
        let views = [
            View { label: "phone".into(), width: 393, height: 700, top: 50, scale: 1.0, tap: vec!["button".into(), "#none".into()] },
            View { label: "wide".into(), width: 900, height: 600, scale: 1.5, ..View::default() },
        ];
        let shots = pages.draw(document, &views, true).await.unwrap().unwrap();
        assert_eq!(shots.len(), 2);
        for shot in &shots {
            println!("{}: {}x{} broken {} errors {:?} ({} bytes)", shot.label, shot.page_width, shot.page_height, shot.broken, shot.errors, shot.picture.len());
            assert!(shot.picture.starts_with(&[0xff, 0xd8]), "a JPEG");
            assert!(shot.page_width <= shot.width);
            assert_eq!(shot.broken, 1, "the outside picture is refused");
            assert!(shot.errors.iter().any(|error| error.contains("said")));
        }
        assert!(shots[0].after.as_ref().is_some_and(|after| after != &shots[0].picture), "the tap changed the page");
        assert!(shots[0].errors.iter().any(|error| error.contains("#none")));
        if let Some(dir) = std::env::var_os("BOTKINS_PAGES_TEST_OUT") {
            let dir = std::path::PathBuf::from(dir);
            std::fs::create_dir_all(&dir).unwrap();
            for shot in &shots {
                std::fs::write(dir.join(format!("{}.jpg", shot.label)), &shot.picture).unwrap();
                if let Some(after) = &shot.after {
                    std::fs::write(dir.join(format!("{}-after.jpg", shot.label)), after).unwrap();
                }
            }
        }
    }
}
