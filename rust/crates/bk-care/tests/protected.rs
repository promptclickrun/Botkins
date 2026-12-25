//! Which turns a prune must leave alone is asked while everyone waits, of every turn there is: it looks at them and copies none.

mod common;

use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
    collections::HashSet,
};

use bk_care::prune::{NoKeeps, protected_run_ids, run_from_json};
use bk_state::{Chat, Doc};
use common::World;
use serde_json::{Value, json};

thread_local! {
    /// How many bytes this thread has asked for.
    static ASKED: Cell<usize> = const { Cell::new(0) };
}

struct Counting;

// SAFETY: all of it is done by the system's allocator.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ASKED.try_with(|asked| asked.set(asked.get() + layout.size()));
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, at: *mut u8, layout: Layout) {
        unsafe { System.dealloc(at, layout) }
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

#[tokio::test]
async fn who_is_protected_is_found_without_a_copy_of_any_card() {
    const TURNS: usize = 100;
    const LARGE: usize = 100_000;
    let world = World::new();
    {
        let mut state = world.ws.write();
        for at in 0..TURNS {
            // Every tenth turn shows a widget that was changed, and the others a page.
            let widget = if at % 10 == 3 { json!({"revision": 2}) } else { Value::Null };
            state.add_run(run_from_json(json!({
                "id": format!("r{at}"), "chatId": format!("c{}", at % 2), "time": at + 1, "status": "Done",
                "cards": [{"id": "a", "html": "x".repeat(LARGE)}, {"id": "b", "widget": widget}],
            })));
        }
        let Value::Object(chat) = json!({"id": "c0", "botId": "pip", "childWork": [{"id": "w", "runId": "r6", "said": "x".repeat(LARGE)}]}) else {
            unreachable!()
        };
        state.push_chat(Chat::from_map(chat));
    }
    let state = world.ws.read();
    let before = ASKED.get();
    let protected = protected_run_ids(&world.ws, &state, &NoKeeps).ids;
    let asked = ASKED.get() - before;
    let widgets = (0..TURNS).filter(|at| at % 10 == 3).map(|at| format!("r{at}"));
    // The newest of each chat, and the one that helper work refers to.
    let expected: HashSet<String> = widgets.chain(["r98", "r99", "r6"].map(str::to_owned)).collect();
    assert_eq!(protected, expected);
    assert!(asked < LARGE, "{asked} bytes were copied while everyone waits");
}
