#![cfg(test)]

use super::*;
use soroban_sdk::{
    contract, contractimpl, contracttype,
    testutils::{Address as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    Address, Env, IntoVal, String, Symbol,
};

mod blend_pool {
    // Same Blend v2 pool WASM bundled in shield_account/testdata/pool.wasm
    soroban_sdk::contractimport!(file = "../shield_account/testdata/pool.wasm");
}

mod shield_wasm {
    soroban_sdk::contractimport!(file = "testdata/shield_account.wasm");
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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum Asset {
    Stellar(Address),
    Other(Symbol),
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PriceData {
    pub price: i128,
    pub timestamp: u64,
}

#[contract]
pub struct MockOracle;

#[contracttype]
enum OracleKey {
    Price(Asset),
}

#[contractimpl]
impl MockOracle {
    pub fn set_price(env: Env, asset: Asset, price: i128) {
        env.storage().persistent().set(
            &OracleKey::Price(asset),
            &Some(PriceData {
                price,
                timestamp: env.ledger().timestamp(),
            }),
        );
    }
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage()
            .persistent()
            .get(&OracleKey::Price(asset))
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
const XLM_TRUE_14: i128 = 11_800_000_000_000;
const XLM_CRASH_14: i128 = 8_500_000_000_000;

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

#[test]
fn test_factory_creates_working_shield_and_registry() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    env.mock_all_auths_allowing_non_root_auth();

    let admin = Address::generate(&env);
    let lp = Address::generate(&env);
    let owner = Address::generate(&env);
    let keeper = Address::generate(&env);
    let backstop = env.register(MockBackstop, ());
    let blnd = Address::generate(&env);

    let xlm = env.register_stellar_asset_contract_v2(admin.clone()).address();
    let usdc = env.register_stellar_asset_contract_v2(admin.clone()).address();
    StellarAssetClient::new(&env, &usdc).mint(&lp, &(1_000_000 * ONE_TOKEN));
    StellarAssetClient::new(&env, &xlm).mint(&owner, &(200_000 * ONE_TOKEN));
    StellarAssetClient::new(&env, &usdc).mint(&owner, &(50_000 * ONE_TOKEN));

    let oracle_id = env.register(MockOracle, ());
    let oracle = MockOracleClient::new(&env, &oracle_id);
    oracle.set_price(&Asset::Stellar(usdc.clone()), &ONE_USD_14);
    oracle.set_price(&Asset::Stellar(xlm.clone()), &XLM_TRUE_14);

    let pool_id = env.register(
        blend_pool::WASM,
        (
            admin.clone(),
            String::from_str(&env, "FactoryPool"),
            oracle_id.clone(),
            1_000_000u32,
            8u32,
            0i128,
            backstop,
            blnd,
        ),
    );
    let pool = blend_pool::Client::new(&env, &pool_id);
    pool.queue_set_reserve(&usdc, &default_reserve_cfg(0, 9_000_000, 10_000_000));
    pool.set_reserve(&usdc);
    pool.queue_set_reserve(&xlm, &default_reserve_cfg(1, 7_500_000, 10_000_000));
    pool.set_reserve(&xlm);
    pool.set_status(&0u32);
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

    let wasm_hash = env.deployer().upload_contract_wasm(shield_wasm::WASM);
    let factory_id = env.register(ShieldFactory, (&admin, &wasm_hash));
    let factory = ShieldFactoryClient::new(&env, &factory_id);

    assert_eq!(factory.count(), 0);
    assert_eq!(factory.shield_of(&owner, &pool_id), None);

    // Create Shield via factory
    let shield_addr = factory.create(
        &owner,
        &pool_id,
        &oracle_id,
        &usdc,
        &13_000_000,
        &16_000_000,
        &(5_000 * ONE_TOKEN),
        &50,
        &(3_000 * ONE_TOKEN),
    );

    assert_eq!(factory.count(), 1);
    assert_eq!(factory.shield_of(&owner, &pool_id), Some(shield_addr.clone()));
    assert_eq!(factory.shields().get(0), Some(shield_addr.clone()));

    // Duplicate (owner, pool) rejected
    assert_eq!(
        factory.try_create(
            &owner,
            &pool_id,
            &oracle_id,
            &usdc,
            &13_000_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &(3_000 * ONE_TOKEN),
        ),
        Err(Ok(Error::DuplicateShield))
    );

    // Factory-deployed Shield works with strict auth for supply, borrow, deposit, and defend!
    env.mock_all_auths();
    let shield = shield_wasm::Client::new(&env, &shield_addr);
    shield.supply_collateral(&xlm, &(100_000 * ONE_TOKEN));
    shield.borrow(&usdc, &(5_000 * ONE_TOKEN));
    shield.deposit_reserve(&(1_500 * ONE_TOKEN));
    assert_eq!(shield.health(), Some(17_700_000));

    oracle.set_price(&Asset::Stellar(xlm.clone()), &XLM_CRASH_14);
    assert_eq!(shield.health(), Some(12_750_000));

    let res = shield.defend(&keeper);
    assert!(res.repaid > 0);
    assert!(res.hf_after.unwrap() >= 16_000_000);
    assert_eq!(TokenClient::new(&env, &usdc).balance(&keeper), res.tip);
}

#[test]
fn test_factory_validation_owner_auth_and_no_admin_backdoor() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let admin = Address::generate(&env);
    let owner = Address::generate(&env);
    let stranger = Address::generate(&env);
    let pool = Address::generate(&env);
    let oracle = Address::generate(&env);
    let usdc = Address::generate(&env);

    let wasm_hash = env.deployer().upload_contract_wasm(shield_wasm::WASM);
    let factory_id = env.register(ShieldFactory, (&admin, &wasm_hash));
    let factory = ShieldFactoryClient::new(&env, &factory_id);

    // Non-owner cannot create a Shield for `owner`
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &factory_id,
            fn_name: "create",
            args: (
                owner.clone(),
                pool.clone(),
                oracle.clone(),
                usdc.clone(),
                13_000_000i128,
                16_000_000i128,
                5_000 * ONE_TOKEN,
                50u32,
                3_000 * ONE_TOKEN,
            )
                .into_val(&env),
            sub_invokes: &[],
        },
    }]);
    assert!(factory
        .try_create(
            &owner,
            &pool,
            &oracle,
            &usdc,
            &13_000_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &(3_000 * ONE_TOKEN),
        )
        .is_err());

    // Parameter validation (tip_bps > 100, trigger_hf < 1.10, daily_cap == 0)
    env.mock_all_auths();
    assert_eq!(
        factory.try_create(
            &owner,
            &pool,
            &oracle,
            &usdc,
            &13_000_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &101,
            &(3_000 * ONE_TOKEN),
        ),
        Err(Ok(Error::TipTooHigh))
    );
    assert_eq!(
        factory.try_create(
            &owner,
            &pool,
            &oracle,
            &usdc,
            &10_999_999,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &(3_000 * ONE_TOKEN),
        ),
        Err(Ok(Error::InvalidParams))
    );
    assert_eq!(
        factory.try_create(
            &owner,
            &pool,
            &oracle,
            &usdc,
            &13_000_000,
            &16_000_000,
            &(5_000 * ONE_TOKEN),
            &50,
            &0,
        ),
        Err(Ok(Error::InvalidParams))
    );

    // Valid creation succeeds; factory admin is NOT the Shield owner and has no control over it.
    let shield_addr = factory.create(
        &owner,
        &pool,
        &oracle,
        &usdc,
        &13_000_000,
        &16_000_000,
        &(5_000 * ONE_TOKEN),
        &50,
        &(3_000 * ONE_TOKEN),
    );
    let shield = shield_wasm::Client::new(&env, &shield_addr);
    assert_eq!(shield.get_config().owner, owner);
    assert_ne!(shield.get_config().owner, admin);

    // Factory admin calling pause() on the deployed Shield must be rejected.
    env.set_auths(&[]);
    env.mock_auths(&[MockAuth {
        address: &admin,
        invoke: &MockAuthInvoke {
            contract: &shield_addr,
            fn_name: "pause",
            args: soroban_sdk::vec![&env],
            sub_invokes: &[],
        },
    }]);
    assert!(shield.try_pause().is_err());
}

