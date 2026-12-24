use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Events, Ledger, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal, String,
};

mod blend_pool {
    // Source: https://github.com/blend-capital/blend-utils (wasm_v2/pool.wasm)
    // Commit: b05242df30b6b6caf9d317646f754541824a5a8b | License: MIT
    soroban_sdk::contractimport!(file = "testdata/pool.wasm");
}

#[contract]
pub struct MockBackstop;

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PoolBackstopData {
    pub tokens: i128,
    pub shares: i128,
    pub q4w_pct: i128,
    pub blnd: i128,
    pub usdc: i128,
    pub token_spot_price: i128,
}

#[contractimpl]
impl MockBackstop {
    pub fn pool_data(_env: Env, _pool: Address) -> PoolBackstopData {
        PoolBackstopData {
            tokens: 100_000 * ONE_TOKEN,
            shares: 100_000 * ONE_TOKEN,
            q4w_pct: 0,
            blnd: 100_000 * ONE_TOKEN,
            usdc: 100_000 * ONE_TOKEN,
            token_spot_price: ONE_TOKEN,
        }
    }
}

#[contract]
pub struct MockOracle;

#[contracttype]
#[derive(Clone)]
enum OracleKey {
    Price(Asset),
    Tier(Asset),
}

#[contractimpl]
impl MockOracle {
    pub fn set_price(env: Env, asset: Asset, price: Option<i128>) {
        match price {
            Some(p) => {
                let pd = PriceData {
                    price: p,
                    timestamp: env.ledger().timestamp(),
                };
                env.storage()
                    .persistent()
                    .set(&OracleKey::Price(asset), &Some(pd));
            }
            None => {
                let none: Option<PriceData> = None;
                env.storage()
                    .persistent()
                    .set(&OracleKey::Price(asset), &none);
            }
        }
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage()
            .persistent()
            .get::<_, Option<PriceData>>(&OracleKey::Price(asset))
            .unwrap_or(None)
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn resolution(_env: Env) -> u32 {
        300
    }
}

#[contract]
pub struct MockBulwarkOracle;

#[contractimpl]
impl MockBulwarkOracle {
    pub fn set_price(env: Env, asset: Asset, price: Option<i128>) {
        match price {
            Some(p) => {
                let pd = PriceData {
                    price: p,
                    timestamp: env.ledger().timestamp(),
                };
                env.storage()
                    .persistent()
                    .set(&OracleKey::Price(asset), &Some(pd));
            }
            None => {
                let none: Option<PriceData> = None;
                env.storage()
                    .persistent()
                    .set(&OracleKey::Price(asset), &none);
            }
        }
    }

    pub fn set_tier(env: Env, asset: Asset, tier: u32) {
        env.storage()
            .persistent()
            .set(&OracleKey::Tier(asset), &tier);
    }

    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage()
            .persistent()
            .get::<_, Option<PriceData>>(&OracleKey::Price(asset))
            .unwrap_or(None)
    }

    pub fn tier(env: Env, asset: Asset) -> u32 {
        env.storage()
            .persistent()
            .get(&OracleKey::Tier(asset))
            .unwrap_or(0)
    }

    pub fn decimals(_env: Env) -> u32 {
        14
    }

    pub fn resolution(_env: Env) -> u32 {
        300
    }
}

const ONE_TOKEN: i128 = 10_000_000;
const ONE_USD_14: i128 = 100_000_000_000_000;
const XLM_TRUE_14: i128 = 11_800_000_000_000; // $0.118
const XLM_CRASH_14: i128 = 8_500_000_000_000; // $0.085
const DEFAULT_DAILY_CAP: i128 = 5_000 * ONE_TOKEN;
const START_TS: u64 = 1_798_000_000;

struct Harness {
    env: Env,
    owner: Address,
    keeper: Address,
    other: Address,
    xlm: Address,
    usdc: Address,
    oracle_id: Address,
    pool_id: Address,
    shield_id: Address,
}

