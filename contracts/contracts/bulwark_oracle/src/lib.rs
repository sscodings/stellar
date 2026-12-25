#![no_std]

//! Bulwark Oracle — a SEP-40-compatible multi-source aggregating oracle for Blend pools.
//!
//! Reads prices from several independent on-chain oracles (SEP-40 feeds, RedStone
//! multi-feed adapters, and Chainlink Data Feeds proxy), normalizes them to 14
//! decimals and second timestamps, drops stale or failing quotes, finds the agreeing
//! median cluster, excludes outliers, and classifies confidence as GREEN (0),
//! AMBER (1), or RED (2).
//!
//! When fewer than `min_agree` fresh agreeing sources remain (tier RED), `lastprice`
//! returns `None` so dependent lending pools refuse price-dependent actions.
//! Otherwise, `lastprice` reports the median agreeing price and the **oldest**
//! timestamp among the agreeing (used) quotes (conservative freshness).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, vec, xdr::ToXdr, Address,
    BytesN, Env, IntoVal, String, Symbol, Val, Vec, I256, U256,
};

/// Output precision (matches Reflector external oracle).
pub const DECIMALS: u32 = 14;
/// Reporting resolution in seconds (matches Reflector and Blend defaults).
pub const RESOLUTION: u32 = 300;
/// Maximum allowed clock skew ahead of the current ledger timestamp (seconds).
pub const MAX_FUTURE_SKEW_S: u64 = 120;
/// Basis-points denominator (100% = 10_000 bps).
pub const BPS_DENOM: u128 = 10_000;
/// Default decimals for RedStone multi-feed adapter (`CBIHT4...`), which exposes no `decimals()`.
pub const DEFAULT_REDSTONE_DECIMALS: u32 = 8;
/// Decimals requested from Chainlink Data Feeds proxy (`latest_round(data_id, 18)`).
pub const CHAINLINK_DECIMALS: u32 = 18;
/// Maximum decimal exponent we will normalize against to avoid excessive scaling.
pub const MAX_SOURCE_DECIMALS: u32 = 38;
/// Maximum number of sources allowed in a single asset config (keeps read-time gas bounded).
pub const MAX_SOURCES: u32 = 16;

// Source kinds
pub const SOURCE_SEP40: u32 = 0;
pub const SOURCE_REDSTONE: u32 = 1;
pub const SOURCE_CHAINLINK: u32 = 2;

// Confidence tiers
pub const TIER_GREEN: u32 = 0;
pub const TIER_AMBER: u32 = 1;
pub const TIER_RED: u32 = 2;

// Per-quote statuses
pub const STATUS_USED: u32 = 0;
pub const STATUS_STALE: u32 = 1;
pub const STATUS_OUTLIER: u32 = 2;
pub const STATUS_UNAVAILABLE: u32 = 3;

/// SEP-40 Asset enum (exact XDR match with Reflector and Blend).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 PriceData struct (exact XDR match with Reflector and Blend).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// Mirror of RedStone multi-feed adapter `PriceData` (alphabetical field order).
/// Timestamps are in milliseconds on-chain.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RedStonePriceData {
    pub package_timestamp: u64,
    pub price: U256,
    pub write_timestamp: u64,
}

/// Mirror of Chainlink Data Feeds proxy `Round` struct (alphabetical field order).
/// Verified on testnet `CBUF6I...`: `answer: i256`, `round_id: u64`, `timestamp: u64` (seconds).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ChainlinkRound {
    pub answer: I256,
    pub round_id: u64,
    pub timestamp: u64,
}

/// Configuration for a single upstream price source.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceCfg {
    /// 0 = SEP-40 oracle (`lastprice(Asset::Other(key))`),
    /// 1 = RedStone adapter (`read_price_data(vec![key_string])`),
    /// 2 = Chainlink proxy (`latest_round(data_id, 18)`).
    pub kind: u32,
    pub contract: Address,
    pub key: Symbol,
    /// Required 32-byte feed ID for Chainlink (`kind == 2`); must be `None` for kinds 0 and 1.
    pub data_id: Option<BytesN<32>>,
    /// Optional per-source max age in seconds; overrides `AssetConfig::max_age_s` when set.
    pub max_age_s: Option<u64>,
}

