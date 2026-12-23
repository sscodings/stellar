#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Ledger},
    Address, Env, String, Symbol, Vec, U256,
};

const NOW: u64 = 1_798_000_000;
const D14: i128 = 100_000_000_000_000; // 1e14

// ---- Local mock contracts (zero external oracle crate deps) ----

#[contract]
pub struct MockSep40;

#[contracttype]
#[derive(Clone)]
enum MockKey {
    Decimals,
    Price(Asset),
    Trap,
    RedStoneData(String),
    RedStoneDecimals,
}

#[contractimpl]
impl MockSep40 {
    pub fn set_decimals(env: Env, d: u32) {
        env.storage().instance().set(&MockKey::Decimals, &d);
    }
    pub fn set_price(env: Env, asset: Asset, price: i128, timestamp: u64) {
        env.storage()
            .instance()
            .set(&MockKey::Price(asset), &PriceData { price, timestamp });
    }
    pub fn set_trap(env: Env, trap: bool) {
        env.storage().instance().set(&MockKey::Trap, &trap);
    }
    pub fn decimals(env: Env) -> u32 {
        if env.storage().instance().get(&MockKey::Trap).unwrap_or(false) {
            panic!("boom decimals");
        }
        env.storage().instance().get(&MockKey::Decimals).unwrap_or(14)
    }
    pub fn resolution(_env: Env) -> u32 {
        300
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        if env.storage().instance().get(&MockKey::Trap).unwrap_or(false) {
            panic!("boom lastprice");
        }
        env.storage().instance().get(&MockKey::Price(asset))
    }
}

/// Mock RedStone multi-feed adapter (no `decimals()` function, just like CBIHT4...).
#[contract]
pub struct MockRedStoneMulti;

#[contractimpl]
impl MockRedStoneMulti {
    pub fn set_feed(env: Env, feed_id: String, price: U256, package_ts_ms: u64, write_ts_ms: u64) {
        env.storage().instance().set(
            &MockKey::RedStoneData(feed_id),
            &RedStonePriceData {
                package_timestamp: package_ts_ms,
                price,
                write_timestamp: write_ts_ms,
            },
        );
    }
    pub fn read_price_data(env: Env, feed_ids: Vec<String>) -> Vec<RedStonePriceData> {
        let mut out = Vec::new(&env);
        for i in 0..feed_ids.len() {
            let id = feed_ids.get(i).unwrap();
            let data: RedStonePriceData = env
                .storage()
                .instance()
                .get(&MockKey::RedStoneData(id))
                .expect("feed missing");
            out.push_back(data);
        }
        out
    }
}

/// Mock RedStone per-feed contract exposing `decimals() -> u64`.
#[contract]
pub struct MockRedStonePerFeed;

#[contractimpl]
impl MockRedStonePerFeed {
    pub fn set_data(env: Env, feed_id: String, price: U256, package_ts_ms: u64, dec: u64) {
        env.storage()
            .instance()
            .set(&MockKey::RedStoneDecimals, &dec);
        env.storage().instance().set(
            &MockKey::RedStoneData(feed_id),
            &RedStonePriceData {
                package_timestamp: package_ts_ms,
                price,
                write_timestamp: package_ts_ms + 8_000,
            },
        );
    }
    pub fn decimals(env: Env) -> u64 {
        env.storage()
            .instance()
            .get(&MockKey::RedStoneDecimals)
            .unwrap_or(8)
    }
    pub fn read_price_data(env: Env, feed_ids: Vec<String>) -> Vec<RedStonePriceData> {
        let mut out = Vec::new(&env);
        for i in 0..feed_ids.len() {
            let id = feed_ids.get(i).unwrap();
            let data: RedStonePriceData = env
                .storage()
                .instance()
                .get(&MockKey::RedStoneData(id))
                .expect("feed missing");
            out.push_back(data);
        }
        out
    }
}

struct Harness {
    env: Env,
    admin: Address,
    oracle: BulwarkOracleClient<'static>,
    xlm_stellar: Asset,
    xlm_sym: Symbol,
}

fn setup() -> Harness {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(NOW);
    let admin = Address::generate(&env);
    let oracle_id = env.register(BulwarkOracle, (&admin,));
    // SAFETY: test-only Env reference lives for the test function.
    let oracle = BulwarkOracleClient::new(&env, &oracle_id);
    let xlm_token = Address::generate(&env);
    let xlm_stellar = Asset::Stellar(xlm_token);
    let xlm_sym = symbol_short!("XLM");
    Harness {
        env,
        admin,
        oracle,
        xlm_stellar,
        xlm_sym,
    }
}