impl Harness {
    fn shield(&self) -> ShieldAccountClient<'_> {
        ShieldAccountClient::new(&self.env, &self.shield_id)
    }
    fn oracle(&self) -> MockOracleClient<'_> {
        MockOracleClient::new(&self.env, &self.oracle_id)
    }
    fn pool(&self) -> blend_pool::Client<'_> {
        blend_pool::Client::new(&self.env, &self.pool_id)
    }
    fn usdc_token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.usdc)
    }
}

fn default_reserve_cfg(index: u32, c_factor: u32, l_factor: u32) -> blend_pool::ReserveConfig {
    blend_pool::ReserveConfig {
        index,
        decimals: 7,
        c_factor,
        l_factor,
        util: 5_000_000,
        max_util: 9_500_000,
        r_base: 100_000,
        r_one: 500_000,
        r_two: 5_000_000,
        r_three: 15_000_000,
        reactivity: 20,
        supply_cap: 10_000_000_000 * ONE_TOKEN,
        enabled: true,
    }
}

fn setup_with_cap(
    trigger_hf: i128,
    target_hf: i128,
    max_repay: i128,
    tip_bps: u32,
    reserve_usdc: i128,
    daily_cap: i128,
    use_tiered_oracle: bool,
) -> Harness {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env.ledger().set_timestamp(START_TS);
    env.mock_all_auths_allowing_non_root_auth();

    let admin = Address::generate(&env);
    let lp = Address::generate(&env);
    let owner = Address::generate(&env);
    let keeper = Address::generate(&env);
    let other = Address::generate(&env);
    let backstop = env.register(MockBackstop, ());
    let blnd = Address::generate(&env);

    let xlm_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let xlm = xlm_sac.address();
    let usdc_sac = env.register_stellar_asset_contract_v2(admin.clone());
    let usdc = usdc_sac.address();

    StellarAssetClient::new(&env, &usdc).mint(&lp, &(1_000_000 * ONE_TOKEN));
    StellarAssetClient::new(&env, &xlm).mint(&owner, &(200_000 * ONE_TOKEN));
    StellarAssetClient::new(&env, &usdc).mint(&owner, &(50_000 * ONE_TOKEN));

    let oracle_id = if use_tiered_oracle {
        let id = env.register(MockBulwarkOracle, ());
        let o = MockBulwarkOracleClient::new(&env, &id);
        o.set_price(&Asset::Stellar(usdc.clone()), &Some(ONE_USD_14));
        o.set_price(&Asset::Stellar(xlm.clone()), &Some(XLM_TRUE_14));
        o.set_tier(&Asset::Stellar(usdc.clone()), &0);
        o.set_tier(&Asset::Stellar(xlm.clone()), &1); // AMBER
        id
    } else {
        let id = env.register(MockOracle, ());
        let o = MockOracleClient::new(&env, &id);
        o.set_price(&Asset::Stellar(usdc.clone()), &Some(ONE_USD_14));
        o.set_price(&Asset::Stellar(xlm.clone()), &Some(XLM_TRUE_14));
        id
    };

    let pool_id = env.register(
        blend_pool::WASM,
        (
            admin.clone(),
            String::from_str(&env, "TestPool"),
            oracle_id.clone(),
            1_000_000u32,
            8u32,
            0i128,
            backstop,
            blnd,
        ),
    );
    let pool = blend_pool::Client::new(&env, &pool_id);

    // Index 0: USDC (c_factor = 0.90, l_factor = 1.00)
    // Index 1: XLM  (c_factor = 0.75, l_factor = 1.00)
    pool.queue_set_reserve(&usdc, &default_reserve_cfg(0, 9_000_000, 10_000_000));
    pool.set_reserve(&usdc);
    pool.queue_set_reserve(&xlm, &default_reserve_cfg(1, 7_500_000, 10_000_000));
    pool.set_reserve(&xlm);
    pool.set_status(&0u32);

    // LP supplies 500,000 USDC so Shield can borrow
    pool.submit(
        &lp,
        &lp,
        &lp,
        &soroban_sdk::vec![
            &env,
            blend_pool::Request {
                request_type: 0,
                address: usdc.clone(),
                amount: 500_000 * ONE_TOKEN,
            }
        ],
    );

    let shield_id = env.register(
        ShieldAccount,
        (
            owner.clone(),
            pool_id.clone(),
            oracle_id.clone(),
            usdc.clone(),
            trigger_hf,
            target_hf,
            max_repay,
            tip_bps,
            daily_cap,
        ),
    );
    let shield = ShieldAccountClient::new(&env, &shield_id);

    env.mock_all_auths();
    shield.supply_collateral(&xlm, &(100_000 * ONE_TOKEN));
    shield.borrow(&usdc, &(5_000 * ONE_TOKEN));
    if reserve_usdc > 0 {
        shield.deposit_reserve(&reserve_usdc);
    }

    Harness {
        env,
        owner,
        keeper,
        other,
        xlm,
        usdc,
        oracle_id,
        pool_id,
        shield_id,
    }
}

