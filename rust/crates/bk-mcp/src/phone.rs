//! A paired phone signing in to a server through its own browser.
//!
//! Follows `desktop/desktop/phone-signin.mjs`. The computer starts the sign-in and gives the phone the page to open;
//! the phone's browser comes back to the app's own address and hands it to the computer, which exchanges the code with
//! the redirect address registered with the OAuth server and the PKCE verifier it made for this one sign-in.
//! Tokens never pass through the phone.

use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::Duration,
};

use bk_base::{Error, Result, Value, json, refuse};
use futures_util::{
    FutureExt,
    future::{BoxFuture, Shared},
};
use parking_lot::Mutex;
use tokio::sync::oneshot;

use crate::{
    integrations::SignInOptions,
    oauth::{OpenInfo, Opener},
};

/// The phone app's return address for a tool's sign-in (its "botkins" scheme).
pub const PHONE_REDIRECT: &str = "botkins://mcp-auth";
/// The relay the HTTPS bounce address is on.
pub const DEFAULT_RELAY_URL: &str = "https://relay.botkins.app";
const PHONE_PATIENCE: Duration = Duration::from_secs(10 * 60);
/// How long one request of the phone waits for a sign-in with a code before it says it is still open.
pub const CODE_WAIT: Duration = Duration::from_secs(25);

/// The HTTPS bounce address registered as the OAuth redirect_uri.
pub fn oauth_redirect() -> String {
    format!("{DEFAULT_RELAY_URL}/mcp-auth")
}

/// What signs a server in: stored servers, or a plugin's.
pub trait SignIns: Send + Sync {
    fn sign_in(&self, id: &str, how: SignInOptions) -> BoxFuture<'static, Result<Value>>;
    fn answer(&self, id: &str, address: &str) -> Result<()>;
    fn cancel(&self, id: &str);
    fn sign_out(&self, id: &str) -> BoxFuture<'static, Result<()>>;
    /// The name of the server whose sign-in is open, if one is.
    fn open_name(&self, _id: &str) -> Option<String> {
        None
    }
}

type Running = Shared<BoxFuture<'static, Result<Value>>>;

/// Which object signs a server in, by its id.
pub type Owner = Arc<dyn Fn(&str) -> Option<Arc<dyn SignIns>> + Send + Sync>;

#[derive(Default)]
struct Held {
    running: HashMap<String, (u64, Running)>,
    coded: HashSet<String>,
    ended: HashMap<String, (u64, Running)>,
    next: u64,
}

/// The sign-ins of phones.
pub struct PhoneSignIns {
    owner: Owner,
    held: Arc<Mutex<Held>>,
}

fn missing() -> Error {
    Error::new("That tool can't be found.")
}

impl PhoneSignIns {
    pub fn new(owner: Owner) -> Arc<Self> {
        Arc::new(Self { owner, held: Arc::new(Mutex::new(Held::default())) })
    }

