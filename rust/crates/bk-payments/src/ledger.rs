//! The shop ledger: every order a bot placed through the person's own wallet, and the spending
//! permissions that allow it (`shop-ledger.mjs`), in `shop-orders.sqlite`.
//!
//! The checkout key, not an idempotency key a model supplied, owns an attempt. The provider still
//! decides what is eligible. Open attempts count across the UTC resets of a week or a month.

use std::{path::Path, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, uuid};
use parking_lot::Mutex;
use rusqlite::{Connection, OptionalExtension, params, types::ValueRef};

use crate::util::safe_int;

/// Whether this is a price a purchase may have: whole minor units, at most 1,000,000,000.
pub fn money(amount: &Value) -> bool {
    safe_int(amount).is_some_and(|number| number > 0 && number <= 1_000_000_000)
}

/// The name of a shop the wallet works with: `<name>.myshopify.com`.
pub fn shop_host(shop: &Value) -> bool {
    use std::sync::LazyLock;
    static HOST: LazyLock<regex::Regex> =
        LazyLock::new(|| regex::Regex::new(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.myshopify\.com$").expect("a fixed pattern"));
    shop.as_str().is_some_and(|text| HOST.is_match(text))
}

/// Days since 1970-01-01 of a civil date (the month may be out of range, as `Date.UTC` allows).
fn days_from_civil(year: i64, month: i64, day: i64) -> i64 {
    let year = year + month.div_euclid(12);
    let month = month.rem_euclid(12) + 1;
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5;
    era * 146_097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719_468 + (day - 1)
}

/// The start of the spending period `now` is in, in UTC milliseconds.
pub fn period_start(period: &str, now: i64) -> Result<i64> {
    const DAY: i64 = 86_400_000;
    if period == "total" {
        return Ok(0);
    }
    let days = now.div_euclid(DAY);
    // The civil date of today.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    match period {
        "month" => Ok(days_from_civil(year, month - 1, 1) * DAY),
        "week" => {
            let weekday = (days + 4).rem_euclid(7);
            Ok(days_from_civil(year, month - 1, day - (weekday + 6) % 7) * DAY)
        }
        _ => Err(Error::new("Choose a spending period.")),
    }
}

/// The orders and permissions of the shop wallet.
pub struct ShopLedger {
    db: Mutex<Connection>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
}

fn kept<T>(result: rusqlite::Result<T>) -> Result<T> {
    result.map_err(|error| Error::system(format!("The shop ledger failed: {error}")))
}

fn row_value(row: &rusqlite::Row, names: &[&str]) -> rusqlite::Result<Value> {
    let mut out = Map::new();
    for (index, name) in names.iter().enumerate() {
        out.put(
            name,
            match row.get_ref(index)? {
                ValueRef::Null => Value::Null,
                ValueRef::Integer(number) => Value::from(number),
                ValueRef::Real(number) => json!(number),
                ValueRef::Text(text) => Value::from(String::from_utf8_lossy(text).into_owned()),
                ValueRef::Blob(_) => Value::Null,
            },
        );
    }
    Ok(Value::Object(out))
}

const COLUMNS: [&str; 13] = ["id", "checkout", "shop", "currency", "amount", "at", "status", "orderId", "permission", "owner", "tries", "due", "updated"];

impl ShopLedger {
    /// Opens (and makes, when it isn't there) `<dir>/shop-orders.sqlite`.
    pub fn open(dir: &Path, now: Arc<dyn Fn() -> i64 + Send + Sync>) -> Result<Self> {
        let db = kept(Connection::open(dir.join("shop-orders.sqlite")))?;
        kept(db.execute_batch(
            "PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY, checkout TEXT NOT NULL UNIQUE, shop TEXT NOT NULL, currency TEXT NOT NULL,
        amount INTEGER NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, orderId TEXT, permission TEXT,
        owner TEXT NOT NULL, tries INTEGER DEFAULT 0, due INTEGER, updated INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS shop_balance ON orders(shop,currency,at);
      CREATE TABLE IF NOT EXISTS grants (shop TEXT PRIMARY KEY, data TEXT NOT NULL);",
        ))?;
        Ok(Self { db: Mutex::new(db), now })
    }

    /// Keeps a spending permission, replacing the shop's earlier one.
    pub fn save_grant(&self, grant: &Value) -> Result<()> {
        kept(self.db.lock().execute("INSERT OR REPLACE INTO grants VALUES (?,?)", params![grant.text("shop").unwrap_or(""), js::stringify(grant)]))?;
        Ok(())
    }

    /// Every spending permission.
    pub fn grants(&self) -> Result<Vec<Value>> {
        Self::grants_in(&self.db.lock())
    }

    fn grants_in(db: &Connection) -> Result<Vec<Value>> {
        let mut statement = kept(db.prepare("SELECT data FROM grants"))?;
        let rows = kept(statement.query_map([], |row| row.get::<_, String>(0)))?;
        Ok(rows.filter_map(|row| row.ok().and_then(|data| serde_json::from_str(&data).ok())).collect())
    }

    /// Takes a shop's permission away.
    pub fn forget(&self, shop: &str) -> Result<()> {
        kept(self.db.lock().execute("DELETE FROM grants WHERE shop=?", params![shop]))?;
        Ok(())
    }

    /// Takes every permission away.
    pub fn clear_grants(&self) -> Result<()> {
        kept(self.db.lock().execute("DELETE FROM grants", []))?;
        Ok(())
    }

    /// What a permission has used and still allows.
    pub fn balance(&self, grant: &Value) -> Result<Value> {
        self.balance_in(&self.db.lock(), grant)
    }

    fn balance_in(&self, db: &Connection, grant: &Value) -> Result<Value> {
        let start = period_start(grant.text("period").unwrap_or(""), (self.now)())?;
        let (used, pending): (i64, i64) = kept(db.query_row(
            "SELECT
      coalesce(sum(CASE WHEN status IN ('ordered','refunded','partially_refunded') AND at>=? THEN amount ELSE 0 END),0) AS used,
      coalesce(sum(CASE WHEN status IN ('pending','uncertain') THEN amount ELSE 0 END),0) AS pending
      FROM orders WHERE shop=? AND currency=? AND permission=?",
            params![start, grant.text("shop").unwrap_or(""), grant.text("currency").unwrap_or(""), grant.text("id").unwrap_or("")],
            |row| Ok((row.get(0)?, row.get(1)?)),
        ))?;
        let limit = grant.whole("limit").unwrap_or(0);
        let active = json::truthy(grant.at("active"));
        let available = grant.get("available").filter(|value| !value.is_null()).and_then(|value| value.as_i64()).unwrap_or(limit);
        let remaining = if active { (limit - used - pending).min(available - pending).max(0) } else { 0 };
        let mut out = Map::new();
        for key in ["id", "shop", "currency", "limit", "perOrder", "period", "active"] {
            if let Some(value) = grant.get(key) {
                out.put(key, value.clone());
            }
        }
        out.put("used", used);
        out.put("pending", pending);
        out.put("remaining", remaining);
        Ok(Value::Object(out))
    }

    /// Writes down an attempt before anything is sent, and returns its id. `row` holds `checkout`,
    /// `shop`, `currency`, `amount` and `owner`. With a permission the order must fit it.
    pub fn reserve(&self, row: &Value, permission: Option<&str>) -> Result<String> {
        let db = self.db.lock();
        kept(db.execute_batch("BEGIN IMMEDIATE"))?;
        let done = (|| -> Result<String> {
            if !money(row.at("amount")) {
                return Err(Error::new("Review the total."));
            }
            let amount = row.whole("amount").unwrap_or(0);
            if let Some(permission) = permission {
                let found = Self::grants_in(&db)?.into_iter().find(|grant| {
                    grant.text("id") == Some(permission)
                        && json::truthy(grant.at("active"))
                        && grant.text("shop") == row.text("shop")
                        && grant.text("currency") == row.text("currency")
                });
                let allowed = match found {
                    Some(grant) => amount <= grant.whole("perOrder").unwrap_or(0) && amount <= self.balance_in(&db, &grant)?.whole("remaining").unwrap_or(0),
                    None => false,
                };
                if !allowed {
                    return Err(Error::new("This purchase needs individual review."));
                }
            }
            let (now, id) = ((self.now)(), uuid());
            let changed = kept(db.execute(
                "INSERT OR IGNORE INTO orders(id,checkout,shop,currency,amount,at,status,permission,owner,due,updated)
        VALUES (?,?,?,?,?,?,'pending',?,?,?,?)",
                params![id, row.text("checkout"), row.text("shop"), row.text("currency"), amount, now, permission, row.text("owner"), now + 600_000, now],
            ))?;
            if changed == 0 {
                return Err(Error::new("Already attempted. Check the existing order in Wallet."));
            }
            kept(db.execute_batch("COMMIT"))?;
            Ok(id)
        })();
        if done.is_err() {
            let _ = db.execute_batch("ROLLBACK");
        }
        done
    }

    /// Forgets an attempt that never left: nothing was sent, so nothing is owed.
    pub fn abandon_before_dispatch(&self, id: &str) -> Result<()> {
        kept(self.db.lock().execute("DELETE FROM orders WHERE id=? AND status='pending' AND tries=0", params![id]))?;
        Ok(())
    }

    /// Records how an attempt ended. A declined, canceled or refunded order stays so, and an order
    /// with a number only takes the same number again.
    pub fn finish(&self, id: &str, status: &str, order_id: Option<&str>) -> Result<()> {
        if !["ordered", "uncertain", "declined", "canceled", "refunded", "partially_refunded"].contains(&status) {
            return Err(Error::new("Unknown purchase outcome."));
        }
        let Some(row) = self.get(id)? else { return Ok(()) };
        let kept_id = row.text("orderId").filter(|text| !text.is_empty());
        if ["declined", "canceled", "refunded"].contains(&row.text("status").unwrap_or(""))
            || kept_id.is_some_and(|text| order_id.is_none_or(|given| given.is_empty() || given != text))
        {
            return Ok(());
        }
        let order_id = order_id.filter(|text| !text.is_empty());
        if status == "ordered" && order_id.is_none() {
            return Err(Error::new("Missing order confirmation."));
        }
        let due = if status == "uncertain" { row.at("due").as_i64() } else { None };
        kept(self.db.lock().execute("UPDATE orders SET status=?,orderId=?,updated=?,due=? WHERE id=?", params![status, order_id, (self.now)(), due, id]))?;
        Ok(())
    }

    /// An attempt whose result is not known was looked at once more.
    pub fn checked(&self, id: &str) -> Result<()> {
        kept(self.db.lock().execute(
            "UPDATE orders SET tries=tries+1, status='uncertain', due=CASE WHEN tries=0 AND at+1800000>? THEN at+1800000 END
      WHERE id=? AND status IN ('pending','uncertain')",
            params![(self.now)(), id],
        ))?;
        Ok(())
    }

    /// One attempt, as its row.
    pub fn get(&self, id: &str) -> Result<Option<Value>> {
        let db = self.db.lock();
        kept(db.query_row("SELECT * FROM orders WHERE id=?", params![id], |row| row_value(row, &COLUMNS)).optional())
    }

    /// The attempts that were to be looked at by now, soonest first.
    pub fn due(&self) -> Result<Vec<Value>> {
        let db = self.db.lock();
        let mut statement = kept(db.prepare("SELECT * FROM orders WHERE due IS NOT NULL AND due<=? ORDER BY due LIMIT 10"))?;
        let rows = kept(statement.query_map(params![(self.now)()], |row| row_value(row, &COLUMNS)))?;
        kept(rows.collect())
    }

    /// The soonest time an attempt is to be looked at, when there is one.
    pub fn next_due(&self) -> Result<Option<i64>> {
        kept(self.db.lock().query_row("SELECT min(due) FROM orders WHERE due IS NOT NULL", [], |row| row.get::<_, Option<i64>>(0)))
    }

    /// The latest hundred attempts, newest first.
    pub fn list(&self) -> Result<Vec<Value>> {
        let db = self.db.lock();
        let mut statement = kept(db.prepare("SELECT id,shop,currency,amount,status,orderId,at FROM orders ORDER BY at DESC,rowid DESC LIMIT 100"))?;
        let rows = kept(statement.query_map([], |row| row_value(row, &["id", "shop", "currency", "amount", "status", "orderId", "at"])))?;
        let rows: Vec<Value> = kept(rows.collect())?;
        Ok(rows
            .into_iter()
            .map(|mut row| {
                let order_id = row.fields().remove("orderId").filter(json::truthy);
                if let Some(id) = order_id {
                    row.put("orderId", id);
                }
                row
            })
            .collect())
    }
}
