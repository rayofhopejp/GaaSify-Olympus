import prices from '../docs/data/ec2-mac-prices-2026-12-27.json' with { type: 'json' };

// Offline budget calculator. No AWS SDK, credentials, network or resource operations.
const rate = Number(process.argv[2] ?? '160');
if (!Number.isFinite(rate) || rate <= 0) throw new Error('Provide a positive budget JPY/USD rate');
const region = prices.regions.find(item => item.region === 'us-east-1')!;
const scenarios = [
  { name: '月1枠', windows: 1, hoursPerWindow: 24 },
  { name: '月4枠（週1相当）', windows: 4, hoursPerWindow: 24 },
  { name: '月8枠', windows: 8, hoursPerWindow: 24 },
  { name: '毎日別枠', windows: 30, hoursPerWindow: 24 },
];
console.log(`Public price snapshot: ${prices.observedAt}; region=${region.region}; budget FX=${rate} JPY/USD`);
console.log('200 GB gp3; 30-day month; no snapshots/extra IOPS/IPv4/transfer/tax.');
console.log('| 構成 | 利用 | Host USD | gp3 USD | 合計 USD | 予算円換算 |');
console.log('|---|---|---:|---:|---:|---:|');
for (const family of ['mac2', 'mac2-m2', 'mac-m4'] as const) {
  const host = region.hosts[family];
  if (!host) throw new Error('Missing price');
  for (const scenario of scenarios) {
    const hours = scenario.windows * Math.max(24, scenario.hoursPerWindow);
    const compute = hours * host.usdPerHostHour;
    const storage = 200 * region.gp3UsdPerGBMonth * hours / 720;
    const total = compute + storage;
    console.log(`| ${family}.metal | ${scenario.name} | ${compute.toFixed(2)} | ${storage.toFixed(2)} | ${total.toFixed(2)} | ${Math.round(total * rate).toLocaleString('ja-JP')}円 |`);
  }
}
console.log(`EBS retained all month: $${(200 * region.gp3UsdPerGBMonth).toFixed(2)}/month instead of window-prorated storage.`);
console.log(`100 GB standard snapshot retained all month: $${(100 * region.snapshotUsdPerGBMonth).toFixed(2)}/month extra.`);
console.log('24 hours/window is a budgeting assumption. Exclude non-billable scrubbing; include any billable delay until host release.');