fn setup(
    trigger_hf: i128,
    target_hf: i128,
    max_repay: i128,
    tip_bps: u32,
    reserve_usdc: i128,
) -> Harness {
    setup_with_cap(
        trigger_hf,
        target_hf,
        max_repay,
        tip_bps,
        reserve_usdc,
        DEFAULT_DAILY_CAP,
        false,
    )
}

#[test]
fn test_honest_crash_and_second_defend_noop() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );

    assert_eq!(h.shield().health(), Some(17_700_000));
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    assert_eq!(h.shield().health(), Some(12_750_000));

    let res = h.shield().defend(&h.keeper);
    assert!(!h.env.events().all().events().is_empty());
    assert_eq!(res.hf_before, Some(12_750_000));
    assert_eq!(res.repaid, 10_156_250_000);
    assert_eq!(res.tip, 50_781_250);
    assert!(res.hf_after.unwrap() >= 16_000_000);

    assert_eq!(h.usdc_token().balance(&h.keeper), 50_781_250);
    assert_eq!(
        h.shield().get_reserve(),
        1_500 * ONE_TOKEN - 10_156_250_000 - 50_781_250
    );
    assert_eq!(h.shield().spent_in_window(), 10_156_250_000 + 50_781_250);
    assert_eq!(
        h.shield().remaining_cap(),
        DEFAULT_DAILY_CAP - 10_156_250_000 - 50_781_250
    );
    assert_eq!(h.shield().window_resets_at(), START_TS + WINDOW_DURATION_S);

    let res2 = h.shield().defend(&h.keeper);
    assert_eq!(res2.repaid, 0);
    assert_eq!(res2.tip, 0);
    assert_eq!(res2.hf_before, res2.hf_after);
}

#[test]
fn test_healthy_position_defend_does_nothing() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );
    let res = h.shield().defend(&h.keeper);
    assert!(!h.env.events().all().events().is_empty());
    assert_eq!(res.repaid, 0);
    assert_eq!(res.tip, 0);
    assert_eq!(res.hf_before, Some(17_700_000));
    assert_eq!(h.usdc_token().balance(&h.keeper), 0);
    assert_eq!(h.shield().get_reserve(), 1_500 * ONE_TOKEN);
    assert_eq!(h.shield().spent_in_window(), 0);
}

#[test]
fn test_red_oracle_fails_safely() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );
    h.oracle().set_price(&Asset::Stellar(h.xlm.clone()), &None);

    assert_eq!(h.shield().try_health(), Err(Ok(Error::OracleUnavailable)));
    assert_eq!(
        h.shield().try_defend(&h.keeper),
        Err(Ok(Error::OracleUnavailable))
    );
}