/// Per-asset aggregation configuration.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AssetConfig {
    pub sources: Vec<SourceCfg>,
    pub max_age_s: u64,
    pub band_ok_bps: u32,
    pub band_warn_bps: u32,
    pub min_agree: u32,
}

/// Read-view diagnostics for a single upstream source.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct QuoteInfo {
    pub source_index: u32,
    pub price_14: i128,
    pub timestamp_s: u64,
    /// 0 = used, 1 = stale, 2 = outlier-excluded, 3 = unavailable/error
    pub status: u32,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    AssetCfg(Asset),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotAdmin = 1,
    EmptySources = 2,
    TooManySources = 3,
    InvalidMinAgree = 4,
    InvalidMaxAge = 5,
    InvalidBands = 6,
    InvalidSourceKind = 7,
    InvalidDataId = 8,
}

struct Evaluation {
    price_data: Option<PriceData>,
    tier: u32,
    quotes: Vec<QuoteInfo>,
}

#[contract]
pub struct BulwarkOracle;

#[contractimpl]
impl BulwarkOracle {
    /// Initialize the oracle with an admin address.
    pub fn __constructor(env: Env, admin: Address) {
        env.storage().instance().set(&DataKey::Admin, &admin);
    }

    /// Return the current admin address.
    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set")
    }

    /// Transfer admin rights to `new_admin`.
    pub fn set_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        Ok(())
    }

    /// Configure upstream sources and aggregation bands for an asset.
    /// Blend calls `lastprice` with `Asset::Stellar(<token>)`; register that key
    /// and optionally `Asset::Other(<sym>)` for convenience.
    pub fn set_asset(
        env: Env,
        admin: Address,
        asset: Asset,
        cfg: AssetConfig,
    ) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        validate_config(&cfg)?;
        env.storage()
            .persistent()
            .set(&DataKey::AssetCfg(asset), &cfg);
        Ok(())
    }

    /// Read the stored configuration for an asset, if any.
    pub fn get_asset(env: Env, asset: Asset) -> Option<AssetConfig> {
        env.storage().persistent().get(&DataKey::AssetCfg(asset))
    }

    /// SEP-40 `decimals`: always 14.
    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    /// SEP-40 `resolution`: 300 seconds.
    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION
    }

    /// SEP-40 `lastprice`. Strictly read-only (no storage writes).
    /// Returns `None` when the asset is unconfigured or the tier is RED.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        evaluate(&env, &asset).price_data
    }

    /// Confidence tier for an asset: 0 = GREEN, 1 = AMBER, 2 = RED.
    pub fn tier(env: Env, asset: Asset) -> u32 {
        evaluate(&env, &asset).tier
    }

    /// Per-source normalized quotes and status codes for the dashboard.
    pub fn quotes(env: Env, asset: Asset) -> Vec<QuoteInfo> {
        evaluate(&env, &asset).quotes
    }

    fn require_admin(env: &Env, caller: &Address) -> Result<(), Error> {
        caller.require_auth();
        let stored: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .ok_or(Error::NotAdmin)?;
        if *caller != stored {
            return Err(Error::NotAdmin);
        }
        Ok(())
    }
}

fn validate_config(cfg: &AssetConfig) -> Result<(), Error> {
    if cfg.sources.is_empty() {
        return Err(Error::EmptySources);
    }
    if cfg.sources.len() > MAX_SOURCES {
        return Err(Error::TooManySources);
    }
    if cfg.min_agree == 0 || cfg.min_agree > cfg.sources.len() {
        return Err(Error::InvalidMinAgree);
    }
    if cfg.max_age_s == 0 {
        return Err(Error::InvalidMaxAge);
    }
    if cfg.band_ok_bps > cfg.band_warn_bps || cfg.band_warn_bps > BPS_DENOM as u32 {
        return Err(Error::InvalidBands);
    }
    for i in 0..cfg.sources.len() {
        if let Some(src) = cfg.sources.get(i) {
            match src.kind {
                SOURCE_SEP40 | SOURCE_REDSTONE => {
                    if src.data_id.is_some() {
                        return Err(Error::InvalidDataId);
                    }
                }
                SOURCE_CHAINLINK => {
                    if src.data_id.is_none() {
                        return Err(Error::InvalidDataId);
                    }
                }
                _ => return Err(Error::InvalidSourceKind),
            }
            if src.max_age_s == Some(0) {
                return Err(Error::InvalidMaxAge);
            }
        }
    }
    Ok(())
}

