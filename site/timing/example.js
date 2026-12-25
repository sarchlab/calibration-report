// A deterministic worked example. Neither side comes from a release.
export const example = {
  version: 1,
  device: 'Example GPU',
  protocol: 'Synthetic v1',
  reference: 'Illustrative values only',
  unit: 'launch',
  counts: [16, 256, 4096],
  range: [256, 4096],
  start: 'Before submission',
  stop: 'When the original wait returns',
  preparation: 'Fresh processes for first use. Warm queues for repeated launches.',
  cases: [
    [1, 64, 'Final wait', 2000, 2200, 3800, 4000],
    [8, 64, 'Final wait', 2400, 2000, 3900, 3800],
    [16, 64, 'Every launch', 8000, 8400, 9900, 9600],
    [32, 64, 'Every launch', 9000, 14400, 10000, 12500],
  ].map(([blocks, threads, wait, cost, predicted, first, startup]) => {
    const contract = 'example-v1-' + blocks;
    const batch = (step, fixed) => [16, 256, 4096].map((n) => n * step + fixed);
    return {
      benchmark: 'Empty Kernel', label: blocks + ' × ' + threads, wait, contract,
      hardware: {
        contract, first: [first - 50, first, first + 30],
        batches: [batch(cost - 40, 1000), batch(cost, 1200), batch(cost + 60, 1100)],
      },
      simulation: {contract, first: [startup], batches: [batch(predicted, 800)]},
    };
  }),
};
