#!/usr/bin/env node
// Offline what-if calculation. No credentials, archive, API requests or votes.
import { pathToFileURL } from 'node:url';
import { INITIAL_CONSTITUTION } from '../constitution/charter.ts';
import { LUNA_USD_PER_MILLION, estimateCostUsd } from '../host/physics/ai-providers.ts';
import { BALLOT_AGENT } from '../laws/democracy/ballot-agent.ts';

// Rounded estimates for whole requests, including the context replayed on tool turns.
// See docs/context-democracy-implementation.md for the synthetic workload and exclusions.
const defaults = {
  people: 100, proposals: 30, extra: 0, twice: 0, yen: 150,
  first: 10000, second: 13500, third: 17000, output: 300,
  shared: 1200, hit: 0,
  briefInput: 750, briefOutput: 800,
  readings: INITIAL_CONSTITUTION.stabilityMode === 'off' ? 1 : 2,
};

export function estimateBallotCost(options = {}) {
  const c = { ...defaults, ...options };
  const { canonicalBallotModel: ballot, canonicalLawModel: impact } = INITIAL_CONSTITUTION;
  if ([ballot, impact].some(spec => spec.provider !== 'openai' || spec.model !== 'gpt-6-luna') ||
      BALLOT_AGENT.maxTurns !== 3) throw Error('Update workload and pricing for the active evaluator.');
  for (const [k, v] of Object.entries(c)) {
    if (!Object.hasOwn(defaults, k) || !Number.isFinite(v) || v < 0 ||
        (!['yen', 'extra', 'twice', 'hit'].includes(k) && !Number.isSafeInteger(v))) throw Error('Invalid option ' + k);
  }
  if (!c.people || !c.proposals || !c.yen || c.extra + c.twice > 100 || ![1, 2].includes(c.readings))
    throw Error('Use positive people, proposals and yen, one or two readings and non-overlapping percentages totalling at most 100.');
  if (c.hit > 100) throw Error('The shared-prefix hit rate is a percentage from 0 to 100.');
  const once = c.people * c.readings;
  const second = once * (c.extra + c.twice) / 100;
  const third = once * c.twice / 100;
  const calls = once + second + third;
  const input = c.briefInput + c.first * once + c.second * second + c.third * third;
  const output = c.briefOutput + c.output * calls;
  const tier = ballot.serviceTier;
  const briefCost = estimateCostUsd('openai', impact.model, c.briefInput, c.briefOutput, 0, 0, impact.serviceTier);
  // All turns include the common material, but individual statements never
  // receive an explicit cache breakpoint. Do not assume a hit on the first read.
  const prefix = Math.min(c.shared, c.first, c.second, c.third);
  const shared = prefix < 1024 ? 0 : prefix;
  const price = (strategy) => {
    const usd = p => {
      const common = strategy === 'shared' ? shared : 0;
      const hits = common * (c.hit / 100);
      const writes = strategy === 'all' ? p : common - hits;
      return estimateCostUsd('openai', ballot.model, p, c.output, hits, writes, tier);
    };
    let perProposal = briefCost + usd(c.first) * once + usd(c.second) * second + usd(c.third) * third;
    // A and B have distinct rubrics and cold prefixes.
    if (strategy === 'shared' && c.hit > 0) {
      const cold = estimateCostUsd('openai', ballot.model, c.first, c.output, 0, shared, tier);
      perProposal += c.readings * (cold - usd(c.first));
    }
    const round = n => Number(n.toFixed(6));
    return { usd: round(perProposal), yen: round(perProposal * c.yen),
      totalUsd: round(perProposal * c.proposals), totalYen: round(perProposal * c.proposals * c.yen) };
  };
  return { model: ballot.model, individualTier: tier ?? 'default', briefTier: impact.serviceTier ?? 'default',
    standardUsdPerMillion: LUNA_USD_PER_MILLION, assumptions: c,
    expectedPerProposal: { requests: 1 + calls, inputTokens: input, outputTokens: output },
    ordinaryInput: price('none'), sharedPrefix: price('shared'), allInputWrittenToCache: price('all') };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  if (args.includes('--help')) {
    console.log('npm run estimate:ballot -- ' + Object.entries(defaults).map(([k, v]) => '--' + k + ' ' + v).join(' '));
    console.log('shared is the common prefix size. hit estimates its reuse rate after the first request. No personal data is cached explicitly.');
    console.log('extra and twice are percentages of readings with exactly one or two extra requests. output includes reasoning.');
  } else {
    const options = {};
    for (let i = 0; i < args.length; i += 2) {
      const key = args[i].slice(2);
      if (!args[i].startsWith('--') || !Object.hasOwn(defaults, key) || !args[i + 1]?.trim()) throw Error('See --help');
      options[key] = Number(args[i + 1]);
    }
    console.log(JSON.stringify(estimateBallotCost(options), null, 2));
  }
}