#[test]
fn test_paused_fails_safely() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    h.shield().pause();
    assert!(h.shield().is_paused());
    assert_eq!(h.shield().try_defend(&h.keeper), Err(Ok(Error::Paused)));

    h.shield().unpause();
    assert!(!h.shield().is_paused());
    let res = h.shield().defend(&h.keeper);
    assert!(res.repaid > 0);
}

#[test]
fn test_reserve_empty_and_reserve_too_small() {
    let h_empty = setup(13_000_000, 16_000_000, 5_000 * ONE_TOKEN, 50, 0);
    h_empty
        .oracle()
        .set_price(&Asset::Stellar(h_empty.xlm.clone()), &Some(XLM_CRASH_14));
    assert_eq!(
        h_empty.shield().try_defend(&h_empty.keeper),
        Err(Ok(Error::EmptyReserve))
    );

    let small_reserve = 200 * ONE_TOKEN;
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        small_reserve,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    let res = h.shield().defend(&h.keeper);
    assert!(res.repaid > 0);
    assert!(res.repaid + res.tip <= small_reserve);
    assert!(res.repaid < 200 * ONE_TOKEN);
    assert_eq!(h.usdc_token().balance(&h.keeper), res.tip);
}

#[test]
fn test_max_repay_cap() {
    let max_repay = 400 * ONE_TOKEN;
    let h = setup(13_000_000, 16_000_000, max_repay, 50, 1_500 * ONE_TOKEN);
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));

    let res = h.shield().defend(&h.keeper);
    assert_eq!(res.repaid, max_repay);
    assert_eq!(res.tip, 2 * ONE_TOKEN);
}

#[test]
#[should_panic]
fn test_tip_hard_cap_rejected() {
    let env = Env::default();
    env.register(
        ShieldAccount,
        (
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            13_000_000i128,
            16_000_000i128,
            5_000 * ONE_TOKEN,
            101u32,
            DEFAULT_DAILY_CAP,
        ),
    );
}

#[test]
#[should_panic]
fn test_zero_daily_cap_rejected_at_construction() {
    let env = Env::default();
    env.register(
        ShieldAccount,
        (
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            13_000_000i128,
            16_000_000i128,
            5_000 * ONE_TOKEN,
            50u32,
            0i128,
        ),
    );
}