#[test]
fn test_factory_multiple_owners_and_pools_and_wasm_hash_auth() {
    let env = Env::default();
    env.cost_estimate().budget().reset_unlimited();
    let admin = Address::generate(&env);
    let stranger = Address::generate(&env);
    let owner1 = Address::generate(&env);
    let owner2 = Address::generate(&env);
    let pool1 = Address::generate(&env);
    let pool2 = Address::generate(&env);
    let oracle = Address::generate(&env);
    let usdc = Address::generate(&env);

    let wasm_hash = env.deployer().upload_contract_wasm(shield_wasm::WASM);
    let factory_id = env.register(ShieldFactory, (&admin, &wasm_hash));
    let factory = ShieldFactoryClient::new(&env, &factory_id);

    env.mock_all_auths();
    let s11 = factory.create(&owner1, &pool1, &oracle, &usdc, &13_000_000, &16_000_000, &(5_000 * ONE_TOKEN), &50, &(3_000 * ONE_TOKEN));
    let s12 = factory.create(&owner1, &pool2, &oracle, &usdc, &13_000_000, &16_000_000, &(5_000 * ONE_TOKEN), &50, &(3_000 * ONE_TOKEN));
    let s21 = factory.create(&owner2, &pool1, &oracle, &usdc, &13_000_000, &16_000_000, &(5_000 * ONE_TOKEN), &50, &(3_000 * ONE_TOKEN));

    assert_ne!(s11, s12);
    assert_ne!(s11, s21);
    assert_ne!(s12, s21);
    assert_eq!(factory.count(), 3);
    assert_eq!(factory.shields().len(), 3);
    assert_eq!(factory.shield_of(&owner1, &pool1), Some(s11.clone()));
    assert_eq!(factory.shield_of(&owner1, &pool2), Some(s12));
    assert_eq!(factory.shield_of(&owner2, &pool1), Some(s21));

    // Non-admin cannot rotate wasm hash
    let new_hash = soroban_sdk::BytesN::from_array(&env, &[7u8; 32]);
    env.set_auths(&[]);
    env.mock_auths(&[MockAuth {
        address: &stranger,
        invoke: &MockAuthInvoke {
            contract: &factory_id,
            fn_name: "set_wasm_hash",
            args: soroban_sdk::vec![&env, new_hash.clone().into_val(&env)],
            sub_invokes: &[],
        },
    }]);
    assert!(factory.try_set_wasm_hash(&new_hash).is_err());

    // Admin can rotate wasm hash for future deployments without affecting existing Shields
    env.mock_all_auths();
    factory.set_wasm_hash(&new_hash);
    assert_eq!(factory.wasm_hash(), new_hash);
    assert_eq!(shield_wasm::Client::new(&env, &s11).get_config().owner, owner1);
}
