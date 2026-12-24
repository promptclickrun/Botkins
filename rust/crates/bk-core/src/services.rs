//! The features, by their type: how one finds another.

use std::{
    any::{Any, TypeId},
    collections::HashMap,
    sync::Arc,
};

use parking_lot::RwLock;

/// One of each type. A feature puts itself in when the host starts. Another that can do without it
/// asks with [`get`](Services::get), and does less when it isn't there.
///
/// A feature that others know only by what it does is put in as that trait:
/// `services.put::<dyn Summaries>(summaries)`.
#[derive(Default)]
pub struct Services(RwLock<HashMap<TypeId, Box<dyn Any + Send + Sync>>>);

impl Services {
    pub fn put<T: ?Sized + Send + Sync + 'static>(&self, service: Arc<T>) {
        self.0.write().insert(TypeId::of::<T>(), Box::new(service));
    }

    /// The one that is there, or a new one that is there from now on.
    pub fn get_or_put<T: Send + Sync + 'static>(&self, make: impl FnOnce() -> T) -> Arc<T> {
        let mut services = self.0.write();
        let held = services.entry(TypeId::of::<T>()).or_insert_with(|| Box::new(Arc::new(make())));
        held.downcast_ref::<Arc<T>>().expect("kept under its own type").clone()
    }

    pub fn get<T: ?Sized + Send + Sync + 'static>(&self) -> Option<Arc<T>> {
        self.0.read().get(&TypeId::of::<T>()).and_then(|held| held.downcast_ref::<Arc<T>>()).cloned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    trait Greets: Send + Sync {
        fn greet(&self) -> String;
    }
    struct Bell(u8);
    impl Greets for Bell {
        fn greet(&self) -> String {
            "ding ".repeat(self.0.into())
        }
    }

    #[test]
    fn a_service_is_found_by_its_type_or_by_what_it_does() {
        let services = Services::default();
        assert!(services.get::<Bell>().is_none());
        let bell = Arc::new(Bell(2));
        services.put(bell.clone());
        services.put::<dyn Greets>(bell);
        assert_eq!(services.get::<Bell>().unwrap().0, 2);
        assert_eq!(services.get::<dyn Greets>().unwrap().greet(), "ding ding ");
    }
}
