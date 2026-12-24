#![no_std]

//! Bulwark Shield Account — single-owner smart account that owns a Blend v2
//! position and lets any keeper execute bounded `Repay`-only rescues when
//! health factor drops below `trigger_hf`, protected by both a pre-funded
//! reserve and a rolling 24-hour spend cap (`repay + tip <= daily_cap`).

use soroban_sdk::{
    auth::{ContractContext, InvokerContractAuthEntry, SubContractInvocation},
    contract, contracterror, contractevent, contractimpl, contracttype, symbol_short,
    token::TokenClient, vec, Address, Env, IntoVal, Map, Symbol, Val, Vec, U256,
};

pub const SCALAR_7: i128 = 10_000_000;
pub const SCALAR_12: i128 = 1_000_000_000_000;
pub const BPS_DENOM: i128 = 10_000;
pub const MAX_TIP_BPS: u32 = 100;
pub const MIN_TRIGGER_HF: i128 = 11_000_000; // 1.10 (7 decimals)
pub const WINDOW_DURATION_S: u64 = 86_400; // 24 hours

pub const REQ_SUPPLY_COLLATERAL: u32 = 2;
pub const REQ_WITHDRAW_COLLATERAL: u32 = 3;
pub const REQ_BORROW: u32 = 4;
pub const REQ_REPAY: u32 = 5;
pub const REQ_DELETE_LIQUIDATION_AUCTION: u32 = 9;

/// SEP-40 Asset enum (XDR-compatible with Reflector, Bulwark, and Blend).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

/// SEP-40 PriceData struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

/// Blend v2 Request struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Request {
    pub request_type: u32,
    pub address: Address,
    pub amount: i128,
}

/// Blend v2 Positions struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Positions {
    pub liabilities: Map<u32, i128>,
    pub collateral: Map<u32, i128>,
    pub supply: Map<u32, i128>,
}

/// Blend v2 ReserveConfig struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveConfig {
    pub index: u32,
    pub decimals: u32,
    pub c_factor: u32,
    pub l_factor: u32,
    pub util: u32,
    pub max_util: u32,
    pub r_base: u32,
    pub r_one: u32,
    pub r_two: u32,
    pub r_three: u32,
    pub reactivity: u32,
    pub supply_cap: i128,
    pub enabled: bool,
}

/// Blend v2 ReserveData struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ReserveData {
    pub d_rate: i128,
    pub b_rate: i128,
    pub ir_mod: i128,
    pub b_supply: i128,
    pub d_supply: i128,
    pub backstop_credit: i128,
    pub last_time: u64,
}

/// Blend v2 Reserve struct.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Reserve {
    pub asset: Address,
    pub config: ReserveConfig,
    pub data: ReserveData,
    pub scalar: i128,
}

/// Immutable & mutable Shield configuration.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShieldConfig {
    pub owner: Address,
    pub pool: Address,
    pub oracle: Address,
    pub repay_asset: Address,
    pub trigger_hf: i128,
    pub target_hf: i128,
    pub max_repay: i128,
    pub tip_bps: u32,
    pub daily_cap: i128,
}

/// Event emitted on every `defend` call.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DefendEvent {
    #[topic]
    pub keeper: Address,
    pub repaid: i128,
    pub tip: i128,
    pub hf_before: Option<i128>,
    pub hf_after: Option<i128>,
    pub oracle_tier: Option<u32>,
    pub spent_in_window: i128,
    pub remaining_cap: i128,
}

/// Return value of `defend`.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DefendResult {
    pub repaid: i128,
    pub tip: i128,
    pub hf_before: Option<i128>,
    pub hf_after: Option<i128>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Config,
    Reserve,
    Paused,
    WindowStart,
    WindowSpent,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidParams = 1,
    TipTooHigh = 2,
    InvalidAmount = 3,
    Paused = 4,
    OracleUnavailable = 5,
    EmptyReserve = 6,
    InsufficientReserve = 7,
    RepayAssetNotInPool = 8,
    MathOverflow = 9,
    CapReached = 10,
}