fn make_sep40(env: &Env, sym: &Symbol, price_14: i128, ts: u64) -> Address {
    let id = env.register(MockSep40, ());
    let c = MockSep40Client::new(env, &id);
    c.set_decimals(&14);
    c.set_price(&Asset::Other(sym.clone()), &price_14, &ts);
    id
}

fn default_cfg(sources: Vec<SourceCfg>) -> AssetConfig {
    AssetConfig {
        sources,
        max_age_s: 900,
        band_ok_bps: 100,
        band_warn_bps: 300,
        min_agree: 2,
    }
}

// 1. GREEN: three sources agree within 1% -> median price, tier 0.
#[test]
fn green_three_sources_agree() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, 100 * D14 / 100, NOW - 30); // $1.000
    let s1 = make_sep40(&h.env, &h.xlm_sym, 1005 * D14 / 1000, NOW - 10); // $1.005
    let s2 = make_sep40(&h.env, &h.xlm_sym, 1009 * D14 / 1000, NOW - 20); // $1.009

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.decimals(), 14);
    assert_eq!(h.oracle.resolution(), 300);
    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_GREEN);
    let pd = h.oracle.lastprice(&h.xlm_stellar).unwrap();
    assert_eq!(pd.price, 1005 * D14 / 1000);
    assert_eq!(pd.timestamp, NOW - 10); // newest agreeing quote

    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.len(), 3);
    for i in 0..3 {
        assert_eq!(qs.get(i).unwrap().status, STATUS_USED);
    }
}

// 2. Outlier attack (YieldBlox replay): [107.00, 1.06, 1.05] -> $107 excluded, ~$1.055, AMBER.
#[test]
fn yieldblox_outlier_attack_excluded() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, 107 * D14, NOW - 5); // manipulated 100x
    let s1 = make_sep40(&h.env, &h.xlm_sym, 106 * D14 / 100, NOW - 15); // $1.06
    let s2 = make_sep40(&h.env, &h.xlm_sym, 105 * D14 / 100, NOW - 25); // $1.05

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_AMBER);
    let pd = h.oracle.lastprice(&h.xlm_stellar).unwrap();
    assert_eq!(pd.price, 1055 * D14 / 1000); // $1.055
    assert_eq!(pd.timestamp, NOW - 15); // newest *agreeing* quote (NOT the $107 quote!)

    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.get(0).unwrap().status, STATUS_OUTLIER);
    assert_eq!(qs.get(1).unwrap().status, STATUS_USED);
    assert_eq!(qs.get(2).unwrap().status, STATUS_USED);
}

// 3. Mirror attack: one source -45% -> excluded, price unchanged, AMBER.
#[test]
fn mirror_drop_attack_excluded() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, 55 * D14 / 100, NOW - 5); // -45%
    let s1 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 15); // $1.00
    let s2 = make_sep40(&h.env, &h.xlm_sym, 1004 * D14 / 1000, NOW - 10); // $1.004

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_AMBER);
    let pd = h.oracle.lastprice(&h.xlm_stellar).unwrap();
    assert_eq!(pd.price, 1002 * D14 / 1000);
    assert_eq!(h.oracle.quotes(&h.xlm_stellar).get(0).unwrap().status, STATUS_OUTLIER);
}

// 4. Only one fresh source -> RED (None). Unconfigured asset -> RED (None).
#[test]
fn single_fresh_source_and_unconfigured_are_red() {
    let h = setup();
    // Unconfigured asset
    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_RED);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar), None);
    assert_eq!(h.oracle.quotes(&h.xlm_stellar).len(), 0);

    // 1 source configured, min_agree = 1 works, min_agree = 2 would fail validation
    // To get 1 fresh source with min_agree = 2, pair 1 fresh with 1 missing price.
    let s0 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 10);
    let s1 = h.env.register(MockSep40, ()); // no price set -> None -> unavailable

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_RED);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar), None);
    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.get(0).unwrap().status, STATUS_USED);
    assert_eq!(qs.get(1).unwrap().status, STATUS_UNAVAILABLE);
}