fn evaluate(env: &Env, asset: &Asset) -> Evaluation {
    let empty_quotes = Vec::new(env);
    let Some(cfg) = env
        .storage()
        .persistent()
        .get::<DataKey, AssetConfig>(&DataKey::AssetCfg(asset.clone()))
    else {
        return Evaluation {
            price_data: None,
            tier: TIER_RED,
            quotes: empty_quotes,
        };
    };

    let now = env.ledger().timestamp();
    let n = cfg.sources.len();
    let mut quotes: Vec<QuoteInfo> = Vec::new(env);
    let mut fresh_prices: [i128; MAX_SOURCES as usize] = [0; MAX_SOURCES as usize];
    let mut fresh_count: usize = 0;

    for i in 0..n {
        let Some(src) = cfg.sources.get(i) else {
            quotes.push_back(QuoteInfo {
                source_index: i,
                price_14: 0,
                timestamp_s: 0,
                status: STATUS_UNAVAILABLE,
            });
            continue;
        };

        let Some((price_14, timestamp_s)) = fetch_source(env, &src) else {
            quotes.push_back(QuoteInfo {
                source_index: i,
                price_14: 0,
                timestamp_s: 0,
                status: STATUS_UNAVAILABLE,
            });
            continue;
        };

        let max_age_s = src.max_age_s.unwrap_or(cfg.max_age_s);
        let is_future = timestamp_s.saturating_sub(now) > MAX_FUTURE_SKEW_S;
        let is_stale = now.saturating_sub(timestamp_s) > max_age_s;
        if is_future || is_stale {
            quotes.push_back(QuoteInfo {
                source_index: i,
                price_14,
                timestamp_s,
                status: STATUS_STALE,
            });
            continue;
        }

        if fresh_count < MAX_SOURCES as usize {
            fresh_prices[fresh_count] = price_14;
            fresh_count += 1;
        }
        quotes.push_back(QuoteInfo {
            source_index: i,
            price_14,
            timestamp_s,
            status: STATUS_USED,
        });
    }

    if (fresh_count as u32) < cfg.min_agree {
        return Evaluation {
            price_data: None,
            tier: TIER_RED,
            quotes,
        };
    }

    let initial_median = median_of(&mut fresh_prices[..fresh_count]);

    // Classify outliers relative to the fresh-quote median.
    let mut agree_prices: [i128; MAX_SOURCES as usize] = [0; MAX_SOURCES as usize];
    let mut agree_count: usize = 0;
    let mut any_outlier = false;
    let mut oldest_ts: u64 = u64::MAX;

    for i in 0..quotes.len() {
        let Some(mut q) = quotes.get(i) else {
            continue;
        };
        if q.status != STATUS_USED {
            continue;
        }
        let diff = abs_diff(q.price_14, initial_median);
        if exceeds_bps(diff, initial_median as u128, cfg.band_warn_bps) {
            q.status = STATUS_OUTLIER;
            quotes.set(i, q);
            any_outlier = true;
        } else {
            if agree_count < MAX_SOURCES as usize {
                agree_prices[agree_count] = q.price_14;
                agree_count += 1;
            }
            if q.timestamp_s < oldest_ts {
                oldest_ts = q.timestamp_s;
            }
        }
    }

    if (agree_count as u32) < cfg.min_agree {
        return Evaluation {
            price_data: None,
            tier: TIER_RED,
            quotes,
        };
    }

    let final_median = median_of(&mut agree_prices[..agree_count]);
    let agree_min = agree_prices[0];
    let agree_max = agree_prices[agree_count - 1];
    let spread = abs_diff(agree_max, agree_min);

    let tier = if !any_outlier && !exceeds_bps(spread, final_median as u128, cfg.band_ok_bps) {
        TIER_GREEN
    } else {
        TIER_AMBER
    };

    Evaluation {
        price_data: Some(PriceData {
            price: final_median,
            timestamp: oldest_ts,
        }),
        tier,
        quotes,
    }
}

