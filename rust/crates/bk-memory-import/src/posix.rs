//! The path functions of Node's `path.posix` that the archive code uses.

/// `path.basename(path)`: the last part of a path, with trailing slashes dropped.
pub fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("")
}

/// `path.extname(path)`: the end of the last part from its last dot, or nothing for a name that only begins with one.
pub fn extname(path: &str) -> &str {
    let base = basename(path);
    match base.rfind('.') {
        Some(at) if at > 0 && base != ".." => &base[at..],
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_cut_as_node_cuts_them() {
        assert_eq!(basename("a/b/c.json"), "c.json");
        assert_eq!(basename("c.json"), "c.json");
        assert_eq!(basename("a/b/"), "b");
        assert_eq!(extname("c.json"), ".json");
        assert_eq!(extname(".hidden"), "");
        assert_eq!(extname("a.b.html"), ".html");
        assert_eq!(extname("name."), ".");
        assert_eq!(extname("noext"), "");
    }
}