// 5. Stale source ignored; future timestamp rejected; two stale + one fresh -> RED.
#[test]
fn stale_and_future_sources_ignored() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 1200); // stale (> 900s)
    let s1 = make_sep40(&h.env, &h.xlm_sym, D14, NOW + 600); // too far in future (> 120s)
    let s2 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 20); // fresh

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2.clone(), key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_RED);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar), None);
    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.get(0).unwrap().status, STATUS_STALE);
    assert_eq!(qs.get(1).unwrap().status, STATUS_STALE);
    assert_eq!(qs.get(2).unwrap().status, STATUS_USED);

    // Refresh s1 so 2 fresh remain while s0 stays stale -> GREEN
    MockSep40Client::new(&h.env, &s1).set_price(&Asset::Other(h.xlm_sym.clone()), &D14, &(NOW - 10));
    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_GREEN);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar).unwrap().price, D14);
    assert_eq!(h.oracle.quotes(&h.xlm_stellar).get(0).unwrap().status, STATUS_STALE);
}

// 6. Two sources disagree by 10% (no group of 2 within 3% of median) -> RED.
#[test]
fn two_disagreeing_sources_are_red() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 10); // $1.00
    let s1 = make_sep40(&h.env, &h.xlm_sym, 110 * D14 / 100, NOW - 10); // $1.10

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_RED);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar), None);
    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.get(0).unwrap().status, STATUS_OUTLIER);
    assert_eq!(qs.get(1).unwrap().status, STATUS_OUTLIER);
}

// 7. A source that traps/panics is treated as unavailable without panicking the oracle.
#[test]
fn trapping_source_handled_gracefully() {
    let h = setup();
    let s_bad = h.env.register(MockSep40, ());
    MockSep40Client::new(&h.env, &s_bad).set_trap(&true);
    let s1 = make_sep40(&h.env, &h.xlm_sym, D14, NOW - 5);
    let s2 = make_sep40(&h.env, &h.xlm_sym, 1002 * D14 / 1000, NOW - 15);

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s_bad, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_GREEN);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar).unwrap().price, 1001 * D14 / 1000);
    assert_eq!(
        h.oracle.quotes(&h.xlm_stellar).get(0).unwrap().status,
        STATUS_UNAVAILABLE
    );
}

// 8. RedStone normalization: 8dp U256, ms package_timestamp (NOT write_timestamp),
//    both multi-feed (no decimals()) and per-feed (decimals() -> u64), and U256 overflow safety.
#[test]
fn redstone_normalization_and_overflow_safety() {
    let h = setup();
    let rs_multi = h.env.register(MockRedStoneMulti, ());
    let rs_client = MockRedStoneMultiClient::new(&h.env, &rs_multi);
    // $0.11389568 at 8 decimals = 11_389_568; package_timestamp fresh, write_timestamp newer
    rs_client.set_feed(
        &String::from_str(&h.env, "XLM"),
        &U256::from_u128(&h.env, 11_389_568),
        &((NOW - 120) * 1000),
        &(NOW * 1000),
    );

    let rs_per_feed = h.env.register(MockRedStonePerFeed, ());
    MockRedStonePerFeedClient::new(&h.env, &rs_per_feed).set_data(
        &String::from_str(&h.env, "XLM"),
        &U256::from_u128(&h.env, 11_410_000), // $0.1141
        &((NOW - 60) * 1000),
        &8,
    );

    // Extreme U256 value (> i128::MAX) must NOT overflow-panic -> STATUS_UNAVAILABLE
    let rs_overflow = h.env.register(MockRedStoneMulti, ());
    MockRedStoneMultiClient::new(&h.env, &rs_overflow).set_feed(
        &String::from_str(&h.env, "XLM"),
        &U256::max_value(&h.env),
        &(NOW * 1000),
        &(NOW * 1000),
    );

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_REDSTONE, contract: rs_multi.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_REDSTONE, contract: rs_per_feed, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_REDSTONE, contract: rs_overflow, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_GREEN);
    let pd = h.oracle.lastprice(&h.xlm_stellar).unwrap();
    // 11_389_568 * 1e6 = 11_389_568_000_000; 11_410_000 * 1e6 = 11_410_000_000_000
    assert_eq!(pd.price, 11_399_784_000_000);
    assert_eq!(pd.timestamp, NOW - 60); // package_timestamp in seconds

    let qs = h.oracle.quotes(&h.xlm_stellar);
    assert_eq!(qs.get(0).unwrap().price_14, 11_389_568_000_000);
    assert_eq!(qs.get(0).unwrap().timestamp_s, NOW - 120); // NOT write_timestamp (NOW)!
    assert_eq!(qs.get(2).unwrap().status, STATUS_UNAVAILABLE);

    // Verify package_timestamp staleness is caught even when write_timestamp is fresh!
    rs_client.set_feed(
        &String::from_str(&h.env, "XLM"),
        &U256::from_u128(&h.env, 11_389_568),
        &((NOW - 1200) * 1000), // signed 20 min ago (stale!)
        &(NOW * 1000), // relayed right now!
    );
    assert_eq!(h.oracle.quotes(&h.xlm_stellar).get(0).unwrap().status, STATUS_STALE);
    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_RED);
}

