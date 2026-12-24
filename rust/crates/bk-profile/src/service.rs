//! What the profile manager asks of the others: the profile service, this computer's Link and the paired computers.
//!
//! In JavaScript these are `lib.profileApi`, `local` (a `LinkHost`) and `remote` (`RemoteHosts`). Each is a small
//! trait so the manager can be tried without a network, and so the paired computers (`bk-fleet`) can be put in later.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Result, Value};
use bk_linkclient::{
    enroll::{ProfileHost, profile_connect},
    error::LinkError,
    keys::{PairDevice, Pairing},
    profile::{ProfileApi, ProfileAttempt, ProfileError},
    wire::{BoxFut, Fetch},
};
use bk_linkhost::LinkHost;

use crate::text::HostView;

/// The profile service (`https://profile.botkins.app`). [`ProfileApi`] is the real one.
#[async_trait]
pub trait ProfileService: Send + Sync {
    async fn start(&self, label: &str) -> Result<ProfileAttempt, ProfileError>;
    /// The session once the person approved the sign-in; nothing before that.
    async fn finish(&self, attempt: &ProfileAttempt) -> Result<Option<Value>, ProfileError>;
    async fn home(&self, token: &str) -> Result<Value, ProfileError>;
    async fn update(&self, token: &str, name: &str, avatar: Option<&str>) -> Result<Value, ProfileError>;
    async fn delete_account(&self, token: &str, confirmation_email: &str) -> Result<Value, ProfileError>;
    async fn approve(&self, token: &str, id: &str, code: &str) -> Result<Value, ProfileError>;
    async fn revoke(&self, token: &str, device_id: &str) -> Result<Value, ProfileError>;
    async fn put_host(&self, token: &str, host: &ProfileHost) -> Result<Value, ProfileError>;
    async fn remove_host(&self, token: &str, server_id: &str) -> Result<Value, ProfileError>;
    async fn proof(&self, token: &str, purpose: &str, server_id: &str, server_key: &str, public_key: Option<&str>) -> Result<String, ProfileError>;
}

#[async_trait]
impl ProfileService for ProfileApi {
    async fn start(&self, label: &str) -> Result<ProfileAttempt, ProfileError> {
        ProfileApi::start(self, label).await
    }
    async fn finish(&self, attempt: &ProfileAttempt) -> Result<Option<Value>, ProfileError> {
        ProfileApi::finish(self, attempt).await
    }
    async fn home(&self, token: &str) -> Result<Value, ProfileError> {
        ProfileApi::home(self, token).await
    }
    async fn update(&self, token: &str, name: &str, avatar: Option<&str>) -> Result<Value, ProfileError> {
        ProfileApi::update(self, token, name, avatar).await
    }
    async fn delete_account(&self, token: &str, confirmation_email: &str) -> Result<Value, ProfileError> {
        ProfileApi::delete_account(self, token, confirmation_email).await
    }
    async fn approve(&self, token: &str, id: &str, code: &str) -> Result<Value, ProfileError> {
        ProfileApi::approve(self, token, id, code).await
    }
    async fn revoke(&self, token: &str, device_id: &str) -> Result<Value, ProfileError> {
        ProfileApi::revoke(self, token, device_id).await
    }
    async fn put_host(&self, token: &str, host: &ProfileHost) -> Result<Value, ProfileError> {
        ProfileApi::put_host(self, token, host).await
    }
    async fn remove_host(&self, token: &str, server_id: &str) -> Result<Value, ProfileError> {
        ProfileApi::remove_host(self, token, server_id).await
    }
    async fn proof(&self, token: &str, purpose: &str, server_id: &str, server_key: &str, public_key: Option<&str>) -> Result<String, ProfileError> {
        ProfileApi::proof(self, token, purpose, server_id, server_key, public_key).await
    }
}

/// This computer's own Link, as the profile uses it. [`LinkHost`] is the real one (through `Arc`).
#[async_trait]
pub trait Local: Send + Sync {
    /// What the window shows of the Link: `enabled`, `listening`, `locked`, `serverId`, `name`.
    fn status(&self) -> Value;
    /// This computer's public key, as the Link's own store has it.
    fn server_key(&self) -> String;
    /// The ways this computer is reached, the relay's entry included.
    fn hosts(&self) -> Vec<String>;
    async fn set_enabled(&self, on: bool) -> Result<()>;
    /// Binds this computer to the profile a ticket of the profile service is for; answers its public descriptor.
    async fn bind_owner_profile(&self, ticket: &str) -> Result<Value>;
    /// Takes the binding away, if it is for this profile id.
    async fn unbind_owner_profile(&self, expected: &Value) -> Result<Value>;
}

#[async_trait]
impl Local for Arc<LinkHost> {
    fn status(&self) -> Value {
        LinkHost::status(self)
    }
    fn server_key(&self) -> String {
        self.store.read(|data| data.public_key.clone())
    }
    fn hosts(&self) -> Vec<String> {
        LinkHost::hosts(self)
    }
    async fn set_enabled(&self, on: bool) -> Result<()> {
        LinkHost::set_enabled(self, on).await
    }
    async fn bind_owner_profile(&self, ticket: &str) -> Result<Value> {
        LinkHost::bind_owner_profile(self, &Value::from(ticket)).await
    }
    async fn unbind_owner_profile(&self, expected: &Value) -> Result<Value> {
        LinkHost::unbind_owner_profile(self, expected)
    }
}

/// The computers this one is paired to (`RemoteHosts` of `remotehosts.mjs`).
#[async_trait]
pub trait Remote: Send + Sync {
    /// The ids of the paired computers.
    fn list(&self) -> Vec<String>;
    /// A paired computer's public descriptor. Refuses a computer that is no longer paired.
    fn profile_descriptor(&self, id: &str) -> Result<HostView>;
    /// Binds a paired computer to the profile, even when it isn't the one in use; answers its public descriptor.
    async fn bind_profile(&self, id: &str, ticket: &str) -> Result<Value>;
    /// Drops the pairings that came through the profile's directory. Answers how many.
    fn drop_profile_bound(&self) -> usize;
    /// The fetch that carries a request to a computer, directly or through the relay.
    fn transport(&self) -> Arc<dyn Fetch>;
    /// Keeps a pairing that the directory's sealed connection made. Answers `{ id, name, member? }`.
    fn adopt_pairing(&self, pairing: Pairing, name: &str, member: bool) -> Result<Value>;
    /// Enrolls this device with a computer that is bound to the profile. `issue` asks the profile service for the ticket.
    async fn connect(
        &self,
        target: &ProfileHost,
        device: &PairDevice,
        issue: &(dyn Fn(String) -> BoxFut<'static, std::result::Result<String, String>> + Send + Sync),
    ) -> std::result::Result<Pairing, LinkError> {
        profile_connect(&*self.transport(), target, device, issue).await
    }
}
