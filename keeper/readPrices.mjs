import { Account, Contract, rpc, TransactionBuilder, Networks, xdr, scValToNative, BASE_FEE } from "@stellar/stellar-sdk";

const server = new rpc.Server("https://soroban-testnet.stellar.org");
const PUBKEY = process.env.PUBKEY; // alice's public G... address

async function view(contractId, method, ...args) {
  const acct = new Account(PUBKEY, "0");
  const tx = new TransactionBuilder(acct, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(30).build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  return scValToNative(sim.result.retval);
}

const other = (s) => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol(s)]);
const REFLECTOR = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";

const decimals = await view(REFLECTOR, "decimals");
const last = await view(REFLECTOR, "lastprice", other("XLM"));
console.log("decimals:", decimals);
console.log("XLM price:", Number(last.price) / 10 ** decimals, "updated:", new Date(Number(last.timestamp) * 1000));