#[test]
fn test_non_owner_calls_rejected() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );

    h.env.set_auths(&[]);
    let mock_other = |fn_name: &str, args: soroban_sdk::Vec<Val>| {
        h.env.mock_auths(&[MockAuth {
            address: &h.other,
            invoke: &MockAuthInvoke {
                contract: &h.shield_id,
                fn_name,
                args,
                sub_invokes: &[],
            },
        }]);
    };

    mock_other("pause", soroban_sdk::vec![&h.env]);
    assert!(h.shield().try_pause().is_err());

    mock_other("unpause", soroban_sdk::vec![&h.env]);
    assert!(h.shield().try_unpause().is_err());

    mock_other(
        "set_params",
        soroban_sdk::vec![
            &h.env,
            12_000_000i128.into_val(&h.env),
            15_000_000i128.into_val(&h.env),
            (1_000 * ONE_TOKEN).into_val(&h.env),
            25u32.into_val(&h.env),
            (2_000 * ONE_TOKEN).into_val(&h.env),
        ],
    );
    assert!(h
        .shield()
        .try_set_params(
            &12_000_000,
            &15_000_000,
            &(1_000 * ONE_TOKEN),
            &25,
            &(2_000 * ONE_TOKEN)
        )
        .is_err());

    mock_other(
        "withdraw_reserve",
        soroban_sdk::vec![&h.env, (100 * ONE_TOKEN).into_val(&h.env)],
    );
    assert!(h.shield().try_withdraw_reserve(&(100 * ONE_TOKEN)).is_err());

    mock_other(
        "deposit_reserve",
        soroban_sdk::vec![&h.env, (100 * ONE_TOKEN).into_val(&h.env)],
    );
    assert!(h.shield().try_deposit_reserve(&(100 * ONE_TOKEN)).is_err());

    mock_other(
        "withdraw_collateral",
        soroban_sdk::vec![
            &h.env,
            h.xlm.clone().into_val(&h.env),
            (100 * ONE_TOKEN).into_val(&h.env),
        ],
    );
    assert!(h
        .shield()
        .try_withdraw_collateral(&h.xlm, &(100 * ONE_TOKEN))
        .is_err());

    mock_other(
        "borrow",
        soroban_sdk::vec![
            &h.env,
            h.usdc.clone().into_val(&h.env),
            (100 * ONE_TOKEN).into_val(&h.env),
        ],
    );
    assert!(h.shield().try_borrow(&h.usdc, &(100 * ONE_TOKEN)).is_err());

    mock_other(
        "supply_collateral",
        soroban_sdk::vec![
            &h.env,
            h.xlm.clone().into_val(&h.env),
            (100 * ONE_TOKEN).into_val(&h.env),
        ],
    );
    assert!(h
        .shield()
        .try_supply_collateral(&h.xlm, &(100 * ONE_TOKEN))
        .is_err());

    mock_other(
        "repay",
        soroban_sdk::vec![
            &h.env,
            h.usdc.clone().into_val(&h.env),
            (100 * ONE_TOKEN).into_val(&h.env),
        ],
    );
    assert!(h.shield().try_repay(&h.usdc, &(100 * ONE_TOKEN)).is_err());
}

#[test]
fn test_defend_deletes_open_liquidation_auction() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        3_000 * ONE_TOKEN,
    );

    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(6_490_000_000_000));
    assert_eq!(h.shield().health(), Some(9_735_000));

    h.pool().new_auction(
        &0u32,
        &h.shield_id,
        &soroban_sdk::vec![&h.env, h.usdc.clone()],
        &soroban_sdk::vec![&h.env, h.xlm.clone()],
        &50u32,
    );
    assert!(h.pool().try_get_auction(&0u32, &h.shield_id).is_ok());

    let res = h.shield().defend(&h.keeper);
    assert!(res.repaid > 0);
    assert!(res.hf_after.unwrap() >= 16_000_000);
    assert!(h.pool().try_get_auction(&0u32, &h.shield_id).is_err());
}

#[test]
fn test_owner_repay_above_debt_refunds_excess_without_touching_reserve() {
    let reserve_amt = 1_500 * ONE_TOKEN;
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        reserve_amt,
    );

    let owner_before = h.usdc_token().balance(&h.owner);
    h.shield().repay(&h.usdc, &(7_000 * ONE_TOKEN));

    assert_eq!(h.shield().health(), None);
    assert_eq!(h.shield().get_reserve(), reserve_amt);
    assert_eq!(h.usdc_token().balance(&h.shield_id), reserve_amt);
    assert_eq!(
        h.usdc_token().balance(&h.owner),
        owner_before - 5_000 * ONE_TOKEN
    );
}

#[test]
#[should_panic]
fn test_trigger_hf_below_min_rejected_at_construction() {
    let env = Env::default();
    env.register(
        ShieldAccount,
        (
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            Address::generate(&env),
            10_999_999i128,
            16_000_000i128,
            5_000 * ONE_TOKEN,
            50u32,
            DEFAULT_DAILY_CAP,
        ),
    );
}

