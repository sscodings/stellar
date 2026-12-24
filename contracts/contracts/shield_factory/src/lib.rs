#![no_std]

//! Bulwark Shield Factory — deploys at most one `ShieldAccount` per `(owner, pool)`
//! using a deterministic salt derived from `(owner, pool)` and maintains an indexed
//! on-chain registry.
//!
//! Security invariant: the factory has NO admin backdoor and NO reference stored inside
//! deployed Shields. After `create()` returns, the factory cannot pause, configure,
//! borrow from, or move funds out of any Shield.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, xdr::ToXdr, Address,
    Bytes, BytesN, Env, IntoVal, Val, Vec,
};

pub const MAX_TIP_BPS: u32 = 100;
pub const MIN_TRIGGER_HF: i128 = 11_000_000; // 1.10 (7 decimals)

/// Event emitted when a new ShieldAccount is deployed via the factory.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ShieldCreated {
    #[topic]
    pub owner: Address,
    #[topic]
    pub pool: Address,
    pub shield: Address,
    pub daily_cap: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    WasmHash,
    Count,
    Shield(Address, Address),
    ShieldAt(u32),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    DuplicateShield = 1,
    InvalidParams = 2,
    TipTooHigh = 3,
    MathOverflow = 4,
}

#[contract]
pub struct ShieldFactory;

#[contractimpl]
impl ShieldFactory {
    /// Initialize the factory with an admin address and uploaded `ShieldAccount` WASM hash.
    pub fn __constructor(env: Env, admin: Address, shield_wasm_hash: BytesN<32>) {
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage()
            .instance()
            .set(&DataKey::WasmHash, &shield_wasm_hash);
        env.storage().instance().set(&DataKey::Count, &0u32);
    }

    /// Return the factory admin (controls only `set_wasm_hash` for future deployments).
    pub fn admin(env: Env) -> Address {
        env.storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set")
    }

    /// Return the current `ShieldAccount` WASM hash used for new deployments.
    pub fn wasm_hash(env: Env) -> BytesN<32> {
        env.storage()
            .instance()
            .get(&DataKey::WasmHash)
            .expect("wasm hash not set")
    }

    /// Rotate the WASM hash used for *future* Shield deployments only.
    /// Does NOT affect any previously deployed Shield.
    pub fn set_wasm_hash(env: Env, new_wasm_hash: BytesN<32>) {
        let admin: Address = env
            .storage()
            .instance()
            .get(&DataKey::Admin)
            .expect("admin not set");
        admin.require_auth();
        env.storage()
            .instance()
            .set(&DataKey::WasmHash, &new_wasm_hash);
    }

    /// Deploy a new `ShieldAccount` owned by `owner` for `pool`.
    /// Requires `owner` authorization, enforces a single Shield per `(owner, pool)`,
    /// and validates the same parameter limits as `ShieldAccount::__constructor`.
    #[allow(clippy::too_many_arguments)]
    pub fn create(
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
    ) -> Result<Address, Error> {
        owner.require_auth();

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

        let map_key = DataKey::Shield(owner.clone(), pool.clone());
        if env.storage().persistent().has(&map_key) {
            return Err(Error::DuplicateShield);
        }

        let wasm_hash: BytesN<32> = env
            .storage()
            .instance()
            .get(&DataKey::WasmHash)
            .expect("wasm hash not set");

        let salt = derive_salt(&env, &owner, &pool);
        let constructor_args: Vec<Val> = (
            owner.clone(),
            pool.clone(),
            oracle,
            repay_asset,
            trigger_hf,
            target_hf,
            max_repay,
            tip_bps,
            daily_cap,
        )
            .into_val(&env);

        let shield = env
            .deployer()
            .with_current_contract(salt)
            .deploy_contract(
                soroban_sdk::ContractExecutable::Wasm(wasm_hash),
                constructor_args,
            );

        let idx: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        let next_count = idx.checked_add(1).ok_or(Error::MathOverflow)?;

        env.storage().persistent().set(&map_key, &shield);
        env.storage()
            .persistent()
            .set(&DataKey::ShieldAt(idx), &shield);
        env.storage().instance().set(&DataKey::Count, &next_count);

        ShieldCreated {
            owner,
            pool,
            shield: shield.clone(),
            daily_cap,
        }
        .publish(&env);

        Ok(shield)
    }

    /// Look up the Shield deployed for `(owner, pool)`, if any.
    pub fn shield_of(env: Env, owner: Address, pool: Address) -> Option<Address> {
        env.storage()
            .persistent()
            .get(&DataKey::Shield(owner, pool))
    }

    /// Total number of Shields deployed by this factory.
    pub fn count(env: Env) -> u32 {
        env.storage().instance().get(&DataKey::Count).unwrap_or(0)
    }

    /// Return all Shield addresses registered in this factory (indexed from `0..count()`).
    pub fn shields(env: Env) -> Vec<Address> {
        let count: u32 = env.storage().instance().get(&DataKey::Count).unwrap_or(0);
        let mut out = Vec::new(&env);
        for i in 0..count {
            if let Some(addr) = env.storage().persistent().get(&DataKey::ShieldAt(i)) {
                out.push_back(addr);
            }
        }
        out
    }
}

/// Deterministic 32-byte deployment salt derived from `(owner, pool)` XDR bytes.
fn derive_salt(env: &Env, owner: &Address, pool: &Address) -> BytesN<32> {
    let mut bytes = Bytes::new(env);
    bytes.append(&owner.to_xdr(env));
    bytes.append(&pool.to_xdr(env));
    env.crypto().sha256(&bytes).into()
}

#[cfg(test)]
mod test;