struct PositionSummary {
    collateral_base: i128,
    liability_base: i128,
    repay_debt_underlying: i128,
    repay_l_factor: u32,
    repay_scalar: i128,
    repay_price: i128,
    worst_tier: Option<u32>,
}

#[contract]
pub struct ShieldAccount;

#[contractimpl]
impl ShieldAccount {
    /// Initialize the Shield Account for a single owner and Blend v2 pool.
    #[allow(clippy::too_many_arguments)]
    pub fn __constructor(
        env: Env,
        owner: Address,
        pool: Address,
        oracle: Address,
        repay_asset: Address,
        trigger_hf: i128,
        target_hf: i128,
        max_repay: i128,
        tip_bps: u32,
        daily_cap: i128,
    ) -> Result<(), Error> {
        Self::validate_params(trigger_hf, target_hf, max_repay, tip_bps, daily_cap)?;
        let cfg = ShieldConfig {
            owner,
            pool,
            oracle,
            repay_asset,
            trigger_hf,
            target_hf,
            max_repay,
            tip_bps,
            daily_cap,
        };
        env.storage().instance().set(&DataKey::Config, &cfg);
        env.storage().instance().set(&DataKey::Reserve, &0i128);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage()
            .instance()
            .set(&DataKey::WindowStart, &env.ledger().timestamp());
        env.storage().instance().set(&DataKey::WindowSpent, &0i128);
        Ok(())
    }

    // ---- View functions ----

    pub fn get_config(env: Env) -> ShieldConfig {
        Self::load_config(&env)
    }