#[test]
fn test_set_params_rejects_invalid_values() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );
    assert_eq!(
        h.shield().try_set_params(
            &10_900_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &DEFAULT_DAILY_CAP
        ),
        Err(Ok(Error::InvalidParams))
    );
    assert_eq!(
        h.shield().try_set_params(
            &13_000_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &0
        ),
        Err(Ok(Error::InvalidParams))
    );
    h.shield().set_params(
        &11_000_000,
        &16_000_000,
        &(5_000 * ONE_TOKEN),
        &50,
        &(2_500 * ONE_TOKEN),
    );
    let cfg = h.shield().get_config();
    assert_eq!(cfg.trigger_hf, 11_000_000);
    assert_eq!(cfg.daily_cap, 2_500 * ONE_TOKEN);
}

// ---- Step 4: 24-hour rolling spend cap tests ----

#[test]
fn test_daily_cap_partial_repay_cap_reached_and_rollover() {
    // Reserve is generous (3,000 USDC), but daily_cap is only 50 USDC so the first
    // defend leaves HF still below trigger (6375 / 4950.25 = 1.2878 < 1.30).
    let cap = 50 * ONE_TOKEN;
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        3_000 * ONE_TOKEN,
        cap,
        false,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));

    // First defend spends at most 50 USDC (repay + tip), capped by daily_cap
    let res1 = h.shield().defend(&h.keeper);
    let spend1 = res1.repaid + res1.tip;
    assert!(res1.repaid > 0);
    assert!(spend1 <= cap);
    assert!(cap - spend1 <= 10); // rounding dust only
    assert!(res1.hf_after.unwrap() > res1.hf_before.unwrap());
    assert_eq!(h.shield().spent_in_window(), spend1);
    assert_eq!(h.shield().remaining_cap(), cap - spend1);

    // Still below trigger_hf (HF only rose modestly), so a second defend hits CapReached!
    assert!(h.shield().health().unwrap() < 13_000_000);
    assert_eq!(
        h.shield().try_defend(&h.keeper),
        Err(Ok(Error::CapReached))
    );

    // Advance 23h59m — still inside the same window
    h.env.ledger().set_timestamp(START_TS + WINDOW_DURATION_S - 1);
    assert_eq!(
        h.shield().try_defend(&h.keeper),
        Err(Ok(Error::CapReached))
    );

    // Advance to 24h — window rolls over!
    h.env.ledger().set_timestamp(START_TS + WINDOW_DURATION_S);
    assert_eq!(h.shield().spent_in_window(), 0);
    assert_eq!(h.shield().remaining_cap(), cap);
    assert_eq!(
        h.shield().window_resets_at(),
        START_TS + 2 * WINDOW_DURATION_S
    );

    let res2 = h.shield().defend(&h.keeper);
    assert!(res2.repaid > 0);
    assert!(res2.repaid + res2.tip <= cap);
    assert_eq!(h.shield().spent_in_window(), res2.repaid + res2.tip);
}

#[test]
fn test_owner_repay_does_not_consume_daily_cap() {
    let cap = 500 * ONE_TOKEN;
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        2_000 * ONE_TOKEN,
        cap,
        false,
    );
    h.shield().repay(&h.usdc, &(1_000 * ONE_TOKEN));
    assert_eq!(h.shield().spent_in_window(), 0);
    assert_eq!(h.shield().remaining_cap(), cap);
}

// ---- Step 4: Oracle tier visibility in defend() ----

#[test]
fn test_defend_records_oracle_tier_when_present() {
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
        DEFAULT_DAILY_CAP,
        true,
    );
    MockBulwarkOracleClient::new(&h.env, &h.oracle_id)
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));

    let res = h.shield().defend(&h.keeper);
    assert!(res.repaid > 0);
    // Verify published DefendEvent actually contains oracle_tier = Some(1) (AMBER).
    let evs = h.env.events().all();
    assert!(!evs.events().is_empty());
    let mut found_tier = false;
    for ev in evs.events().iter() {
        let soroban_sdk::xdr::ContractEventBody::V0(body) = &ev.body;
        if let soroban_sdk::xdr::ScVal::Map(Some(entries)) = &body.data {
            for entry in entries.iter() {
                if let (
                    soroban_sdk::xdr::ScVal::Symbol(k),
                    soroban_sdk::xdr::ScVal::U32(v),
                ) = (&entry.key, &entry.val)
                {
                    if k.as_slice() == b"oracle_tier" && *v == 1 {
                        found_tier = true;
                    }
                }
            }
        }
    }
    assert!(found_tier, "DefendEvent missing oracle_tier = Some(1)");
}

