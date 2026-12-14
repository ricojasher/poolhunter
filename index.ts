import { createPublicClient, http, parseAbi, parseAbiItem, getAddress, formatUnits, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import httpServer from 'http';
import fs from 'fs';

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL!, { timeout: 20000, retryCount: 0 }) });
const TARGET = getAddress(process.env.TARGET_TOKEN!);
const CHUNK = BigInt(process.env.CHUNK_SIZE || '10');
const HOURS = BigInt(process.env.HOURS_BACK || '24');
const MIN_USD = Number(process.env.MIN_LIQ_USD || '500');
const DELAY_MS = Number(process.env.DELAY_MS || '600');

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const FACTORIES: Record<string, string> = {
  '0x33128a8fc17869897dce68ed026d694621f6fdfd': 'UniswapV3',
  '0x0bfbcf9fa4f9c56b0f40a671ad40e0805a091865': 'PancakeSwapV3',
  '0x5e7bb104d84c7cb9b682aac2f3d509f5f406809a': 'AerodromeSlipstream',
  '0x9cb220581b91b0c83223012fe69688b92ad07a76': 'AerodromeSlipstream',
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

const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

type SwapLeg = { pool: Address; block: bigint; logIndex: number; a0: bigint; a1: bigint };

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

async function batchedMulticall(contracts: any[], size = 150) {
  const out: any[] = [];
  for (let i = 0; i < contracts.length; i += size) {
    out.push(...(await pub.multicall({ contracts: contracts.slice(i, i + size), allowFailure: true })));
    await sleep(DELAY_MS);
  }
  return out;
}

async function main() {
  const head = await pub.getBlock();
  const latest = head.number;
  const totalBlocks = HOURS * 1800n;
  const start = latest > totalBlocks ? latest - totalBlocks : 0n;
  const txMap = new Map<Hex, SwapLeg[]>();

  console.log(`HUNTER_START | target=${TARGET} | hours=${HOURS} | minUsd=$${MIN_USD} | blocks=${start}..${latest}`);

  for (let from = start; from <= latest; from += CHUNK) {
    const to = from + CHUNK - 1n > latest ? latest : from + CHUNK - 1n;
    const logs = await safeGetLogs(from, to);

    for (const l of logs) {
      if (!l.transactionHash) continue;
      const a = l.args as any;
      const a0 = a.amount0 !== undefined ? BigInt(a.amount0) : BigInt(a.amount0In) - BigInt(a.amount0Out);
      const a1 = a.amount1 !== undefined ? BigInt(a.amount1) : BigInt(a.amount1In) - BigInt(a.amount1Out);
      const list = txMap.get(l.transactionHash) || [];
      list.push({ pool: getAddress(l.address), block: l.blockNumber, logIndex: l.logIndex, a0, a1 });
      txMap.set(l.transactionHash, list);
    }

    if ((from - start) % (CHUNK * 20n) === 0n) {
      console.log(`SCANNING | ${Number(((from - start) * 100n) / (totalBlocks || 1n))}% | txs=${txMap.size}`);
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
  const metaRes = await batchedMulticall(
    poolList.flatMap((address) => [
      { address, abi: POOL_ABI, functionName: 'token0' },
      { address, abi: POOL_ABI, functionName: 'token1' },
      { address, abi: POOL_ABI, functionName: 'factory' },
      { address, abi: POOL_ABI, functionName: 'fee' },
      { address, abi: POOL_ABI, functionName: 'tickSpacing' },
    ]),
    250
  );

  const meta = new Map<Address, { t0: Address; t1: Address; dex: string; fee: number; tickSpacing: number | null }>();
  for (let i = 0; i < poolList.length; i++) {
    const [r0, r1, rf, rfee, rts] = metaRes.slice(i * 5, i * 5 + 5);
    if (r0.status === 'success' && r1.status === 'success') {
      const fAddr = rf.status === 'success' ? rf.result.toLowerCase() : '';
      const dex = FACTORIES[fAddr] || fAddr || 'Unknown';
      const fee = rfee.status === 'success' ? Number(rfee.result) : dex === 'AerodromeV2' ? 50 : 3000;
      meta.set(poolList[i], {
        t0: getAddress(r0.result),
        t1: getAddress(r1.result),
        dex,
        fee,
        tickSpacing: rts.status === 'success' ? Number(rts.result) : null,
      });
    }
  }

  const hits = new Map<Address, { txHash: Hex; block: bigint }[]>();
  const lastPriceInTarget = new Map<Address, number>();

  for (const [txHash, legs] of multiTxs) {
    const firstTok = meta.get(legs[0].pool);
    const lastTok = meta.get(legs[legs.length - 1].pool);
    if (!firstTok || !lastTok) continue;

    const tokenIn = legs[0].a0 > 0n ? firstTok.t0 : firstTok.t1;
    const last = legs[legs.length - 1];
    const tokenOut = last.a0 < 0n ? lastTok.t0 : lastTok.t1;
    if (tokenIn !== tokenOut) continue;

    for (const leg of legs) {
      const pt = meta.get(leg.pool);
      if (!pt || (pt.t0 !== TARGET && pt.t1 !== TARGET)) continue;
      const other = pt.t0 === TARGET ? pt.t1 : pt.t0;
      const tAmt = Math.abs(Number(pt.t0 === TARGET ? leg.a0 : leg.a1));
      const oAmt = Math.abs(Number(pt.t0 === TARGET ? leg.a1 : leg.a0));
      if (oAmt > 0 && tAmt > 0) lastPriceInTarget.set(other, tAmt / oAmt);
    }

    for (const p of new Set(legs.map((x) => x.pool))) {
      const pt = meta.get(p);
      if (pt && (pt.t0 === TARGET || pt.t1 === TARGET)) {
        hits.set(p, [...(hits.get(p) || []), { txHash, block: legs[0].block }]);
      }
    }
  }

  const activePools = Array.from(hits.keys());
  const uniqueTokens = Array.from(new Set(activePools.flatMap((p) => [meta.get(p)!.t0, meta.get(p)!.t1])));

  const tokInfoRes = await batchedMulticall(
    uniqueTokens.flatMap((address) => [
      { address, abi: ERC20_ABI, functionName: 'symbol' },
      { address, abi: ERC20_ABI, functionName: 'decimals' },
    ]),
    200
  );

  const tokInfo = new Map<Address, { sym: string; dec: number }>();
  for (let i = 0; i < uniqueTokens.length; i++) {
    const [rs, rd] = tokInfoRes.slice(i * 2, i * 2 + 2);
    tokInfo.set(uniqueTokens[i], {
      sym: rs.status === 'success' ? rs.result : 'UNK',
      dec: rd.status === 'success' ? Number(rd.result) : 18,
    });
  }

  const balRes = await batchedMulticall(
    activePools.flatMap((p) => {
      const m = meta.get(p)!;
      return [
        { address: m.t0, abi: ERC20_ABI, functionName: 'balanceOf', args: [p] },
        { address: m.t1, abi: ERC20_ABI, functionName: 'balanceOf', args: [p] },
      ];
    }),
    200
  );

  const usdcRate = lastPriceInTarget.get(getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'));
  const wethUsd = usdcRate ? 1 / (usdcRate * 1e12) : 1500;
  const minTargetLiq = MIN_USD / wethUsd;

  const ranked = activePools
    .map((pool, i) => {
      const m = meta.get(pool)!;
      const [b0r, b1r] = balRes.slice(i * 2, i * 2 + 2);
      const b0 = b0r.status === 'success' ? b0r.result : 0n;
      const b1 = b1r.status === 'success' ? b1r.result : 0n;
      const i0 = tokInfo.get(m.t0)!;
      const i1 = tokInfo.get(m.t1)!;

      const isT0 = m.t0 === TARGET;
      const targetRaw = Number(isT0 ? b0 : b1);
      const otherRaw = Number(isT0 ? b1 : b0);
      const otherAddr = isT0 ? m.t1 : m.t0;
      const rate = lastPriceInTarget.get(otherAddr);
      const totalLiqInTarget = (targetRaw + (rate ? otherRaw * rate : targetRaw)) / 10 ** (isT0 ? i0.dec : i1.dec);
      const txs = hits.get(pool)!;

      return {
        pool,
        dex: m.dex,
        pair: `${i0.sym}/${i1.sym}`,
        fee: m.fee,
        tickSpacing: m.tickSpacing,
        token0: m.t0,
        token1: m.t1,
        totalLiquidityWeth: Number(totalLiqInTarget.toFixed(4)),
        liquidity: {
          token0: `${Number(formatUnits(b0, i0.dec)).toFixed(4)} ${i0.sym}`,
          token1: `${Number(formatUnits(b1, i1.dec)).toFixed(4)} ${i1.sym}`,
        },
        mevCount: txs.length,
        mevTimestamps: txs.map((t) => Number(head.timestamp - (latest - t.block) * 2n)),
      };
    })
    .filter((p) => p.totalLiquidityWeth >= minTargetLiq)
    .sort((a, b) => b.totalLiquidityWeth - a.totalLiquidityWeth)
    .map((item, idx) => ({ rank: idx + 1, ...item }));

  fs.writeFileSync('mev_pools.json', JSON.stringify(ranked, null, 2));
  console.log(`HUNTER_DONE | activeMevPools=${ranked.length}`);

  httpServer.createServer((_, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Disposition': 'attachment; filename="mev_pools.json"' });
    res.end(fs.readFileSync('mev_pools.json'));
  }).listen(Number(process.env.PORT || 3000), () => console.log('READY_FOR_DOWNLOAD'));
}

main().catch((e) => { console.error(e); process.exit(1); });
