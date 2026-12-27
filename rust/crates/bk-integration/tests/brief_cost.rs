//! What a task's brief costs while the board holds the state. It is alone in this binary: it counts what is asked of memory.
#![cfg(feature = "workspace")]

use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    sync::Arc,
};

use bk_base::{Value, json};
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_integration::board::{self, Bindings};
use bk_projects::{browse::Folders, prs::PullRequests};
use bk_state::Docs;
use tokio_util::sync::CancellationToken;

thread_local! {
    static ASKED: Cell<usize> = const { Cell::new(0) };
}

/// The system's memory, and how many bytes this thread asked it for.
struct Counting;

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ASKED.try_with(|asked| asked.set(asked.get() + layout.size()));
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
}

#[global_allocator]
static MEMORY: Counting = Counting;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_brief_does_not_copy_the_board() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    let mut registry = Registry::default();
    let installed = board::install(
        &ws,
        &mut registry,
        Bindings {
            others: Default::default(),
            links: Default::default(),
            ports: Default::default(),
            folders: Folders::new(dir.path().to_owned(), "linux", Some(Vec::new())),
            pull_requests: PullRequests::new(None, Some(Vec::new())),
            approve: Arc::new(|_, _, _, _, _| panic!("unexpected workflow approval")),
            router_ready: |_| false,
        },
    );
    ws.set_registry(registry);
    // Four megabytes of tasks.
    let body = "x".repeat(2000);
    ws.write().docs_mut(Docs::Tasks).extend((0..2000).map(|at| json!({"id": format!("t{at}"), "title": "Old", "body": body, "status": "done"})));
    ws.store().flush().await.unwrap();
    let task: Value = json!({"id": "t0", "title": "Old"});
    let state = ws.read();
    let before = ASKED.get();
    let brief = installed.tasks.links.notes.brief(&state, &task, None);
    let asked = ASKED.get() - before;
    assert_eq!(brief, "");
    assert!(asked < 1_000_000, "{asked} bytes were asked for while the state was held");
}