#[test]
fn test_daily_cap_accumulates_across_multiple_defends_in_same_window() {
    // max_repay = 20 USDC, daily_cap = 35 USDC, tip = 50 bps (0.5%).
    // Call 1: repays 20, tip 0.10 -> spent = 20.10, remaining = 14.90
    // Call 2: fits remaining 14.90 -> repays ~14.8258706, tip ~0.0741293, spent <= 35.00
    // Call 3: returns Error::CapReached
    let cap = 35 * ONE_TOKEN;
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        20 * ONE_TOKEN,
        50,
        3_000 * ONE_TOKEN,
        cap,
        false,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));

    let r1 = h.shield().defend(&h.keeper);
    let s1 = r1.repaid + r1.tip;
    assert_eq!(r1.repaid, 20 * ONE_TOKEN);
    assert_eq!(r1.tip, 100_000 * 10); // 0.10 USDC
    assert_eq!(h.shield().spent_in_window(), s1);
    assert_eq!(h.shield().remaining_cap(), cap - s1);

    let r2 = h.shield().defend(&h.keeper);
    let s2 = r2.repaid + r2.tip;
    assert!(r2.repaid > 0);
    assert!(r2.repaid < 15 * ONE_TOKEN);
    assert!(s1 + s2 <= cap);
    assert_eq!(h.shield().spent_in_window(), s1 + s2);
    assert!(h.shield().remaining_cap() <= 10);

    // Still unhealthy (HF ~1.284 < 1.30), so call 3 hits CapReached
    assert!(h.shield().health().unwrap() < 13_000_000);
    assert_eq!(
        h.shield().try_defend(&h.keeper),
        Err(Ok(Error::CapReached))
    );
}

#[test]
fn test_defend_tiny_remaining_cap_returns_cap_reached() {
    // 1 stroop daily_cap cannot pay repay>=1 + tip>=0 with 100 bps, or after 1 stroop spent returns CapReached.
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        100,
        1_000 * ONE_TOKEN,
        1,
        false,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    assert_eq!(
        h.shield().try_defend(&h.keeper),
        Err(Ok(Error::CapReached))
    );
    assert_eq!(h.shield().get_reserve(), 1_000 * ONE_TOKEN);
    assert_eq!(h.shield().spent_in_window(), 0);
}

// ---- Step 4: Reserve divergence & keeper redirect tests ----

#[test]
fn test_direct_token_donation_cannot_be_extracted_or_corrupt_defend() {
    let initial_reserve = 500 * ONE_TOKEN;
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        initial_reserve,
        DEFAULT_DAILY_CAP,
        false,
    );

    // Someone directly transfers 10,000 USDC to the Shield bypassing deposit_reserve.
    let donation = 10_000 * ONE_TOKEN;
    StellarAssetClient::new(&h.env, &h.usdc).mint(&h.other, &donation);
    h.usdc_token().transfer(&h.other, &h.shield_id, &donation);

    // Tracked reserve must remain 500 USDC even though token balance is 10,500 USDC.
    assert_eq!(h.shield().get_reserve(), initial_reserve);
    assert_eq!(
        h.usdc_token().balance(&h.shield_id),
        initial_reserve + donation
    );

    // Owner cannot withdraw beyond tracked reserve.
    assert_eq!(
        h.shield().try_withdraw_reserve(&(initial_reserve + 1)),
        Err(Ok(Error::InsufficientReserve))
    );

    // Keeper defend() cannot touch the donated 10,000 USDC either.
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    let res = h.shield().defend(&h.keeper);
    assert!(res.repaid + res.tip <= initial_reserve);
    assert_eq!(h.usdc_token().balance(&h.keeper), res.tip);
    assert_eq!(
        h.usdc_token().balance(&h.shield_id),
        initial_reserve + donation - res.repaid - res.tip
    );
}

