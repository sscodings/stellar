#![no_std]

//! DEMO ONLY — controllable SEP-40-shaped price feed for testing and
//! demonstrating Bulwark's outlier/staleness protection on testnet.
//! Real testnet oracles (Reflector, RedStone) cannot be manipulated.

use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Symbol};

pub const DECIMALS: u32 = 14;
pub const RESOLUTION: u32 = 300;

/// SEP-40 Asset enum.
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

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
enum DataKey {
    Admin,
    Price(Asset),
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    NotAdmin = 1,
    InvalidPrice = 2,
}

#[contract]
pub struct ChaosFeed;

#[contractimpl]
impl ChaosFeed {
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

    /// Rotate the admin address.
    pub fn set_admin(env: Env, admin: Address, new_admin: Address) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        Ok(())
    }

    /// Set a price at the current ledger timestamp (14 decimals).
    pub fn set_price(env: Env, admin: Address, asset: Asset, price_14: i128) -> Result<(), Error> {
        let now = env.ledger().timestamp();
        Self::set_price_at(env, admin, asset, price_14, now)
    }

    /// Set a price with an explicit timestamp in seconds (e.g., to simulate staleness).
    pub fn set_price_at(
        env: Env,
        admin: Address,
        asset: Asset,
        price_14: i128,
        timestamp_s: u64,
    ) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        if price_14 <= 0 {
            return Err(Error::InvalidPrice);
        }
        let data = PriceData {
            price: price_14,
            timestamp: timestamp_s,
        };
        env.storage().persistent().set(&DataKey::Price(asset), &data);
        Ok(())
    }

    /// Clear the stored price so `lastprice` returns `None`.
    pub fn clear(env: Env, admin: Address, asset: Asset) -> Result<(), Error> {
        Self::require_admin(&env, &admin)?;
        env.storage().persistent().remove(&DataKey::Price(asset));
        Ok(())
    }

    /// SEP-40 `lastprice`.
    pub fn lastprice(env: Env, asset: Asset) -> Option<PriceData> {
        env.storage().persistent().get(&DataKey::Price(asset))
    }

    /// SEP-40 `decimals` (14).
    pub fn decimals(_env: Env) -> u32 {
        DECIMALS
    }

    /// SEP-40 `resolution` in seconds (300).
    pub fn resolution(_env: Env) -> u32 {
        RESOLUTION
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

#[cfg(test)]
mod test;
