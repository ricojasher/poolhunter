import { createPublicClient, http, parseAbi, parseAbiItem, getAddress, formatUnits, type Address, type Hex } from 'viem';
import { base } from 'viem/chains';
import httpServer from 'http';
import fs from 'fs';

const pub = createPublicClient({ chain: base, transport: http(process.env.BASE_RPC_URL!, { timeout: 20000, retryCount: 0 }) });
const TARGET = getAddress(process.env.TARGET_TOKEN!);
const CHUNK = BigInt(process.env.CHUNK_SIZE || '10');
const HOURS = BigInt(process.env.HOURS_BACK || '24');
const DELAY_MS = Number(process.env.DELAY_MS || '350');
const MIN_WETH = Number(process.env.MIN_WETH || '0.34');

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
  'function stable() view returns (bool)',
]);

const AERO_V2_FACTORY_ABI = parseAbi(['function getFee(address pool, bool _stable) view returns (uint256)']);

const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
]);

type BlockSwap = { pool: Address; txHash: Hex; a0: bigint; a1: bigint };

async function safeGetLogs(fromBlock: bigint, toBlock: bigint) {
  let step = toBlock - fromBlock + 1n;
  let cursor = fromBlock;
  const results: any[] = [];

  while (cursor <= toBlock) {
    const end = cursor + step - 1n > toBlock ? toBlock : cursor + step - 1n;
    try {
      results.push(...(await pub.getLogs({ events: SWAPS, fromBlock: cursor, toBlock: end })));
      cursor = end + 1n;
    } catch (e: any) {
      const msg = String(e?.message || '');
      if (e?.status === 429 || msg.includes('429')) {
        await sleep(5000);
      } else if (step > 2n && (msg.includes('10000') || msg.includes('limit') || msg.includes('range'))) {
        step = step / 2n;
      } else {
        throw e;
      }
    }
  }
  return results;
}

