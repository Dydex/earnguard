#![no_std]
//! Admin-set SEP-40 price feed for the Earn Guard testnet demo.
//!
//! Blend pools read `decimals` and `lastprice`. The demo needs prices it
//! controls, so the deployer sets them. This is a test fixture: never point a
//! pool holding real funds at it.

use soroban_sdk::{contract, contractimpl, contracttype, Address, Env, Symbol, Vec};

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

#[contracttype]
enum Key {
    Admin,
    Price(Address),
}

#[contract]
pub struct DemoOracle;

#[contractimpl]
impl DemoOracle {
    pub fn __constructor(e: Env, admin: Address) {
        e.storage().instance().set(&Key::Admin, &admin);
    }

    /// Set prices with 7 decimals.
    pub fn set_prices(e: Env, assets: Vec<Address>, prices: Vec<i128>) {
        let admin: Address = e.storage().instance().get(&Key::Admin).unwrap();
        admin.require_auth();
        for (asset, price) in assets.iter().zip(prices.iter()) {
            e.storage().instance().set(&Key::Price(asset), &price);
        }
        e.storage().instance().extend_ttl(100_000, 500_000);
    }

    pub fn decimals(_e: Env) -> u32 {
        7
    }

    pub fn resolution(_e: Env) -> u32 {
        300
    }

    pub fn base(e: Env) -> Asset {
        Asset::Other(Symbol::new(&e, "USD"))
    }

    /// Always reports the current ledger time, so prices never go stale.
    pub fn lastprice(e: Env, asset: Asset) -> Option<PriceData> {
        let Asset::Stellar(a) = asset else {
            return None;
        };
        e.storage()
            .instance()
            .get::<_, i128>(&Key::Price(a))
            .map(|price| PriceData {
                price,
                timestamp: e.ledger().timestamp(),
            })
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, vec};

    #[test]
    fn admin_sets_prices() {
        let e = Env::default();
        e.mock_all_auths();
        let admin = Address::generate(&e);
        let usdc = Address::generate(&e);
        let id = e.register(DemoOracle, (admin,));
        let c = DemoOracleClient::new(&e, &id);
        assert_eq!(c.lastprice(&Asset::Stellar(usdc.clone())), None);
        c.set_prices(&vec![&e, usdc.clone()], &vec![&e, 1_0000000]);
        assert_eq!(c.lastprice(&Asset::Stellar(usdc)).unwrap().price, 1_0000000);
    }
}
