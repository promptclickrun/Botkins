//! What this crate does with the network: the check that an address is public, and a client whose
//! connection can only reach public addresses. Follows `isPrivateAddress` and `publicLookup` of
//! `desktop/desktop/linkpreview.mjs`, which the webhook and A2A requests of the JavaScript host use.
//!
//! The address is checked when the connection is made (the resolver refuses private answers), so a
//! DNS answer that changes between checks can't reach a private host.

use std::{
    future::Future,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use reqwest::dns::{Addrs, Name, Resolve, Resolving};

fn ipv4_private(octets: [u8; 4]) -> bool {
    let [a, b, c, _] = octets;
    a == 0
        || a == 10
        || a == 127
        || a >= 224
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 192 && b == 0 && (c == 0 || c == 2))
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
}

/// What `net.isIP` says: 4, 6, or 0.
pub fn is_ip(address: &str) -> u8 {
    if address.parse::<Ipv4Addr>().is_ok() {
        return 4;
    }
    let bare = address.split_once('%').filter(|(_, zone)| !zone.is_empty()).map_or(address, |(bare, _)| bare);
    if bare.parse::<Ipv6Addr>().is_ok() { 6 } else { 0 }
}

/// `isPrivateAddress`: true for loopback, private, link-local, shared, test, multicast and other
/// non-public addresses, including an IPv4 address inside an IPv6 one. Anything that isn't an address
/// counts as private.
pub fn is_private_address(address: &str) -> bool {
    match is_ip(address) {
        4 => address.parse::<Ipv4Addr>().map_or(true, |ip| ipv4_private(ip.octets())),
        6 => {
            let bare = address.split('%').next().unwrap_or(address);
            let Ok(ip) = bare.parse::<Ipv6Addr>() else { return true };
            let g = ip.segments();
            let v4 = [(g[6] >> 8) as u8, (g[6] & 255) as u8, (g[7] >> 8) as u8, (g[7] & 255) as u8];
            if g[..6].iter().all(|&x| x == 0) {
                return true; // ::, ::1 and IPv4-compatible ::a.b.c.d
            }
            if g[..5].iter().all(|&x| x == 0) && g[5] == 0xffff {
                return ipv4_private(v4); // ::ffff:a.b.c.d
            }
            if g[0] == 0x64 && g[1] == 0xff9b {
                return true; // NAT64
            }
            if g[0] == 0x2002 {
                return true; // 6to4
            }
            if g[0] == 0x2001 && g[1] == 0x0db8 {
                return true; // documentation
            }
            (g[0] & 0xfe00) == 0xfc00 || (g[0] & 0xffc0) == 0xfe80 || (g[0] & 0xffc0) == 0xfec0 || (g[0] & 0xff00) == 0xff00
        }
        _ => true,
    }
}

/// Looks a name up.
pub type Lookup = Arc<dyn Fn(String) -> Pin<Box<dyn Future<Output = Result<Vec<IpAddr>, String>> + Send>> + Send + Sync>;

/// The lookup of the system.
pub fn system_lookup() -> Lookup {
    Arc::new(|host| {
        Box::pin(async move {
            let found = tokio::net::lookup_host((host.as_str(), 0)).await.map_err(|error| error.to_string())?;
            Ok(found.map(|addr| addr.ip()).collect())
        })
    })
}

type Boxed = Box<dyn std::error::Error + Send + Sync>;

/// A resolver that refuses private answers; used when the connection is made.
struct PublicOnly {
    lookup: Lookup,
    allow_private: bool,
}

impl Resolve for PublicOnly {
    fn resolve(&self, name: Name) -> Resolving {
        let (lookup, allow_private) = (self.lookup.clone(), self.allow_private);
        Box::pin(async move {
            let found = lookup(name.as_str().to_owned()).await.map_err(|error| Box::new(std::io::Error::other(error)) as Boxed)?;
            if found.is_empty() || (!allow_private && found.iter().any(|ip| is_private_address(&ip.to_string()))) {
                return Err(Box::new(std::io::Error::other("Private and local addresses don't get requests.")) as Boxed);
            }
            let addrs: Addrs = Box::new(found.into_iter().map(|ip| SocketAddr::new(ip, 0)).collect::<Vec<_>>().into_iter());
            Ok(addrs)
        })
    }
}

/// A client for a destination only the host operator chose: no redirect, no proxy, public addresses only.
/// `allow_private` lets a local listener answer, for tests.
pub fn public_client(lookup: Lookup, allow_private: bool, timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .dns_resolver(Arc::new(PublicOnly { lookup, allow_private }))
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(timeout)
        .pool_max_idle_per_host(0)
        .no_proxy()
        .build()
        .unwrap_or_default()
}