// 9. Median for even counts, normalization of >14dp and <14dp, config validation, and admin auth.
#[test]
fn even_median_config_validation_and_admin_auth() {
    let h = setup();

    // Even median check (pure helper)
    let mut vals = [400, 100, 300, 200];
    assert_eq!(median_of(&mut vals), 250);
    let mut big = [i128::MAX - 2, i128::MAX];
    assert_eq!(median_of(&mut big), i128::MAX - 1);

    // Normalization checks
    assert_eq!(normalize_to_14(100, 8), Some(100_000_000));
    assert_eq!(normalize_to_14(100, 14), Some(100));
    assert_eq!(normalize_to_14(100_000_000, 18), Some(10_000));
    assert_eq!(normalize_to_14(0, 14), None);
    assert_eq!(normalize_to_14(-5, 14), None);
    assert_eq!(normalize_to_14(i128::MAX, 8), None); // checked overflow

    // Symbol -> String conversion check (including short and >9-char symbols)
    assert_eq!(
        symbol_to_string(&h.env, &Symbol::new(&h.env, "XLM")),
        Some(String::from_str(&h.env, "XLM"))
    );
    assert_eq!(
        symbol_to_string(&h.env, &Symbol::new(&h.env, "LONG_FEED_ID")),
        Some(String::from_str(&h.env, "LONG_FEED_ID"))
    );

    // Config validation errors
    let s0 = make_sep40(&h.env, &h.xlm_sym, D14, NOW);
    assert_eq!(
        h.oracle.try_set_asset(
            &h.admin,
            &h.xlm_stellar,
            &AssetConfig {
                sources: Vec::new(&h.env),
                max_age_s: 900,
                band_ok_bps: 100,
                band_warn_bps: 300,
                min_agree: 1,
            }
        ),
        Err(Ok(Error::EmptySources))
    );
    let one = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0.clone(), key: h.xlm_sym.clone() },
    ];
    assert_eq!(
        h.oracle.try_set_asset(
            &h.admin,
            &h.xlm_stellar,
            &AssetConfig {
                sources: one.clone(),
                max_age_s: 900,
                band_ok_bps: 100,
                band_warn_bps: 300,
                min_agree: 0,
            }
        ),
        Err(Ok(Error::InvalidMinAgree))
    );
    assert_eq!(
        h.oracle.try_set_asset(
            &h.admin,
            &h.xlm_stellar,
            &AssetConfig {
                sources: one.clone(),
                max_age_s: 900,
                band_ok_bps: 400,
                band_warn_bps: 300,
                min_agree: 1,
            }
        ),
        Err(Ok(Error::InvalidBands))
    );

    // Non-admin rejected
    let stranger = Address::generate(&h.env);
    assert_eq!(
        h.oracle.try_set_asset(
            &stranger,
            &h.xlm_stellar,
            &AssetConfig {
                sources: one,
                max_age_s: 900,
                band_ok_bps: 100,
                band_warn_bps: 300,
                min_agree: 1,
            }
        ),
        Err(Ok(Error::NotAdmin))
    );

    // Admin rotation works
    let new_admin = Address::generate(&h.env);
    h.oracle.set_admin(&h.admin, &new_admin);
    assert_eq!(h.oracle.admin(), new_admin);
    assert_eq!(
        h.oracle.try_set_admin(&h.admin, &h.admin),
        Err(Ok(Error::NotAdmin))
    );

    // `Asset::Other` works alongside `Asset::Stellar`
    let s1 = make_sep40(&h.env, &h.xlm_sym, 1002 * D14 / 1000, NOW);
    let two = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
    ];
    let other_xlm = Asset::Other(h.xlm_sym.clone());
    h.oracle.set_asset(&new_admin, &other_xlm, &default_cfg(two));
    assert_eq!(h.oracle.tier(&other_xlm), TIER_GREEN);
    assert_eq!(h.oracle.lastprice(&other_xlm).unwrap().price, 1001 * D14 / 1000);
    // Still unconfigured for Stellar key
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar), None);
}

