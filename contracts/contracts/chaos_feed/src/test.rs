#![cfg(test)]

use super::*;
use soroban_sdk::{testutils::{Address as _, Ledger}, symbol_short, Env};

#[test]
fn chaos_feed_lifecycle() {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(1_700_000_000);

    let admin = Address::generate(&env);
    let id = env.register(ChaosFeed, (&admin,));
    let client = ChaosFeedClient::new(&env, &id);
    let xlm = Asset::Other(symbol_short!("XLM"));

    assert_eq!(client.decimals(), 14);
    assert_eq!(client.resolution(), 300);
    assert_eq!(client.lastprice(&xlm), None);

    client.set_price(&admin, &xlm, &11_400_000_000_000);
    assert_eq!(
        client.lastprice(&xlm),
        Some(PriceData {
            price: 11_400_000_000_000,
            timestamp: 1_700_000_000,
        })
    );

    client.set_price_at(&admin, &xlm, &11_400_000_000_000, &1_699_990_000);
    assert_eq!(client.lastprice(&xlm).unwrap().timestamp, 1_699_990_000);

    client.clear(&admin, &xlm);
    assert_eq!(client.lastprice(&xlm), None);
}