async function batchedMulticall(contracts: any[], size = 200) {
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

  const blockMap = new Map<bigint, BlockSwap[]>();
  console.log(`HUNTER_START | target=${TARGET} | blocks=${start}..${latest}`);

  for (let from = start; from <= latest; from += CHUNK) {
    const to = from + CHUNK - 1n > latest ? latest : from + CHUNK - 1n;
    const logs = await safeGetLogs(from, to);

    for (const l of logs) {
      if (!l.transactionHash) continue;
      const a = l.args as any;
      const a0 = a.amount0 !== undefined ? BigInt(a.amount0) : BigInt(a.amount0In) - BigInt(a.amount0Out);
      const a1 = a.amount1 !== undefined ? BigInt(a.amount1) : BigInt(a.amount1In) - BigInt(a.amount1Out);
      if (a0 === 0n && a1 === 0n) continue;

      const list = blockMap.get(l.blockNumber) || [];
      list.push({ pool: getAddress(l.address), txHash: l.transactionHash, a0, a1 });
      blockMap.set(l.blockNumber, list);
    }

    if ((from - start) % (CHUNK * 10n) === 0n) {
      console.log(`SCANNING | ${Number(((from - start) * 100n) / (totalBlocks || 1n))}% | blocksWithSwaps=${blockMap.size}`);
    }
    await sleep(DELAY_MS);
  }

  const activeBlocks: [bigint, BlockSwap[]][] = [];
  const candidatePools = new Set<Address>();

  for (const [block, swaps] of blockMap) {
    const uniq = new Set(swaps.map((s) => s.pool));
    if (uniq.size < 2) continue;
    activeBlocks.push([block, swaps]);
    uniq.forEach((p) => candidatePools.add(p));
  }

  const poolList = Array.from(candidatePools);
  const metaRes = await batchedMulticall(
    poolList.flatMap((address) => [
      { address, abi: POOL_ABI, functionName: 'token0' },
      { address, abi: POOL_ABI, functionName: 'token1' },
      { address, abi: POOL_ABI, functionName: 'factory' },
      { address, abi: POOL_ABI, functionName: 'fee' },
      { address, abi: POOL_ABI, functionName: 'stable' },
    ]),
    250
  );

  const meta = new Map<Address, { t0: Address; t1: Address; dex: string; factory: Address | null; fee: number | null; stable: boolean | null }>();
  for (let i = 0; i < poolList.length; i++) {
    const [r0, r1, rf, rfee, rstab] = metaRes.slice(i * 5, i * 5 + 5);
    if (r0.status !== 'success' || r1.status !== 'success') continue;
    const factory = rf.status === 'success' ? getAddress(rf.result) : null;
    const fLower = factory?.toLowerCase() || '';
    meta.set(poolList[i], {
      t0: getAddress(r0.result),
      t1: getAddress(r1.result),
      dex: FACTORIES[fLower] || fLower || 'Unknown',
      factory,
      fee: rfee.status === 'success' ? Number(rfee.result) : null,
      stable: rstab.status === 'success' ? Boolean(rstab.result) : null,
    });
  }

  const relevantBlocks = activeBlocks.filter(([, swaps]) =>
    swaps.some((s) => {
      const m = meta.get(s.pool);
      return m && (m.t0 === TARGET || m.t1 === TARGET);
    })
  );

  const txHashesToFetch = new Set<Hex>();
  for (const [, swaps] of relevantBlocks) {
    swaps.forEach((s) => txHashesToFetch.add(s.txHash));
  }

  const txFromMap = new Map<Hex, Address>();
  const txList = Array.from(txHashesToFetch);
  for (let i = 0; i < txList.length; i += 25) {
    const batch = txList.slice(i, i + 25);
    const txs = await Promise.all(batch.map((hash) => pub.getTransaction({ hash }).catch(() => null)));
    txs.forEach((tx, idx) => { if (tx) txFromMap.set(batch[idx], getAddress(tx.from)); });
    await sleep(DELAY_MS);
  }

  const hits = new Map<Address, bigint[]>();
  const lastPriceInTarget = new Map<Address, number>();

  for (const [block, swaps] of relevantBlocks) {
    const bySender = new Map<Address, BlockSwap[]>();
    for (const s of swaps) {
      const sender = txFromMap.get(s.txHash);
      if (!sender) continue;
      const list = bySender.get(sender) || [];
      list.push(s);
      bySender.set(sender, list);

      const pt = meta.get(s.pool);
      if (pt && (pt.t0 === TARGET || pt.t1 === TARGET)) {
        const other = pt.t0 === TARGET ? pt.t1 : pt.t0;
        const tAmt = Math.abs(Number(pt.t0 === TARGET ? s.a0 : s.a1));
        const oAmt = Math.abs(Number(pt.t0 === TARGET ? s.a1 : s.a0));
        if (oAmt > 0 && tAmt > 0) lastPriceInTarget.set(other, tAmt / oAmt);
      }
    }

    for (const senderSwaps of bySender.values()) {
      const uniqPools = new Set(senderSwaps.map((s) => s.pool));
      if (uniqPools.size < 2) continue;

      let boughtTarget = false;
      let soldTarget = false;
      for (const s of senderSwaps) {
        const pt = meta.get(s.pool);
        if (!pt || (pt.t0 !== TARGET && pt.t1 !== TARGET)) continue;
        const targetDelta = pt.t0 === TARGET ? s.a0 : s.a1;
        if (targetDelta < 0n) boughtTarget = true;
        if (targetDelta > 0n) soldTarget = true;
      }

      if (boughtTarget && soldTarget) {
        for (const p of uniqPools) {
          const pt = meta.get(p);
          if (pt && (pt.t0 === TARGET || pt.t1 === TARGET)) {
            const list = hits.get(p) || [];
            list.push(block);
            hits.set(p, list);
          }
        }
      }
    }
  }

  const activePools = Array.from(hits.keys());

  const v2Pools = activePools.filter((p) => meta.get(p)!.fee === null);
  if (v2Pools.length > 0) {
    const v2FeeRes = await batchedMulticall(
      v2Pools.map((p) => {
        const m = meta.get(p)!;
        return {
          address: m.factory || '0x420DD381b31aEf6683db6B902084cB0FFECe40Da',
          abi: AERO_V2_FACTORY_ABI,
          functionName: 'getFee',
          args: [p, m.stable ?? false],
        };
      }),
      200
    );
    v2Pools.forEach((p, idx) => {
      const res = v2FeeRes[idx];
      meta.get(p)!.fee = res.status === 'success' ? Number(res.result) * 100 : 3000;
    });
  }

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

  const ranked = activePools
    .map((pool, i) => {
      const m = meta.get(pool)!;
      const [b0r, b1r] = balRes.slice(i * 2, i * 2 + 2);
      const b0 = b0r.status === 'success' ? b0r.result : 0n;
      const b1 = b1r.status === 'success' ? b1r.result : 0n;
      const i0 = tokInfo.get(m.t0)!;
      const i1 = tokInfo.get(m.t1)!;

      const isT0 = m.t0 === TARGET;
      const targetBal = Number(formatUnits(isT0 ? b0 : b1, isT0 ? i0.dec : i1.dec));
      const otherRaw = Number(isT0 ? b1 : b0);
      const otherAddr = isT0 ? m.t1 : m.t0;
      const rate = lastPriceInTarget.get(otherAddr);
      const totalLiqInTarget = targetBal + (rate ? (otherRaw * rate) / 10 ** (isT0 ? i0.dec : i1.dec) : targetBal);
      const blocks = hits.get(pool)!;

      return {
        pool,
        dex: m.dex,
        pair: `${i0.sym}/${i1.sym}`,
        fee: m.fee,
        token0: m.t0,
        token1: m.t1,
        totalLiquidityWeth: Number(totalLiqInTarget.toFixed(4)),
        liquidity: {
          token0: `${Number(formatUnits(b0, i0.dec)).toFixed(4)} ${i0.sym}`,
          token1: `${Number(formatUnits(b1, i1.dec)).toFixed(4)} ${i1.sym}`,
        },
        mevCount: blocks.length,
        mevTimestamps: blocks.map((b) => Number(head.timestamp - (latest - b) * 2n)),
      };
    })
    .filter((item) => item.totalLiquidityWeth >= MIN_WETH)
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