#[test]
fn test_keeper_cannot_extract_more_than_tip_bps() {
    let h = setup_with_cap(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        100, // max 1%
        2_000 * ONE_TOKEN,
        DEFAULT_DAILY_CAP,
        false,
    );
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));

    let malicious_keeper = Address::generate(&h.env);
    let res = h.shield().defend(&malicious_keeper);
    assert!(res.repaid > 0);
    // Keeper receives AT MOST 1% of repaid and nothing from collateral.
    assert!(res.tip <= res.repaid / 100);
    assert_eq!(h.usdc_token().balance(&malicious_keeper), res.tip);
    assert_eq!(
        TokenClient::new(&h.env, &h.xlm).balance(&malicious_keeper),
        0
    );
}

// ---- Step 4: Property-style invariant test ----

#[test]
fn test_property_defend_invariants() {
    let mut seed: u64 = 0x5EED_CAFE_1234_5678;
    let mut next = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };

    for _case in 0..40 {
        let trigger_hf = 11_000_000 + ((next() % 4_000_000) as i128); // 1.10 .. 1.50
        let target_hf = trigger_hf + ((next() % 4_000_000) as i128); // >= trigger_hf
        let max_repay = (100 + (next() % 4_900)) as i128 * ONE_TOKEN;
        let tip_bps = (next() % 101) as u32; // 0 .. 100
        let reserve = (100 + (next() % 4_900)) as i128 * ONE_TOKEN;
        let daily_cap = (50 + (next() % 4_950)) as i128 * ONE_TOKEN;
        // XLM price between $0.055 and $0.140
        let xlm_price_14 = 5_500_000_000_000 + ((next() % 8_500_000_000_000) as i128);

        let h = setup_with_cap(
            trigger_hf,
            target_hf,
            max_repay,
            tip_bps,
            reserve,
            daily_cap,
            false,
        );
        h.oracle()
            .set_price(&Asset::Stellar(h.xlm.clone()), &Some(xlm_price_14));

        let hf_before = h.shield().health();
        let rem_cap_before = h.shield().remaining_cap();
        let reserve_before = h.shield().get_reserve();

        if let Ok(Ok(res)) = h.shield().try_defend(&h.keeper) {
            // Invariant 1: defend() never lowers health factor
            if let (Some(b), Some(a)) = (res.hf_before, res.hf_after) {
                assert!(a >= b, "HF decreased: {b} -> {a}");
            }
            // Invariant 2: if healthy before, nothing spent
            if let Some(b) = hf_before {
                if b >= trigger_hf {
                    assert_eq!(res.repaid, 0);
                    assert_eq!(res.tip, 0);
                    assert_eq!(h.shield().spent_in_window(), 0);
                }
            }
            // Invariant 3: spend respects reserve, daily_cap, max_repay, and tip_bps
            let spend = res.repaid + res.tip;
            assert!(h.shield().get_reserve() >= 0);
            assert!(spend <= reserve_before);
            assert!(spend <= rem_cap_before);
            assert!(h.shield().spent_in_window() <= daily_cap);
            assert_eq!(
                h.shield().remaining_cap(),
                daily_cap - h.shield().spent_in_window()
            );
            assert!(h.usdc_token().balance(&h.shield_id) >= h.shield().get_reserve());
            assert!(res.repaid <= max_repay);
            assert_eq!(h.usdc_token().balance(&h.keeper), res.tip);
        } else {
            // Even on error, state invariants hold
            assert!(h.shield().get_reserve() == reserve_before);
            assert!(h.shield().spent_in_window() <= daily_cap);
        }
    }
}