fn fetch_source(env: &Env, src: &SourceCfg) -> Option<(i128, u64)> {
    match src.kind {
        SOURCE_SEP40 => fetch_sep40(env, &src.contract, &src.key),
        SOURCE_REDSTONE => fetch_redstone(env, &src.contract, &src.key),
        SOURCE_CHAINLINK => {
            let data_id = src.data_id.as_ref()?;
            fetch_chainlink(env, &src.contract, data_id)
        }
        _ => None,
    }
}

fn fetch_chainlink(env: &Env, contract: &Address, data_id: &BytesN<32>) -> Option<(i128, u64)> {
    let latest_fn = Symbol::new(env, "latest_round");
    let args: Vec<Val> = vec![env, data_id.into_val(env), CHAINLINK_DECIMALS.into_val(env)];
    let res = env.try_invoke_contract::<ChainlinkRound, soroban_sdk::Error>(
        contract, &latest_fn, args,
    );
    let round = match res {
        Ok(Ok(r)) => r,
        _ => return None,
    };

    if round.timestamp == 0 {
        return None;
    }

    // Reject negative, zero, or > i128::MAX answers safely (status = unavailable).
    let raw_i128 = round.answer.to_i128()?;
    let price_14 = normalize_to_14(raw_i128, CHAINLINK_DECIMALS)?;
    Some((price_14, round.timestamp))
}

fn fetch_sep40(env: &Env, contract: &Address, key: &Symbol) -> Option<(i128, u64)> {
    let dec_fn = symbol_short!("decimals");
    let dec_res = env.try_invoke_contract::<u32, soroban_sdk::Error>(
        contract,
        &dec_fn,
        Vec::new(env),
    );
    let src_decimals = match dec_res {
        Ok(Ok(d)) => d,
        _ => return None,
    };

    let last_fn = symbol_short!("lastprice");
    let asset = Asset::Other(key.clone());
    let args: Vec<Val> = vec![env, asset.into_val(env)];
    let price_res = env.try_invoke_contract::<Option<PriceData>, soroban_sdk::Error>(
        contract, &last_fn, args,
    );
    let pd = match price_res {
        Ok(Ok(Some(data))) => data,
        _ => return None,
    };

    if pd.timestamp == 0 {
        return None;
    }
    let price_14 = normalize_to_14(pd.price, src_decimals)?;
    Some((price_14, pd.timestamp))
}

fn fetch_redstone(env: &Env, contract: &Address, key: &Symbol) -> Option<(i128, u64)> {
    let feed_id = symbol_to_string(env, key)?;
    let feed_ids: Vec<String> = vec![env, feed_id];
    let read_fn = Symbol::new(env, "read_price_data");
    let args: Vec<Val> = vec![env, feed_ids.into_val(env)];

    let res = env.try_invoke_contract::<Vec<RedStonePriceData>, soroban_sdk::Error>(
        contract, &read_fn, args,
    );
    let list = match res {
        Ok(Ok(v)) => v,
        _ => return None,
    };
    if list.len() != 1 {
        return None;
    }
    let pd = list.get(0)?;

    // Use `package_timestamp` (ms when RedStone providers signed the observation),
    // NOT `write_timestamp` (when a relayer pushed it on-chain).
    if pd.package_timestamp == 0 {
        return None;
    }
    let timestamp_s = pd.package_timestamp / 1000;

    // RedStone multi-feed adapter (CBIHT4...) exposes no `decimals()` method, while
    // per-feed contracts expose `decimals() -> u64`. Default to 8 when absent.
    let src_decimals = read_optional_decimals(env, contract).unwrap_or(DEFAULT_REDSTONE_DECIMALS);

    let raw_u128 = pd.price.to_u128()?;
    let raw_i128 = i128::try_from(raw_u128).ok()?;
    let price_14 = normalize_to_14(raw_i128, src_decimals)?;
    Some((price_14, timestamp_s))
}