// 10. Property-style test: across 60 deterministic pseudo-random multi-source scenarios,
//     (a) output price always lies within [min(agreeing), max(agreeing)], and
//     (b) tier is NEVER GREEN if any outlier was excluded.
#[test]
fn property_median_bounds_and_tier_invariants() {
    let h = setup();
    let s0 = h.env.register(MockSep40, ());
    let s1 = h.env.register(MockSep40, ());
    let s2 = h.env.register(MockSep40, ());
    let s3 = h.env.register(MockSep40, ());
    let c = [
        MockSep40Client::new(&h.env, &s0),
        MockSep40Client::new(&h.env, &s1),
        MockSep40Client::new(&h.env, &s2),
        MockSep40Client::new(&h.env, &s3),
    ];
    for cl in &c {
        cl.set_decimals(&14);
    }

    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s2.clone(), key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s3.clone(), key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));

    let base: i128 = 11_400_000_000_000; // ~$0.114
    let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
    let mut next_u64 = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };

    for _case in 0..60 {
        for cl in &c {
            let r = next_u64() % 100;
            let (price, ts) = if r < 60 {
                // Near market: -2% .. +2%
                let bps = ((next_u64() % 401) as i128) - 200;
                (base * (10_000 + bps) / 10_000, NOW - (next_u64() % 600))
            } else if r < 80 {
                // Outlier: 5x or -60%
                let p = if r % 2 == 0 { base * 5 } else { base * 4 / 10 };
                (p, NOW - 10)
            } else {
                // Stale
                (base, NOW - 2_000)
            };
            cl.set_price(&Asset::Other(h.xlm_sym.clone()), &price, &ts);
        }

        let tier = h.oracle.tier(&h.xlm_stellar);
        let maybe_pd = h.oracle.lastprice(&h.xlm_stellar);
        let qs = h.oracle.quotes(&h.xlm_stellar);

        let mut agree_min = i128::MAX;
        let mut agree_max = i128::MIN;
        let mut agree_count = 0u32;
        let mut any_outlier = false;
        for i in 0..qs.len() {
            let q = qs.get(i).unwrap();
            if q.status == STATUS_USED {
                agree_count += 1;
                if q.price_14 < agree_min {
                    agree_min = q.price_14;
                }
                if q.price_14 > agree_max {
                    agree_max = q.price_14;
                }
            } else if q.status == STATUS_OUTLIER {
                any_outlier = true;
            }
        }

        if tier == TIER_RED {
            assert!(maybe_pd.is_none());
            assert!(agree_count < 2);
        } else {
            let pd = maybe_pd.unwrap();
            assert!(agree_count >= 2);
            assert!(pd.price >= agree_min && pd.price <= agree_max);
            if any_outlier {
                assert_ne!(tier, TIER_GREEN);
            }
        }
    }
}

#[test]
fn spreads_between_1_and_3_percent_are_amber() {
    let h = setup();
    let s0 = make_sep40(&h.env, &h.xlm_sym, 1000 * D14 / 1000, NOW - 10);
    let s1 = make_sep40(&h.env, &h.xlm_sym, 1015 * D14 / 1000, NOW - 10); // 1.5% spread
    let sources = vec![
        &h.env,
        SourceCfg { kind: SOURCE_SEP40, contract: s0, key: h.xlm_sym.clone() },
        SourceCfg { kind: SOURCE_SEP40, contract: s1, key: h.xlm_sym.clone() },
    ];
    h.oracle.set_asset(&h.admin, &h.xlm_stellar, &default_cfg(sources));
    assert_eq!(h.oracle.tier(&h.xlm_stellar), TIER_AMBER);
    assert_eq!(h.oracle.lastprice(&h.xlm_stellar).unwrap().price, 10075 * D14 / 10000);
}