    pub fn get_reserve(env: Env) -> i128 {
        env.storage().instance().get(&DataKey::Reserve).unwrap_or(0)
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&DataKey::Paused).unwrap_or(false)
    }

    /// Total `repay + tip` spent by `defend()` in the current active 24-hour window.
    /// Returns `0` once the previous window has expired.
    pub fn spent_in_window(env: Env) -> i128 {
        let (spent, _start, _expired) = Self::current_window(&env);
        spent
    }

    /// Remaining `repay + tip` budget in the current 24-hour window.
    pub fn remaining_cap(env: Env) -> i128 {
        let cfg = Self::load_config(&env);
        let (spent, _start, _expired) = Self::current_window(&env);
        cfg.daily_cap.saturating_sub(spent).max(0)
    }

    /// Timestamp (seconds) when the current 24-hour spend window resets.
    /// If the previous window already expired, returns `now + 86_400`.
    pub fn window_resets_at(env: Env) -> u64 {
        let (_spent, start, expired) = Self::current_window(&env);
        if expired {
            env.ledger().timestamp().saturating_add(WINDOW_DURATION_S)
        } else {
            start.saturating_add(WINDOW_DURATION_S)
        }
    }

    /// Compute the Shield's current health factor (7 decimals).
    /// Returns `Ok(None)` when the Shield has zero debt, or `Err(OracleUnavailable)` if RED.
    pub fn health(env: Env) -> Result<Option<i128>, Error> {
        let cfg = Self::load_config(&env);
        let summary = Self::compute_position_summary(&env, &cfg)?;
        Ok(Self::hf_from_summary(&env, &summary))
    }

    // ---- Owner-only functions ----

    pub fn supply_collateral(env: Env, asset: Address, amount: i128) -> Result<Positions, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let shield = env.current_contract_address();
        TokenClient::new(&env, &asset).transfer(&cfg.owner, &shield, &amount);
        Ok(Self::pool_submit(
            &env,
            &cfg.pool,
            &shield,
            &shield,
            &shield,
            REQ_SUPPLY_COLLATERAL,
            &asset,
            amount,
        ))
    }

    pub fn borrow(env: Env, asset: Address, amount: i128) -> Result<Positions, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let shield = env.current_contract_address();
        Ok(Self::pool_submit(
            &env,
            &cfg.pool,
            &shield,
            &shield,
            &cfg.owner,
            REQ_BORROW,
            &asset,
            amount,
        ))
    }

    /// Owner-initiated repay. Does NOT count against the 24-hour `defend()` spend cap.
    /// Excess tokens above actual debt are refunded directly to `owner`.
    pub fn repay(env: Env, asset: Address, amount: i128) -> Result<Positions, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let shield = env.current_contract_address();
        let token = TokenClient::new(&env, &asset);
        let bal_before = token.balance(&shield);
        token.transfer(&cfg.owner, &shield, &amount);
        let positions = Self::pool_submit(
            &env,
            &cfg.pool,
            &shield,
            &shield,
            &shield,
            REQ_REPAY,
            &asset,
            amount,
        );
        let bal_after = token.balance(&shield);
        if bal_after > bal_before {
            token.transfer(&shield, &cfg.owner, &(bal_after - bal_before));
        }
        Ok(positions)
    }

    pub fn withdraw_collateral(env: Env, asset: Address, amount: i128) -> Result<Positions, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let shield = env.current_contract_address();
        Ok(Self::pool_submit(
            &env,
            &cfg.pool,
            &shield,
            &shield,
            &cfg.owner,
            REQ_WITHDRAW_COLLATERAL,
            &asset,
            amount,
        ))
    }

    pub fn deposit_reserve(env: Env, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let shield = env.current_contract_address();
        TokenClient::new(&env, &cfg.repay_asset).transfer(&cfg.owner, &shield, &amount);
        let current = Self::get_reserve(env.clone());
        let next = current.checked_add(amount).ok_or(Error::MathOverflow)?;
        env.storage().instance().set(&DataKey::Reserve, &next);
        Ok(next)
    }

    pub fn withdraw_reserve(env: Env, amount: i128) -> Result<i128, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let cfg = Self::require_owner(&env)?;
        let current = Self::get_reserve(env.clone());
        if amount > current {
            return Err(Error::InsufficientReserve);
        }
        let next = current - amount;
        env.storage().instance().set(&DataKey::Reserve, &next);
        let shield = env.current_contract_address();
        TokenClient::new(&env, &cfg.repay_asset).transfer(&shield, &cfg.owner, &amount);
        Ok(next)
    }

    pub fn set_params(
        env: Env,
        trigger_hf: i128,
        target_hf: i128,
        max_repay: i128,
        tip_bps: u32,
        daily_cap: i128,
    ) -> Result<(), Error> {
        Self::validate_params(trigger_hf, target_hf, max_repay, tip_bps, daily_cap)?;
        let mut cfg = Self::require_owner(&env)?;
        cfg.trigger_hf = trigger_hf;
        cfg.target_hf = target_hf;
        cfg.max_repay = max_repay;
        cfg.tip_bps = tip_bps;
        cfg.daily_cap = daily_cap;
        env.storage().instance().set(&DataKey::Config, &cfg);
        Ok(())
    }

    pub fn pause(env: Env) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().set(&DataKey::Paused, &true);
        Ok(())
    }

    pub fn unpause(env: Env) -> Result<(), Error> {
        Self::require_owner(&env)?;
        env.storage().instance().set(&DataKey::Paused, &false);
        Ok(())
    }

    // ---- Permissionless keeper rescue ----

    /// Defend the Shield's Blend position by repaying `repay_asset` debt from the
    /// pre-funded reserve when health factor < `trigger_hf`.
    /// Enforces `repay + tip <= reserve`, `repay <= max_repay`, and
    /// `spent_in_window + repay + tip <= daily_cap`.
    pub fn defend(env: Env, keeper: Address) -> Result<DefendResult, Error> {
        keeper.require_auth();

        if Self::is_paused(env.clone()) {
            return Err(Error::Paused);
        }

        let reserve = Self::get_reserve(env.clone());
        if reserve <= 0 {
            return Err(Error::EmptyReserve);
        }

        let cfg = Self::load_config(&env);
        let summary = Self::compute_position_summary(&env, &cfg)?;
        let hf_before = Self::hf_from_summary(&env, &summary);
        let (spent_now, win_start, win_expired) = Self::current_window(&env);
        let rem_cap = cfg.daily_cap.saturating_sub(spent_now).max(0);

        // Do nothing unless health factor is strictly below trigger_hf.
        let should_defend = match hf_before {
            Some(hf) => hf < cfg.trigger_hf,
            None => false,
        };

        if !should_defend {
            DefendEvent {
                keeper,
                repaid: 0,
                tip: 0,
                hf_before,
                hf_after: hf_before,
                oracle_tier: summary.worst_tier,
                spent_in_window: spent_now,
                remaining_cap: rem_cap,
            }
            .publish(&env);
            return Ok(DefendResult {
                repaid: 0,
                tip: 0,
                hf_before,
                hf_after: hf_before,
            });
        }

        if summary.repay_debt_underlying <= 0 {
            return Err(Error::RepayAssetNotInPool);
        }

        if rem_cap <= 0 {
            return Err(Error::CapReached);
        }

        // Target liability_base = collateral_base * SCALAR_7 / target_hf (floor).
        let target_liab_base =
            Self::mul_div_floor(&env, summary.collateral_base, SCALAR_7, cfg.target_hf)?;
        let delta_liab_base = summary.liability_base - target_liab_base;
        if delta_liab_base <= 0 {
            DefendEvent {
                keeper,
                repaid: 0,
                tip: 0,
                hf_before,
                hf_after: hf_before,
                oracle_tier: summary.worst_tier,
                spent_in_window: spent_now,
                remaining_cap: rem_cap,
            }
            .publish(&env);
            return Ok(DefendResult {
                repaid: 0,
                tip: 0,
                hf_before,
                hf_after: hf_before,
            });
        }

        // repay_needed = ceil(delta_liab_base * l_factor * scalar_repay / (SCALAR_7 * repay_price))
        let num_a = Self::mul_div_ceil(
            &env,
            delta_liab_base,
            summary.repay_l_factor as i128,
            SCALAR_7,
        )?;
        let repay_needed =
            Self::mul_div_ceil(&env, num_a, summary.repay_scalar, summary.repay_price)?;

        let mut repay = repay_needed
            .min(cfg.max_repay)
            .min(summary.repay_debt_underlying);

        // Fit both repay and keeper tip inside `reserve`.
        let max_repay_with_reserve = Self::mul_div_floor(
            &env,
            reserve,
            BPS_DENOM,
            BPS_DENOM + (cfg.tip_bps as i128),
        )?;
        repay = repay.min(max_repay_with_reserve);

        if repay <= 0 {
            return Err(Error::InsufficientReserve);
        }

        // Fit both repay and keeper tip inside the remaining 24-hour cap.
        let max_repay_with_cap = Self::mul_div_floor(
            &env,
            rem_cap,
            BPS_DENOM,
            BPS_DENOM + (cfg.tip_bps as i128),
        )?;
        repay = repay.min(max_repay_with_cap);

        if repay <= 0 {
            return Err(Error::CapReached);
        }

        let tip = Self::mul_div_floor(&env, repay, cfg.tip_bps as i128, BPS_DENOM)?;
        let total_spend = repay.checked_add(tip).ok_or(Error::MathOverflow)?;
        if total_spend > reserve {
            return Err(Error::InsufficientReserve);
        }
        if total_spend > rem_cap {
            return Err(Error::CapReached);
        }

        let shield = env.current_contract_address();
        let token = TokenClient::new(&env, &cfg.repay_asset);
        if token.balance(&shield) < total_spend {
            return Err(Error::InsufficientReserve);
        }

        // Update reserve and 24-hour spend window BEFORE external calls (CEI).
        let new_reserve = reserve - total_spend;
        let new_window_start = if win_expired {
            env.ledger().timestamp()
        } else {
            win_start
        };
        let new_spent = spent_now.checked_add(total_spend).ok_or(Error::MathOverflow)?;
        let new_rem_cap = cfg.daily_cap.saturating_sub(new_spent).max(0);

        env.storage().instance().set(&DataKey::Reserve, &new_reserve);
        env.storage()
            .instance()
            .set(&DataKey::WindowStart, &new_window_start);
        env.storage()
            .instance()
            .set(&DataKey::WindowSpent, &new_spent);

        // Repay-only path: send funds only to the pool (Repay) and keeper's tip.
        // If an open liquidation auction exists on the Shield, delete it in the same submit().
        let mut requests = vec![
            &env,
            Request {
                request_type: REQ_REPAY,
                address: cfg.repay_asset.clone(),
                amount: repay,
            },
        ];
        if Self::has_open_liquidation_auction(&env, &cfg.pool, &shield) {
            requests.push_back(Request {
                request_type: REQ_DELETE_LIQUIDATION_AUCTION,
                address: cfg.repay_asset.clone(),
                amount: 0,
            });
        }
        Self::pool_submit_requests(&env, &cfg.pool, &shield, &shield, &shield, requests);

        if tip > 0 {
            token.transfer(&shield, &keeper, &tip);
        }

        let after_summary = Self::compute_position_summary(&env, &cfg)?;
        let hf_after = Self::hf_from_summary(&env, &after_summary);

        DefendEvent {
            keeper,
            repaid: repay,
            tip,
            hf_before,
            hf_after,
            oracle_tier: after_summary.worst_tier.or(summary.worst_tier),
            spent_in_window: new_spent,
            remaining_cap: new_rem_cap,
        }
        .publish(&env);

        Ok(DefendResult {
            repaid: repay,
            tip,
            hf_before,
            hf_after,
        })
    }

    // ---- Internal helpers ----

    fn load_config(env: &Env) -> ShieldConfig {
        env.storage()
            .instance()
            .get(&DataKey::Config)
            .expect("shield not initialized")
    }

    fn require_owner(env: &Env) -> Result<ShieldConfig, Error> {
        let cfg = Self::load_config(env);
        cfg.owner.require_auth();
        Ok(cfg)
    }

    fn current_window(env: &Env) -> (i128, u64, bool) {
        let now = env.ledger().timestamp();
        let start: u64 = env
            .storage()
            .instance()
            .get(&DataKey::WindowStart)
            .unwrap_or(now);
        let expired = now >= start.saturating_add(WINDOW_DURATION_S);
        if expired {
            (0, now, true)
        } else {
            let spent: i128 = env
                .storage()
                .instance()
                .get(&DataKey::WindowSpent)
                .unwrap_or(0);
            (spent, start, false)
        }
    }

    fn validate_params(
        trigger_hf: i128,
        target_hf: i128,
        max_repay: i128,
        tip_bps: u32,
        daily_cap: i128,
    ) -> Result<(), Error> {
        if trigger_hf < MIN_TRIGGER_HF
            || target_hf < trigger_hf
            || max_repay <= 0
            || daily_cap <= 0
        {
            return Err(Error::InvalidParams);
        }
        if tip_bps > MAX_TIP_BPS {
            return Err(Error::TipTooHigh);
        }
        Ok(())
    }

    fn has_open_liquidation_auction(env: &Env, pool: &Address, user: &Address) -> bool {
        let args: Vec<Val> = vec![env, 0u32.into_val(env), user.into_val(env)];
        let res = env.try_invoke_contract::<Val, soroban_sdk::Error>(
            pool,
            &Symbol::new(env, "get_auction"),
            args,
        );
        matches!(res, Ok(Ok(_)))
    }

    #[allow(clippy::too_many_arguments)]
    fn pool_submit(
        env: &Env,
        pool: &Address,
        from: &Address,
        spender: &Address,
        to: &Address,
        request_type: u32,
        asset: &Address,
        amount: i128,
    ) -> Positions {
        let requests = vec![
            env,
            Request {
                request_type,
                address: asset.clone(),
                amount,
            },
        ];
        Self::pool_submit_requests(env, pool, from, spender, to, requests)
    }

    fn pool_submit_requests(
        env: &Env,
        pool: &Address,
        from: &Address,
        spender: &Address,
        to: &Address,
        requests: Vec<Request>,
    ) -> Positions {
        let args: Vec<Val> = vec![
            env,
            from.into_val(env),
            spender.into_val(env),
            to.into_val(env),
            requests.into_val(env),
        ];
        // The pool pulls these tokens with `token.transfer(shield, pool, amount)`.
        // That call is made by the pool, not by this contract, so it has to be
        // authorized explicitly.
        let mut auth_entries: Vec<InvokerContractAuthEntry> = vec![env];
        for req in requests.iter() {
            if req.request_type == REQ_SUPPLY_COLLATERAL || req.request_type == REQ_REPAY {
                auth_entries.push_back(InvokerContractAuthEntry::Contract(SubContractInvocation {
                    context: ContractContext {
                        contract: req.address,
                        fn_name: symbol_short!("transfer"),
                        args: (spender.clone(), pool.clone(), req.amount).into_val(env),
                    },
                    sub_invocations: vec![env],
                }));
            }
        }
        if !auth_entries.is_empty() {
            env.authorize_as_current_contract(auth_entries);
        }
        env.invoke_contract(pool, &symbol_short!("submit"), args)
    }

    fn query_oracle_price(env: &Env, oracle: &Address, asset: &Address) -> Result<i128, Error> {
        let args: Vec<Val> = vec![env, Asset::Stellar(asset.clone()).into_val(env)];
        let res: Option<PriceData> =
            env.invoke_contract(oracle, &Symbol::new(env, "lastprice"), args);
        match res {
            Some(pd) if pd.price > 0 => Ok(pd.price),
            _ => Err(Error::OracleUnavailable),
        }
    }

    /// Best-effort oracle tier probe (0 GREEN, 1 AMBER, 2 RED).
    /// Returns `None` if the oracle does not expose `tier(Asset)`.
    fn query_oracle_tier(env: &Env, oracle: &Address, asset: &Address) -> Option<u32> {
        let args: Vec<Val> = vec![env, Asset::Stellar(asset.clone()).into_val(env)];
        match env.try_invoke_contract::<u32, soroban_sdk::Error>(
            oracle,
            &symbol_short!("tier"),
            args,
        ) {
            Ok(Ok(t)) => Some(t),
            _ => None,
        }
    }

    fn compute_position_summary(env: &Env, cfg: &ShieldConfig) -> Result<PositionSummary, Error> {
        let shield = env.current_contract_address();

        let positions: Positions = env.invoke_contract(
            &cfg.pool,
            &Symbol::new(env, "get_positions"),
            vec![env, shield.into_val(env)],
        );
        let reserve_list: Vec<Address> = env.invoke_contract(
            &cfg.pool,
            &Symbol::new(env, "get_reserve_list"),
            vec![env],
        );

        let mut collateral_base: i128 = 0;
        let mut liability_base: i128 = 0;
        let mut repay_debt_underlying: i128 = 0;
        let mut repay_l_factor: u32 = SCALAR_7 as u32;
        let mut repay_scalar: i128 = SCALAR_7;
        let mut repay_price: i128 = 0;
        let mut found_repay_asset = false;
        let mut worst_tier: Option<u32> = None;

        for i in 0..reserve_list.len() {
            let asset = reserve_list.get_unchecked(i);
            let b_bal = positions.collateral.get(i).unwrap_or(0);
            let d_bal = positions.liabilities.get(i).unwrap_or(0);
            let is_repay_asset = asset == cfg.repay_asset;

            if b_bal == 0 && d_bal == 0 && !is_repay_asset {
                continue;
            }

            let reserve: Reserve = env.invoke_contract(
                &cfg.pool,
                &Symbol::new(env, "get_reserve"),
                vec![env, asset.clone().into_val(env)],
            );
            let price = Self::query_oracle_price(env, &cfg.oracle, &reserve.asset)?;

            if let Some(t) = Self::query_oracle_tier(env, &cfg.oracle, &reserve.asset) {
                worst_tier = Some(match worst_tier {
                    Some(prev) if prev >= t => prev,
                    _ => t,
                });
            }

            if b_bal > 0 {
                let b_underlying = Self::mul_div_floor(env, b_bal, reserve.data.b_rate, SCALAR_12)?;
                let eff_coll =
                    Self::mul_div_floor(env, b_underlying, reserve.config.c_factor as i128, SCALAR_7)?;
                let coll_base = Self::mul_div_floor(env, price, eff_coll, reserve.scalar)?;
                collateral_base = collateral_base
                    .checked_add(coll_base)
                    .ok_or(Error::MathOverflow)?;
            }

            if d_bal > 0 {
                let d_underlying = Self::mul_div_ceil(env, d_bal, reserve.data.d_rate, SCALAR_12)?;
                let eff_liab =
                    Self::mul_div_ceil(env, d_underlying, SCALAR_7, reserve.config.l_factor as i128)?;
                let liab_base = Self::mul_div_ceil(env, price, eff_liab, reserve.scalar)?;
                liability_base = liability_base
                    .checked_add(liab_base)
                    .ok_or(Error::MathOverflow)?;

                if is_repay_asset {
                    repay_debt_underlying = d_underlying;
                }
            }

            if is_repay_asset {
                found_repay_asset = true;
                repay_l_factor = reserve.config.l_factor;
                repay_scalar = reserve.scalar;
                repay_price = price;
            }
        }

        if !found_repay_asset {
            return Err(Error::RepayAssetNotInPool);
        }

        Ok(PositionSummary {
            collateral_base,
            liability_base,
            repay_debt_underlying,
            repay_l_factor,
            repay_scalar,
            repay_price,
            worst_tier,
        })
    }

    fn hf_from_summary(env: &Env, summary: &PositionSummary) -> Option<i128> {
        if summary.liability_base == 0 {
            return None;
        }
        let prod = U256::from_u128(env, summary.collateral_base as u128)
            .mul(&U256::from_u128(env, SCALAR_7 as u128));
        let q = prod.div(&U256::from_u128(env, summary.liability_base as u128));
        Some(q.to_u128().unwrap_or(u128::MAX) as i128)
    }

    fn mul_div_floor(env: &Env, a: i128, b: i128, denom: i128) -> Result<i128, Error> {
        if a < 0 || b < 0 || denom <= 0 {
            return Err(Error::InvalidParams);
        }
        if a == 0 || b == 0 {
            return Ok(0);
        }
        let prod = U256::from_u128(env, a as u128).mul(&U256::from_u128(env, b as u128));
        let q = prod.div(&U256::from_u128(env, denom as u128));
        let val = q.to_u128().ok_or(Error::MathOverflow)?;
        i128::try_from(val).map_err(|_| Error::MathOverflow)
    }

    fn mul_div_ceil(env: &Env, a: i128, b: i128, denom: i128) -> Result<i128, Error> {
        if a < 0 || b < 0 || denom <= 0 {
            return Err(Error::InvalidParams);
        }
        if a == 0 || b == 0 {
            return Ok(0);
        }
        let prod = U256::from_u128(env, a as u128).mul(&U256::from_u128(env, b as u128));
        let d = U256::from_u128(env, denom as u128);
        let rem = prod.rem_euclid(&d);
        let mut q = prod.div(&d);
        if rem != U256::from_u32(env, 0) {
            q = q.add(&U256::from_u32(env, 1));
        }
        let val = q.to_u128().ok_or(Error::MathOverflow)?;
        i128::try_from(val).map_err(|_| Error::MathOverflow)
    }
}

#[cfg(test)]
mod test;
