import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  Address,
  Asset,
  Contract,
  Networks,
  Operation,
  hash,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  BackstopContractV2,
  EmitterContract,
  I128MAX,
  PoolContractV2,
  PoolFactoryContractV2,
  RequestType,
} from "@blend-capital/blend-sdk";
import {
  ROOT_DIR,
  SCALE_7,
  TRUE_PRICES,
  assetStellar,
  getHorizon,
  getRpc,
  loadDeployment,
  loadKeypair,
  readTokenBalance,
  resetAllMockFeeds,
  saveDeployment,
  sendClassicOp,
  submitContractCall,
  submitOp,
} from "../replay/lib.mjs";

const WASM_V1 = path.join(ROOT_DIR, "blend-utils/wasm_v1");
const WASM_V2 = path.join(ROOT_DIR, "blend-utils/wasm_v2");
const CHAOS_WASM = path.join(ROOT_DIR, "contracts/target/wasm32v1-none/release/chaos_feed.wasm");
const NULL_ADDRESS = "GCVJMEUXNIN7BYI4ERWW66ZJNTXRU2AWM65ZDYOODH5ZEZUM7UZXDEAD";

const BACKSTOP_LP_PER_POOL = 50_001n * SCALE_7;

const RESERVE_CONFIGS = [
  {
    symbol: "tUSTRY",
    metadata: {
      index: 0,
      decimals: 7,
      c_factor: 750_0000, // 0.75
      l_factor: 750_0000, // 0.75
      util: 700_0000,
      max_util: 950_0000,
      r_base: 5000,
      r_one: 50_0000,
      r_two: 200_0000,
      r_three: 1_000_0000,
      reactivity: 50,
      supply_cap: I128MAX,
      enabled: true,
    },
  },
  {
    symbol: "tUSDC",
    metadata: {
      index: 1,
      decimals: 7,
      c_factor: 900_0000, // 0.90
      l_factor: 1_000_0000, // 1.00
      util: 700_0000,
      max_util: 950_0000,
      r_base: 5000,
      r_one: 30_0000,
      r_two: 100_0000,
      r_three: 1_000_0000,
      reactivity: 20,
      supply_cap: I128MAX,
      enabled: true,
    },
  },
  {
    symbol: "tXLM",
    metadata: {
      index: 2,
      decimals: 7,
      c_factor: 750_0000, // 0.75
      l_factor: 1_000_0000, // 1.00
      util: 500_0000,
      max_util: 950_0000,
      r_base: 5000,
      r_one: 30_0000,
      r_two: 200_0000,
      r_three: 1_000_0000,
      reactivity: 50,
      supply_cap: I128MAX,
      enabled: true,
    },
  },
];

const LP_SEED_AMOUNTS = {
  tUSDC: 1_500_000n * SCALE_7,
  tXLM: 500_000n * SCALE_7,
  tUSTRY: 100_000n * SCALE_7,
};

