//! Three released Bloubs (Nimbus, Floe, Lumen) in the shape a generated avatar drawing uses. They show
//! the model the house style and the layering. Data, not instructions (`avatar-examples.mjs`).

use std::sync::LazyLock;

use bk_base::Value;

/// The examples, as the JavaScript lists them: `[{ name, description, parts, eyes }]`.
pub fn examples() -> &'static [Value] {
    static EXAMPLES: LazyLock<Vec<Value>> = LazyLock::new(|| serde_json::from_str(include_str!("examples.json")).unwrap_or_default());
    &EXAMPLES
}

#[cfg(test)]
mod tests {
    use bk_base::Json;

    use super::*;

    #[test]
    fn each_example_is_a_drawing_the_checks_accept() {
        assert_eq!(examples().len(), 3);
        for example in examples() {
            let mut drawing = bk_base::Map::new();
            for key in ["name", "parts", "eyes"] {
                drawing.insert(key.into(), example.at(key).clone());
            }
            crate::avatar::validate(&Value::Object(drawing)).unwrap_or_else(|problem| panic!("{problem}"));
        }
    }
}