    /// Starts a sign-in and gives `{ url, redirect, oauthRedirect }`: the page for the phone to open, the app address it
    /// waits on, and the HTTPS redirect_uri registered with the OAuth server. A sign-in with a code gives `code` and
    /// `expiresIn` too.
    pub async fn start(&self, id: &str) -> Result<Value> {
        if id.is_empty() {
            return Err(missing());
        }
        let who = (self.owner)(id).ok_or_else(missing)?;
        if self.held.lock().running.contains_key(id) {
            // A second start ends the first one, and is refused itself while that one is still on its way out.
            let busy = who.open_name(id);
            who.cancel(id);
            if let Some(name) = busy {
                let mut held = self.held.lock();
                held.running.remove(id);
                held.coded.remove(id);
                held.ended.remove(id);
                drop(held);
                refuse!("A sign-in for {name} is already open in your browser.");
            }
        }
        self.held.lock().ended.remove(id);
        let (opened, page) = oneshot::channel::<(String, OpenInfo)>();
        let opened = Arc::new(Mutex::new(Some(opened)));
        let open: Opener = Arc::new(move |url, info| {
            if let Some(sender) = opened.lock().take() {
                let _ = sender.send((url, info));
            }
            Box::pin(async { Ok(()) })
        });
        let done = who.sign_in(
            id,
            SignInOptions {
                redirect: Some(oauth_redirect()),
                answer_redirect: Some(PHONE_REDIRECT.to_owned()),
                patience: Some(PHONE_PATIENCE),
                open: Some(open),
                ..SignInOptions::default()
            },
        );
        let (held, key) = (self.held.clone(), id.to_owned());
        let number = {
            let mut guard = self.held.lock();
            guard.next += 1;
            guard.next
        };
        let mine: Running = async move {
            let outcome = done.await;
            let mut guard = held.lock();
            if guard.running.get(&key).is_some_and(|(held, _)| *held == number) {
                if guard.coded.contains(&key)
                    && let Some(entry) = guard.running.get(&key).cloned()
                {
                    guard.ended.insert(key.clone(), entry);
                    let (held, key) = (held.clone(), key.clone());
                    tokio::spawn(async move {
                        tokio::time::sleep(CODE_WAIT * 2).await;
                        let mut guard = held.lock();
                        if guard.ended.get(&key).is_some_and(|(held, _)| *held == number) {
                            guard.ended.remove(&key);
                        }
                    });
                }
                guard.running.remove(&key);
                guard.coded.remove(&key);
            }
            outcome
        }
        .boxed()
        .shared();
        {
            let mut guard = self.held.lock();
            guard.running.insert(id.to_owned(), (number, mine.clone()));
            guard.coded.remove(id);
        }
        // The sign-in is driven here, so it goes on whatever the phone does.
        let driven = mine.clone();
        let mut finished = tokio::spawn(driven);
        // The sign-in fails before it has a page (no client, a server that can't be found): that error is the answer.
        let shown = tokio::select! {
            shown = page => match shown {
                Ok(shown) => Some(shown),
                // The sign-in ended without opening a page: its end is the answer, as it is below.
                Err(_) => match (&mut finished).await {
                    Ok(Err(error)) => return Err(error),
                    _ => None,
                },
            },
            ended = &mut finished => {
                match ended {
                    Ok(Err(error)) => return Err(error),
                    _ => None,
                }
            }
        };
        let Some((url, info)) = shown else { refuse!("That sign-in finished before it needed a browser.") };
        let mut out = json!({ "url": url, "redirect": PHONE_REDIRECT, "oauthRedirect": oauth_redirect() });
        if let Some(code) = info.code {
            self.held.lock().coded.insert(id.to_owned());
            let map = out.as_object_mut().expect("an object");
            map.insert("code".into(), json!(code));
            if let Some(expires) = info.expires_in.filter(|expires| *expires != 0) {
                map.insert("expiresIn".into(), json!(expires));
            }
        }
        Ok(out)
    }

    /// The address the phone's browser came back to. Gives the tool's sign-in state once the tokens are kept. A sign-in
    /// with a code takes no address: this waits for it to end, at most `wait`, and gives `{ pending: true }` while it
    /// hasn't, so the phone asks again (one request must stay short on the relay).
    pub async fn finish(&self, id: &str, address: &str, wait: Duration) -> Result<Value> {
        let (sign, plain) = {
            let guard = self.held.lock();
            let running = guard.running.get(id).cloned();
            let sign = running.clone().or_else(|| (address.is_empty()).then(|| guard.ended.get(id).cloned()).flatten());
            let plain = running.is_some() && !guard.coded.contains(id);
            (sign, plain)
        };
        let Some((_, sign)) = sign else { refuse!("No sign-in is waiting. Start it again.") };
        if plain {
            (self.owner)(id).ok_or_else(missing)?.answer(id, address)?;
            return sign.await;
        }
        tokio::select! {
            outcome = sign => outcome,
            () = tokio::time::sleep(wait) => Ok(json!({ "pending": true })),
        }
    }

    pub fn cancel(&self, id: &str) {
        if self.held.lock().running.contains_key(id)
            && let Some(who) = (self.owner)(id)
        {
            who.cancel(id);
        }
    }
}
