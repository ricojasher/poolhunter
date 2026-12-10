import { createPublicClient, http, parseAbi, parseAbiItem, getAddress, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import httpServer from 'http';
import fs from 'fs';

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL!, { timeout: 20000, retryCount: 0 }) });
const TARGET = getAddress(process.env.TARGET_TOKEN!);
const CHUNK = BigInt(process.env.CHUNK_SIZE || '10');
const HOURS = BigInt(process.env.HOURS_BACK || '6');
const DELAY_MS = Number(process.env.DELAY_MS || '600');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FACTORIES: Record<string, string> = {
  '0x33128a8fc17869897dce68ed026d694621f6fdfd': 'UniswapV3',
  '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865': 'PancakeSwapV3',
  '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a': 'AerodromeSlipstream',
  '0x420dd381b31aef6683db6b902084cb0ffece40da': 'AerodromeV2',
};

const SWAPS = [
  parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)'),
  parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint128 protocolFeesToken0, uint128 protocolFeesToken1)'),
  parseAbiItem('event Swap(address indexed sender, uint256 amount0In, uint256 amount1In, uint256 amount0Out, uint256 amount1Out, address indexed to)'),
];

const POOL_ABI = parseAbi([
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function factory() view returns (address)',
  'function fee() view returns (uint24)',
  'function tickSpacing() view returns (int24)',
]);

type SwapLeg = { pool: Address; block: string; logIndex: number; a0: bigint; a1: bigint };

async function safeGetLogs(fromBlock: bigint, toBlock: bigint) {
  while (true) {
    try {
      return await pub.getLogs({ events: SWAPS, fromBlock, toBlock });
    } catch (e: any) {
      if (e?.status === 429 || String(e?.message).includes('429')) {
        await sleep(5000);
        continue;
      }
      throw e;
    }
  }
}

async function main() {
  const latest = await pub.getBlockNumber();
  const totalBlocks = HOURS * 1800n;
  const start = latest > totalBlocks ? latest - totalBlocks : 0n;
  const txMap = new Map<Hex, SwapLeg[]>();

  console.log(`HUNTER_START | target=${TARGET} | blocks=${start}..${latest}`);

  for (let from = start; from <= latest; from += CHUNK) {
    const to = from + CHUNK - 1n > latest ? latest : from + CHUNK - 1n;
    const logs = await safeGetLogs(from, to);

    for (const l of logs) {
      if (!l.transactionHash) continue;
      const a = l.args as any;
      const a0 = a.amount0 !== undefined ? BigInt(a.amount0) : BigInt(a.amount0In) - BigInt(a.amount0Out);
      const a1 = a.amount1 !== undefined ? BigInt(a.amount1) : BigInt(a.amount1In) - BigInt(a.amount1Out);
      const list = txMap.get(l.transactionHash) || [];
      list.push({ pool: getAddress(l.address), block: l.blockNumber.toString(), logIndex: l.logIndex, a0, a1 });
      txMap.set(l.transactionHash, list);
    }

    if ((from - start) % (CHUNK * 10n) === 0n) {
      const pct = Number(((from - start) * 100n) / (totalBlocks || 1n));
      console.log(`SCANNING | ${pct}% | txs=${txMap.size}`);
    }
    await sleep(DELAY_MS);
  }

  const multiTxs: [Hex, SwapLeg[]][] = [];
  const candidatePools = new Set<Address>();

  for (const [txHash, legs] of txMap) {
    const uniq = new Set(legs.map((x) => x.pool));
    if (uniq.size < 2) continue;
    legs.sort((a, b) => a.logIndex - b.logIndex);
    multiTxs.push([txHash, legs]);
    uniq.forEach((p) => candidatePools.add(p));
  }

  const poolList = Array.from(candidatePools);
  const meta = new Map<Address, { t0: Address; t1: Address; dex: string; fee: number | null; tickSpacing: number | null }>();

  for (let offset = 0; offset < poolList.length; offset += 100) {
    const batch = poolList.slice(offset, offset + 100);
    const contracts = batch.flatMap((address) => [
      { address, abi: POOL_ABI, functionName: 'token0' as const },
      { address, abi: POOL_ABI, functionName: 'token1' as const },
      { address, abi: POOL_ABI, functionName: 'factory' as const },
      { address, abi: POOL_ABI, functionName: 'fee' as const },
      { address, abi: POOL_ABI, functionName: 'tickSpacing' as const },
    ]);

    const res = await pub.multicall({ contracts, allowFailure: true });
    for (let i = 0; i < batch.length; i++) {
      const [r0, r1, rf, rfee, rts] = res.slice(i * 5, i * 5 + 5);
      if (r0.status === 'success' && r1.status === 'success') {
        const fAddr = rf.status === 'success' ? rf.result.toLowerCase() : '';
        meta.set(batch[i], {
          t0: getAddress(r0.result),
          t1: getAddress(r1.result),
          dex: FACTORIES[fAddr] || fAddr || 'Unknown',
          fee: rfee.status === 'success' ? Number(rfee.result) : null,
          tickSpacing: rts.status === 'success' ? Number(rts.result) : null,
        });
      }
    }
    await sleep(DELAY_MS);
  }

  const hits = new Map<Address, { txHash: Hex; block: string }[]>();

  for (const [txHash, legs] of multiTxs) {
    const firstTok = meta.get(legs[0].pool);
    const lastTok = meta.get(legs[legs.length - 1].pool);
    if (!firstTok || !lastTok) continue;

    const tokenIn = legs[0].a0 > 0n ? firstTok.t0 : firstTok.t1;
    const last = legs[legs.length - 1];
    const tokenOut = last.a0 < 0n ? lastTok.t0 : lastTok.t1;
    if (tokenIn !== tokenOut) continue;

    for (const p of new Set(legs.map((x) => x.pool))) {
      const pt = meta.get(p);
      if (pt && (pt.t0 === TARGET || pt.t1 === TARGET)) {
        hits.set(p, [...(hits.get(p) || []), { txHash, block: legs[0].block }]);
      }
    }
  }

  const out = [...hits.entries()]
    .map(([pool, txs]) => {
      const m = meta.get(pool)!;
      return { pool, dex: m.dex, fee: m.fee, tickSpacing: m.tickSpacing, token0: m.t0, token1: m.t1, mevCount: txs.length, txs };
    })
    .sort((a, b) => b.mevCount - a.mevCount);

  fs.writeFileSync('mev_pools.json', JSON.stringify(out, null, 2));
  console.log(`HUNTER_DONE | activeMevPools=${out.length}`);
  console.log(JSON.stringify(out.slice(0, 15), null, 2));

  httpServer.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="mev_pools.json"' });
    res.end(fs.readFileSync('mev_pools.json'));
  }).listen(Number(process.env.PORT || 3000), () => console.log('READY_FOR_DOWNLOAD'));
}

main().catch((e) => { console.error(e); process.exit(1); });