function ensureIdentity(name) {
  try {
    return execFileSync("stellar", ["keys", "address", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    console.log(`Generating and funding testnet identity '${name}'...`);
    execFileSync("stellar", ["keys", "generate", name, "--network", "testnet", "--fund"], {
      stdio: "inherit",
    });
    return execFileSync("stellar", ["keys", "address", name], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }
}

function deploySacCli(code, issuerPub, identity = "alice") {
  const out = execFileSync(
    "stellar",
    ["contract", "asset", "deploy", "--asset", `${code}:${issuerPub}`, "--source-account", identity, "--network", "testnet"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  ).trim();
  const lines = out.split(/\s+/).filter(Boolean);
  return lines[lines.length - 1];
}

function installWasmCli(wasmPath, identity = "alice") {
  const out = execFileSync(
    "stellar",
    ["contract", "install", "--wasm", wasmPath, "--source-account", identity, "--network", "testnet"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  ).trim();
  const lines = out.split(/\s+/).filter(Boolean);
  return lines[lines.length - 1];
}

function deployChaosFeedCli(adminPub, identity = "alice") {
  const out = execFileSync(
    "stellar",
    [
      "contract",
      "deploy",
      "--wasm",
      CHAOS_WASM,
      "--source-account",
      identity,
      "--network",
      "testnet",
      "--",
      "--admin",
      adminPub,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }
  ).trim();
  const lines = out.split(/\s+/).filter(Boolean);
  return lines[lines.length - 1];
}

function computeContractId(deployerPub, saltBuf) {
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(
    new xdr.HashIdPreimageContractId({
      networkId: hash(Buffer.from(Networks.TESTNET)),
      contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
        new xdr.ContractIdPreimageFromAddress({
          address: Address.fromString(deployerPub).toScAddress(),
          salt: saltBuf,
        })
      ),
    })
  );
  const idHash = hash(preimage.toXDR());
  return Address.contract(idHash).toString();
}

async function ensureTrustlineAndBalance(horizon, issuerKp, targetKp, code, minAmount) {
  const asset = new Asset(code, issuerKp.publicKey());
  const acct = await horizon.loadAccount(targetKp.publicKey());
  const existing = acct.balances.find(
    (b) => b.asset_code === code && b.asset_issuer === issuerKp.publicKey()
  );
  if (!existing) {
    await sendClassicOp(horizon, targetKp, Operation.changeTrust({ asset }));
    console.log(`  trustline ${code} opened for ${targetKp.publicKey().slice(0, 8)}...`);
  }
  const current = existing ? Number(existing.balance) : 0;
  const need = Number(minAmount) - current;
  if (need > 0) {
    const amountStr = need.toFixed(7);
    await sendClassicOp(
      horizon,
      issuerKp,
      Operation.payment({
        destination: targetKp.publicKey(),
        asset,
        amount: amountStr,
      })
    );
    console.log(`  minted ${amountStr} ${code} -> ${targetKp.publicKey().slice(0, 8)}...`);
  }
}

async function main() {
  const dep = loadDeployment();
  const server = getRpc(dep);
  const horizon = getHorizon();

  console.log("=== 1. Identities ===");
  const alicePub = ensureIdentity("alice");
  const bobPub = ensureIdentity("bob");
  const issuerPub = ensureIdentity("issuer");
  const lpPub = ensureIdentity("lp");

  const aliceKp = loadKeypair("alice");
  const bobKp = loadKeypair("bob");
  const issuerKp = loadKeypair("issuer");
  const lpKp = loadKeypair("lp");

  dep.identities = {
    alice: alicePub,
    bob: bobPub,
    issuer: issuerPub,
    lp: lpPub,
  };
  saveDeployment(dep);
  console.log("  alice:", alicePub);
  console.log("  bob:  ", bobPub);
  console.log("  issuer:", issuerPub);
  console.log("  lp:   ", lpPub);

  console.log("\n=== 2. Mock Tokens (SAC, 7 decimals) ===");
  dep.mockTokens = dep.mockTokens || {};
  dep.backstopTokens = dep.backstopTokens || {};

  for (const code of ["tUSTRY", "tUSDC", "tXLM"]) {
    if (!dep.mockTokens[code]?.sac) {
      const sac = deploySacCli(code, issuerPub);
      dep.mockTokens[code] = {
        code,
        issuer: issuerPub,
        sac,
        decimals: 7,
        truePriceUsd: TRUE_PRICES[code].usd,
      };
      saveDeployment(dep);
    }
    console.log(`  ${code}: ${dep.mockTokens[code].sac}`);
  }
  for (const code of ["bBLND", "bUSDC"]) {
    if (!dep.backstopTokens[code]?.sac) {
      const sac = deploySacCli(code, issuerPub);
      dep.backstopTokens[code] = { code, issuer: issuerPub, sac, decimals: 7 };
      saveDeployment(dep);
    }
    console.log(`  ${code}: ${dep.backstopTokens[code].sac}`);
  }

  console.log("\n=== 3. Trustlines & Classic Minting ===");
  // Alice: honest user for S2
  await ensureTrustlineAndBalance(horizon, issuerKp, aliceKp, "tXLM", 500_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, aliceKp, "tUSDC", 50_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, aliceKp, "tUSTRY", 20_000);
  // Alice needs initial comet seed liquidity (1000 bBLND + 25 bUSDC)
  await ensureTrustlineAndBalance(horizon, issuerKp, aliceKp, "bBLND", 1_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, aliceKp, "bUSDC", 25);

  // Bob: attacker in S1, liquidator in S2
  await ensureTrustlineAndBalance(horizon, issuerKp, bobKp, "tUSTRY", 100_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, bobKp, "tUSDC", 2_000_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, bobKp, "tXLM", 200_000);

  // LP: liquidity provider & backstop depositor (needs extra buffer for both pools + re-runs)
  await ensureTrustlineAndBalance(horizon, issuerKp, lpKp, "tUSDC", 5_000_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, lpKp, "tXLM", 2_000_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, lpKp, "tUSTRY", 500_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, lpKp, "bBLND", 2_000_000);
  await ensureTrustlineAndBalance(horizon, issuerKp, lpKp, "bUSDC", 200_000);

  console.log("\n=== 4. Reference Stand-in Feeds (ref_feed_1, ref_feed_2) ===");
  if (!dep.contracts.refFeed1) {
    dep.contracts.refFeed1 = deployChaosFeedCli(alicePub);
    saveDeployment(dep);
  }
  if (!dep.contracts.refFeed2) {
    dep.contracts.refFeed2 = deployChaosFeedCli(alicePub);
    saveDeployment(dep);
  }
  console.log("  chaosFeed: ", dep.contracts.chaosFeed);
  console.log("  refFeed1:  ", dep.contracts.refFeed1);
  console.log("  refFeed2:  ", dep.contracts.refFeed2);

  await resetAllMockFeeds(server, dep, aliceKp);

  console.log("\n=== 5. Register Mock Assets in Bulwark Oracle ===");
  for (const sym of ["tUSTRY", "tUSDC", "tXLM"]) {
    const sac = dep.mockTokens[sym].sac;
    const cfgScVal = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("band_ok_bps"), val: xdr.ScVal.scvU32(100) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("band_warn_bps"), val: xdr.ScVal.scvU32(300) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("max_age_s"), val: xdr.ScVal.scvU64(xdr.Uint64.fromString("900")) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("min_agree"), val: xdr.ScVal.scvU32(2) }),
      new xdr.ScMapEntry({
        key: xdr.ScVal.scvSymbol("sources"),
        val: xdr.ScVal.scvVec(
          [dep.contracts.chaosFeed, dep.contracts.refFeed1, dep.contracts.refFeed2].map((addr) =>
            xdr.ScVal.scvMap([
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("contract"), val: Address.fromString(addr).toScVal() }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("key"), val: xdr.ScVal.scvSymbol(sym) }),
              new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("kind"), val: xdr.ScVal.scvU32(0) }),
            ])
          )
        ),
      }),
    ]);
    await submitContractCall(
      server,
      dep,
      aliceKp,
      dep.contracts.bulwarkOracle,
      "set_asset",
      Address.fromString(alicePub).toScVal(),
      assetStellar(sac),
      cfgScVal
    );
    console.log(`  registered ${sym} (${sac}) on bulwark_oracle`);
  }

  console.log("\n=== 6. Private Blend v2 Stack ===");
  dep.blend = dep.blend || {};
  dep.blend.hashes = dep.blend.hashes || {};

  const wasmFiles = {
    comet: path.join(WASM_V1, "comet.wasm"),
    cometFactory: path.join(WASM_V1, "comet_factory.wasm"),
    emitter: path.join(WASM_V1, "emitter.wasm"),
    poolFactoryV2: path.join(WASM_V2, "pool_factory.wasm"),
    backstopV2: path.join(WASM_V2, "backstop.wasm"),
    lendingPoolV2: path.join(WASM_V2, "pool.wasm"),
  };
  for (const [k, p] of Object.entries(wasmFiles)) {
    if (!dep.blend.hashes[k]) {
      dep.blend.hashes[k] = installWasmCli(p);
      saveDeployment(dep);
    }
    console.log(`  wasm ${k}: ${dep.blend.hashes[k].slice(0, 16)}...`);
  }

  const bBlndSac = dep.backstopTokens.bBLND.sac;
  const bUsdcSac = dep.backstopTokens.bUSDC.sac;

  // Deploy Comet Factory
  if (!dep.blend.cometFactory) {
    const salt = crypto.randomBytes(32);
    const id = computeContractId(alicePub, salt);
    const op = Operation.createCustomContract({
      address: Address.fromString(alicePub),
      wasmHash: Buffer.from(dep.blend.hashes.cometFactory, "hex"),
      salt,
    }).toXDR("base64");
    await submitOp(server, dep, aliceKp, op);
    const cf = new Contract(id);
    await submitContractCall(
      server,
      dep,
      aliceKp,
      id,
      "init",
      xdr.ScVal.scvBytes(Buffer.from(dep.blend.hashes.comet, "hex"))
    );
    dep.blend.cometFactory = id;
    saveDeployment(dep);
    console.log("  deployed cometFactory:", id);
  }

  // Deploy Comet 80/20 bBLND:bUSDC pool
  if (!dep.blend.comet) {
    const salt = crypto.randomBytes(32);
    const op = new Contract(dep.blend.cometFactory)
      .call(
        "new_c_pool",
        xdr.ScVal.scvBytes(salt),
        Address.fromString(alicePub).toScVal(),
        xdr.ScVal.scvVec([Address.fromString(bBlndSac).toScVal(), Address.fromString(bUsdcSac).toScVal()]),
        xdr.ScVal.scvVec([nativeToScVal(8_000_000n, { type: "i128" }), nativeToScVal(2_000_000n, { type: "i128" })]),
        xdr.ScVal.scvVec([nativeToScVal(1000n * SCALE_7, { type: "i128" }), nativeToScVal(25n * SCALE_7, { type: "i128" })]),
        nativeToScVal(30_000n, { type: "i128" })
      )
      .toXDR("base64");
    const res = await submitOp(
      server,
      dep,
      aliceKp,
      op,
      (x) => scValToNative(xdr.ScVal.fromXDR(x, "base64"))
    );
    const cometId = res.value;
    await submitContractCall(
      server,
      dep,
      aliceKp,
      cometId,
      "set_controller",
      Address.fromString(NULL_ADDRESS).toScVal()
    );
    dep.blend.comet = cometId;
    saveDeployment(dep);
    console.log("  deployed comet (80/20 bBLND:bUSDC):", cometId);
  }

  // Compute deterministic IDs for PoolFactory & Backstop (they reference each other)
  if (!dep.blend.emitter || !dep.blend.poolFactoryV2 || !dep.blend.backstopV2) {
    const emitterSalt = crypto.randomBytes(32);
    const factorySalt = crypto.randomBytes(32);
    const backstopSalt = crypto.randomBytes(32);

    const emitterId = dep.blend.emitter || computeContractId(alicePub, emitterSalt);
    const factoryId = dep.blend.poolFactoryV2 || computeContractId(alicePub, factorySalt);
    const backstopId = dep.blend.backstopV2 || computeContractId(alicePub, backstopSalt);

    if (!dep.blend.emitter) {
      const op = Operation.createCustomContract({
        address: Address.fromString(alicePub),
        wasmHash: Buffer.from(dep.blend.hashes.emitter, "hex"),
        salt: emitterSalt,
      }).toXDR("base64");
      await submitOp(server, dep, aliceKp, op);
      const emitter = new EmitterContract(emitterId);
      await submitOp(
        server,
        dep,
        aliceKp,
        emitter.initialize({
          blnd_token: bBlndSac,
          backstop: backstopId,
          backstop_token: dep.blend.comet,
        }),
        EmitterContract.parsers.initialize
      );
      dep.blend.emitter = emitterId;
      saveDeployment(dep);
      console.log("  deployed emitter:", emitterId);
    }

    if (!dep.blend.poolFactoryV2) {
      await submitOp(
        server,
        dep,
        aliceKp,
        PoolFactoryContractV2.deploy(
          alicePub,
          dep.blend.hashes.poolFactoryV2,
          {
            backstop: backstopId,
            blnd_id: bBlndSac,
            pool_hash: Buffer.from(dep.blend.hashes.lendingPoolV2, "hex"),
          },
          factorySalt
        ),
        PoolFactoryContractV2.parsers.constructor
      );
      dep.blend.poolFactoryV2 = factoryId;
      saveDeployment(dep);
      console.log("  deployed poolFactoryV2:", factoryId);
    }

    if (!dep.blend.backstopV2) {
      await submitOp(
        server,
        dep,
        aliceKp,
        BackstopContractV2.deploy(
          alicePub,
          dep.blend.hashes.backstopV2,
          {
            backstop_token: dep.blend.comet,
            emitter: emitterId,
            usdc_token: bUsdcSac,
            blnd_token: bBlndSac,
            pool_factory: factoryId,
            drop_list: [],
          },
          backstopSalt
        ),
        BackstopContractV2.parsers.deploy
      );
      dep.blend.backstopV2 = backstopId;
      saveDeployment(dep);
      console.log("  deployed backstopV2:", backstopId);
    }
  }

  // Mint LP tokens on Comet for `lp` if needed (100,002 LP covers both pools at 50,001 each)
  const lpCometBal = await readTokenBalance(server, lpPub, dep.blend.comet, lpPub);
  const neededLpTokens = BACKSTOP_LP_PER_POOL * 2n;
  if (lpCometBal < neededLpTokens) {
    // Check how much already deposited in backstops later; mint enough for both
    const toMint = neededLpTokens - lpCometBal;
    console.log(`  joining comet for lp (minting ${toMint / SCALE_7} LP tokens)...`);
    const joinOp = new Contract(dep.blend.comet)
      .call(
        "join_pool",
        nativeToScVal(toMint, { type: "i128" }),
        xdr.ScVal.scvVec([
          nativeToScVal(1_500_000n * SCALE_7, { type: "i128" }),
          nativeToScVal(50_000n * SCALE_7, { type: "i128" }),
        ]),
        Address.fromString(lpPub).toScVal()
      )
      .toXDR("base64");
    await submitOp(server, dep, lpKp, joinOp);
  }

  console.log("\n=== 7. Deploy, Configure, Fund Backstop & Activate Pools A & B ===");
  dep.pools = dep.pools || {};
  const poolFactory = new PoolFactoryContractV2(dep.blend.poolFactoryV2);
  const backstop = new BackstopContractV2(dep.blend.backstopV2);

  const poolSpecs = [
    { key: "A", name: "BulwarkDemoA", oracle: dep.contracts.chaosFeed, label: "Stock (single thin feed)" },
    { key: "B", name: "BulwarkDemoB", oracle: dep.contracts.bulwarkOracle, label: "Protected (Bulwark Oracle)" },
  ];

  for (const spec of poolSpecs) {
    if (!dep.pools[spec.key]?.id) {
      const salt = crypto.randomBytes(32);
      const res = await submitOp(
        server,
        dep,
        aliceKp,
        poolFactory.deployPool({
          admin: alicePub,
          name: spec.name,
          salt,
          oracle: spec.oracle,
          backstop_take_rate: 100_0000, // 10%
          max_positions: 8,
          min_collateral: 0n,
        }),
        PoolFactoryContractV2.parsers.deployPool
      );
      const poolId = res.value;
      dep.pools[spec.key] = {
        id: poolId,
        name: spec.name,
        label: spec.label,
        oracle: spec.oracle,
        backstopTakeRate: 100_0000,
        maxPositions: 8,
        minCollateral: "0",
        status: 6,
        reserves: RESERVE_CONFIGS.map((r) => ({
          symbol: r.symbol,
          sac: dep.mockTokens[r.symbol].sac,
          index: r.metadata.index,
          c_factor: r.metadata.c_factor,
          l_factor: r.metadata.l_factor,
        })),
        backstopFunded: false,
        lpSeeded: false,
      };
      saveDeployment(dep);
      console.log(`  deployed Pool ${spec.key} (${spec.name}): ${poolId}`);
    }

    const poolMeta = dep.pools[spec.key];
    const pool = new PoolContractV2(poolMeta.id);

    // Ensure reserves are configured
    if (!poolMeta.reservesSet) {
      for (const rc of RESERVE_CONFIGS) {
        const asset = dep.mockTokens[rc.symbol].sac;
        await submitOp(
          server,
          dep,
          aliceKp,
          pool.queueSetReserve({ asset, metadata: rc.metadata }),
          PoolContractV2.parsers.queueSetReserve
        );
        await submitOp(
          server,
          dep,
          aliceKp,
          pool.setReserve(asset),
          PoolContractV2.parsers.setReserve
        );
        console.log(`  Pool ${spec.key}: set reserve ${rc.symbol} (idx ${rc.metadata.index})`);
      }
      poolMeta.reservesSet = true;
      saveDeployment(dep);
    }

    // Deposit backstop LP tokens
    if (!poolMeta.backstopFunded) {
      await submitOp(
        server,
        dep,
        lpKp,
        backstop.deposit({
          from: lpPub,
          pool_address: poolMeta.id,
          amount: BACKSTOP_LP_PER_POOL,
        }),
        BackstopContractV2.parsers.deposit
      );
      poolMeta.backstopFunded = true;
      saveDeployment(dep);
      console.log(`  Pool ${spec.key}: deposited 50,001 bBLND:bUSDC LP into backstop`);
    }

    // Activate pool (status = 0 Admin-Active)
    if (poolMeta.status !== 0) {
      await submitOp(server, dep, aliceKp, pool.setStatus(0), PoolContractV2.parsers.setStatus);
      poolMeta.status = 0;
      saveDeployment(dep);
      console.log(`  Pool ${spec.key}: activated (status = 0 Admin-Active)`);
    }

    // Seed LP liquidity (1,500,000 tUSDC, 500,000 tXLM, 100,000 tUSTRY)
    if (!poolMeta.lpSeeded) {
      const supplyRequests = [
        { request_type: RequestType.Supply, address: dep.mockTokens.tUSDC.sac, amount: LP_SEED_AMOUNTS.tUSDC },
        { request_type: RequestType.Supply, address: dep.mockTokens.tXLM.sac, amount: LP_SEED_AMOUNTS.tXLM },
        { request_type: RequestType.Supply, address: dep.mockTokens.tUSTRY.sac, amount: LP_SEED_AMOUNTS.tUSTRY },
      ];
      await submitOp(
        server,
        dep,
        lpKp,
        pool.submit({
          from: lpPub,
          spender: lpPub,
          to: lpPub,
          requests: supplyRequests,
        }),
        PoolContractV2.parsers.submit
      );
      poolMeta.lpSeeded = true;
      saveDeployment(dep);
      console.log(`  Pool ${spec.key}: lp supplied 1,500,000 tUSDC, 500,000 tXLM, 100,000 tUSTRY`);
    }
  }

  console.log("\n✅ Step 2 deployment complete! Updated deployments/testnet.json");
}

main().catch((err) => {
  console.error("DEPLOY FAILED:", err);
  process.exit(1);
});
