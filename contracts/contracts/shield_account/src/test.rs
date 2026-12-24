use super::*;
use soroban_sdk::{
    contract, contractimpl,
    testutils::{Address as _, Events, MockAuth, MockAuthInvoke},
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

const ONE_TOKEN: i128 = 10_000_000;
const ONE_USD_14: i128 = 100_000_000_000_000;
const XLM_TRUE_14: i128 = 11_800_000_000_000; // $0.118
const XLM_CRASH_14: i128 = 8_500_000_000_000; // $0.085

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

fn setup(
    trigger_hf: i128,
    target_hf: i128,
    max_repay: i128,
    tip_bps: u32,
    reserve_usdc: i128,
) -> Harness {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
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

    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    oracle.set_price(&Asset::Stellar(usdc.clone()), &Some(ONE_USD_14));
    oracle.set_price(&Asset::Stellar(xlm.clone()), &Some(XLM_TRUE_14));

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
        ),
    );
    let shield = ShieldAccountClient::new(&env, &shield_id);

    // Strict auth from here on: a contract's nested calls must be authorized by
    // the contract itself, as on a real network. The relaxed mode above is only
    // needed for pool setup.
    env.mock_all_auths();

    // Owner supplies 100,000 XLM collateral and borrows 5,000 USDC via Shield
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

#[test]
fn test_honest_crash_and_second_defend_noop() {
    // 100,000 XLM, 5,000 USDC debt, trigger 1.30, target 1.60, max_repay 5,000, tip 50 bps (0.5%), reserve 1,500
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );

    // Healthy at $0.118 -> HF = 1.77
    assert_eq!(h.shield().health(), Some(17_700_000));

    // Crash XLM to $0.085 -> HF = 6375 / 5000 = 1.275
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(XLM_CRASH_14));
    assert_eq!(h.shield().health(), Some(12_750_000));

    let res = h.shield().defend(&h.keeper);
    assert!(!h.env.events().all().events().is_empty());
    assert_eq!(res.hf_before, Some(12_750_000));
    // Expected repay = 1,015.625 USDC = 10_156_250_000, tip = 5.078125 USDC = 50_781_250
    assert_eq!(res.repaid, 10_156_250_000);
    assert_eq!(res.tip, 50_781_250);
    assert!(res.hf_after.unwrap() >= 16_000_000);

    // Keeper received tip, reserve decreased by repay + tip
    assert_eq!(h.usdc_token().balance(&h.keeper), 50_781_250);
    assert_eq!(
        h.shield().get_reserve(),
        1_500 * ONE_TOKEN - 10_156_250_000 - 50_781_250
    );

    // Second defend right after does nothing (HF >= trigger_hf)
    let res2 = h.shield().defend(&h.keeper);
    assert!(!h.env.events().all().events().is_empty());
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
    // Empty reserve fails safely
    let h_empty = setup(13_000_000, 16_000_000, 5_000 * ONE_TOKEN, 50, 0);
    h_empty
        .oracle()
        .set_price(&Asset::Stellar(h_empty.xlm.clone()), &Some(XLM_CRASH_14));
    assert_eq!(
        h_empty.shield().try_defend(&h_empty.keeper),
        Err(Ok(Error::EmptyReserve))
    );

    // Small reserve (200 USDC): caps repay + tip within 200 USDC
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
    assert_eq!(res.tip, 2 * ONE_TOKEN); // 0.5% of 400 = 2
}

#[test]
#[should_panic]
fn test_tip_hard_cap_rejected() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let pool = Address::generate(&env);
    let oracle = Address::generate(&env);
    let usdc = Address::generate(&env);

    // tip_bps > 100 must fail construction
    env.register(
        ShieldAccount,
        (
            owner,
            pool,
            oracle,
            usdc,
            13_000_000i128,
            16_000_000i128,
            5_000 * ONE_TOKEN,
            101u32,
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

    // Clear mock_all_auths and only mock auth for `h.other`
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
        ],
    );
    assert!(h
        .shield()
        .try_set_params(&12_000_000, &15_000_000, &(1_000 * ONE_TOKEN), &25)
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

    // Drop XLM to $0.0649 (-45%) -> HF = 4867.5 / 5000 = 0.9735 < 1.0
    h.oracle()
        .set_price(&Asset::Stellar(h.xlm.clone()), &Some(6_490_000_000_000));
    assert_eq!(h.shield().health(), Some(9_735_000));

    // Keeper opens a 50% liquidation auction against the Shield
    h.pool().new_auction(
        &0u32,
        &h.shield_id,
        &soroban_sdk::vec![&h.env, h.usdc.clone()],
        &soroban_sdk::vec![&h.env, h.xlm.clone()],
        &50u32,
    );
    assert!(h.pool().try_get_auction(&0u32, &h.shield_id).is_ok());

    // defend() must Repay + DeleteLiquidationAuction together without #1212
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

    // Owner repays 7,000 USDC when debt is only 5,000 USDC
    h.shield().repay(&h.usdc, &(7_000 * ONE_TOKEN));

    assert_eq!(h.shield().health(), None);
    assert_eq!(h.shield().get_reserve(), reserve_amt);
    assert_eq!(h.usdc_token().balance(&h.shield_id), reserve_amt);
    assert_eq!(h.usdc_token().balance(&h.owner), owner_before - 5_000 * ONE_TOKEN);
}

#[test]
#[should_panic]
fn test_trigger_hf_below_min_rejected_at_construction() {
    let env = Env::default();
    let owner = Address::generate(&env);
    let pool = Address::generate(&env);
    let oracle = Address::generate(&env);
    let usdc = Address::generate(&env);

    // trigger_hf < 1.10 (11_000_000) must fail construction
    env.register(
        ShieldAccount,
        (
            owner,
            pool,
            oracle,
            usdc,
            10_999_999i128,
            16_000_000i128,
            5_000 * ONE_TOKEN,
            50u32,
        ),
    );
}

#[test]
fn test_set_params_rejects_trigger_hf_below_min() {
    let h = setup(
        13_000_000,
        16_000_000,
        5_000 * ONE_TOKEN,
        50,
        1_500 * ONE_TOKEN,
    );
    assert_eq!(
        h.shield()
            .try_set_params(&10_900_000, &16_000_000, &(5_000 * ONE_TOKEN), &50),
        Err(Ok(Error::InvalidParams))
    );
    // Boundary 1.10 (11_000_000) succeeds
    h.shield()
        .set_params(&11_000_000, &16_000_000, &(5_000 * ONE_TOKEN), &50);
    assert_eq!(h.shield().get_config().trigger_hf, 11_000_000);
}
