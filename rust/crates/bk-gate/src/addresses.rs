//! Where on the local network a phone reaches this computer.
//!
//! Follows desktop/desktop/link/net.mjs.

use std::net::{IpAddr, Ipv4Addr};

use bk_base::{Value, json};
use if_addrs::{IfAddr, get_if_addrs};

const VIRTUAL: [&str; 11] = ["bridge", "vmnet", "vmenet", "vboxnet", "docker", "br-", "veth", "virbr", "llw", "awdl", "anpi"];
/// The most addresses that are offered.
const MOST: usize = 6;

/// "lan" for a private address, "tailnet" for a carrier's NAT one (Tailscale), "loopback" or "link".
pub fn kind(address: Ipv4Addr) -> Option<&'static str> {
    match address.octets() {
        [127, ..] => Some("loopback"),
        [10, ..] | [192, 168, ..] => Some("lan"),
        [172, b, ..] if (16..=31).contains(&b) => Some("lan"),
        [100, b, ..] if (64..=127).contains(&b) => Some("tailnet"),
        [169, 254, ..] => Some("link"),
        _ => None,
    }
}

/// Whether a call came through a tailnet.
pub fn is_tailnet(from: &str) -> bool {
    from.strip_prefix("::ffff:").unwrap_or(from).parse().is_ok_and(|address| kind(address) == Some("tailnet"))
}

fn is_virtual(interface: &str) -> bool {
    let name = interface.to_ascii_lowercase();
    VIRTUAL.iter().any(|prefix| name.starts_with(prefix)) || name.strip_prefix("ap").is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
}

/// The better ones first: the local network before a tailnet, real interfaces before those of
/// virtual machines, and Wi-Fi and Ethernet before anything else.
fn rank(interface: &str, kind: &str) -> u8 {
    let main = interface.strip_prefix("en").is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()));
    u8::from(kind != "lan") * 4 + u8::from(is_virtual(interface)) * 2 + u8::from(!main)
}

fn best(mut found: Vec<(String, Ipv4Addr)>) -> Vec<Value> {
    found.retain(|(_, address)| matches!(kind(*address), Some("lan" | "tailnet")));
    found.sort_by_key(|(interface, address)| rank(interface, kind(*address).unwrap_or_default()));
    let mut seen: Vec<Ipv4Addr> = Vec::new();
    found.retain(|(_, address)| {
        let new = !seen.contains(address);
        seen.push(*address);
        new
    });
    found.truncate(MOST);
    found.into_iter().map(|(interface, address)| json!({"address": address.to_string(), "kind": kind(address), "interface": interface})).collect()
}

/// The addresses to offer a phone, best first: `[{ address, kind, interface }]`. An interface that
/// carries nothing leads nowhere (a cable that is out, Docker's bridge with no container on it).
pub fn reachable() -> Vec<Value> {
    let running = get_if_addrs().unwrap_or_default().into_iter().filter(|interface| interface.is_oper_up());
    let found = running.filter_map(|interface| match interface.addr {
        IfAddr::V4(address) => Some((interface.name, address.ip)),
        IfAddr::V6(_) => None,
    });
    best(found.collect())
}

/// Whether an address is this computer's, the local network's or a tailnet's.
pub fn is_near(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => kind(address).is_some(),
        IpAddr::V6(address) => address.is_loopback() || address.to_ipv4_mapped().is_some_and(|address| kind(address).is_some()),
    }
}

#[cfg(test)]
mod tests {
    use bk_base::Json;

    use super::*;

    #[test]
    fn the_local_network_comes_first_and_virtual_ones_last() {
        let at = |interface: &str, address: &str| (interface.to_owned(), address.parse().unwrap());
        let found = best(vec![
            at("utun4", "100.80.1.2"),
            at("bridge100", "192.168.64.1"),
            at("eth9", "10.0.0.7"),
            at("en0", "192.168.1.5"),
            at("lo0", "127.0.0.1"),
            at("en1", "192.168.1.5"),
            at("en5", "169.254.3.3"),
            at("en7", "8.8.8.8"),
        ]);
        let shown: Vec<_> = found.iter().map(|entry| (entry.text("interface").unwrap(), entry.text("address").unwrap(), entry.text("kind").unwrap())).collect();
        assert_eq!(
            shown,
            [("en0", "192.168.1.5", "lan"), ("eth9", "10.0.0.7", "lan"), ("bridge100", "192.168.64.1", "lan"), ("utun4", "100.80.1.2", "tailnet")]
        );
    }

    #[test]
    fn only_near_callers_are_near() {
        for near in ["127.0.0.1", "192.168.1.1", "100.100.1.1", "169.254.1.1", "::1", "::ffff:10.0.0.1"] {
            assert!(is_near(near.parse().unwrap()), "{near}");
        }
        for far in ["1.1.1.1", "100.128.0.1", "172.32.0.1", "fd00::1", "2001:db8::1"] {
            assert!(!is_near(far.parse().unwrap()), "{far}");
        }
        assert!(is_tailnet("::ffff:100.64.0.1") && !is_tailnet("192.168.1.1"));
    }
}