fn read_optional_decimals(env: &Env, contract: &Address) -> Option<u32> {
    let dec_fn = symbol_short!("decimals");
    if let Ok(Ok(d)) =
        env.try_invoke_contract::<u64, soroban_sdk::Error>(contract, &dec_fn, Vec::new(env))
    {
        return u32::try_from(d).ok();
    }
    if let Ok(Ok(d)) =
        env.try_invoke_contract::<u32, soroban_sdk::Error>(contract, &dec_fn, Vec::new(env))
    {
        return Some(d);
    }
    None
}

/// Normalize a strictly positive price from `src_decimals` to 14 decimals using checked math.
fn normalize_to_14(raw: i128, src_decimals: u32) -> Option<i128> {
    if raw <= 0 || src_decimals > MAX_SOURCE_DECIMALS {
        return None;
    }
    if src_decimals == DECIMALS {
        return Some(raw);
    }
    if src_decimals < DECIMALS {
        let diff = DECIMALS - src_decimals;
        let factor = 10_i128.checked_pow(diff)?;
        raw.checked_mul(factor)
    } else {
        let diff = src_decimals - DECIMALS;
        let factor = 10_i128.checked_pow(diff)?;
        let scaled = raw / factor;
        if scaled <= 0 {
            None
        } else {
            Some(scaled)
        }
    }
}

/// Convert a Soroban `Symbol` into a `String` using its canonical XDR encoding:
/// `[0..4] = ScValTag::Symbol (15)`, `[4..8] = big-endian length`, `[8..8+len] = ASCII bytes`.
fn symbol_to_string(env: &Env, sym: &Symbol) -> Option<String> {
    let xdr = sym.to_xdr(env);
    if xdr.len() < 8 {
        return None;
    }
    let tag = u32::from_be_bytes([xdr.get(0)?, xdr.get(1)?, xdr.get(2)?, xdr.get(3)?]);
    if tag != 15 {
        return None;
    }
    let len = u32::from_be_bytes([xdr.get(4)?, xdr.get(5)?, xdr.get(6)?, xdr.get(7)?]);
    if len == 0 || len > 32 || 8 + len > xdr.len() {
        return None;
    }
    let mut buf = [0u8; 32];
    for i in 0..len {
        buf[i as usize] = xdr.get(8 + i)?;
    }
    Some(String::from_bytes(env, &buf[..len as usize]))
}

/// Insertion-sort `slice` ascending and return its overflow-safe median.
/// For even counts, returns `a + (b - a) / 2` (floor midpoint between the two middle values).
fn median_of(slice: &mut [i128]) -> i128 {
    let len = slice.len();
    for i in 1..len {
        let key = slice[i];
        let mut j = i;
        while j > 0 && slice[j - 1] > key {
            slice[j] = slice[j - 1];
            j -= 1;
        }
        slice[j] = key;
    }
    let mid = len / 2;
    if len % 2 == 1 {
        slice[mid]
    } else {
        let a = slice[mid - 1];
        let b = slice[mid];
        a + (b - a) / 2
    }
}

fn abs_diff(a: i128, b: i128) -> u128 {
    if a >= b {
        a.wrapping_sub(b) as u128
    } else {
        b.wrapping_sub(a) as u128
    }
}

/// Exact overflow-free test for `diff / reference > bps / 10_000`.
fn exceeds_bps(diff: u128, reference: u128, bps: u32) -> bool {
    let lhs = mul_u128(diff, BPS_DENOM);
    let rhs = mul_u128(reference, bps as u128);
    lhs > rhs
}

/// Full 128x128 -> 256-bit unsigned multiply returning `(hi, lo)`.
fn mul_u128(a: u128, b: u128) -> (u128, u128) {
    let mask = u64::MAX as u128;
    let a_lo = a & mask;
    let a_hi = a >> 64;
    let b_lo = b & mask;
    let b_hi = b >> 64;

    let lo_lo = a_lo * b_lo;
    let lo_hi = a_lo * b_hi;
    let hi_lo = a_hi * b_lo;
    let hi_hi = a_hi * b_hi;

    let mid = (lo_lo >> 64) + (lo_hi & mask) + (hi_lo & mask);
    let lo = (lo_lo & mask) | ((mid & mask) << 64);
    let hi = hi_hi + (lo_hi >> 64) + (hi_lo >> 64) + (mid >> 64);
    (hi, lo)
}

#[cfg(test)]
mod test;
