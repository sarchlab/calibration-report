// Rodinia-like reports whose points are kernel launches (README,
// "Launches"): each point names its kernel and the kernel's call index
// within its case. NW launches 2·N/16 − 1 diagonals (nw_kernel1 for the
// first N/16, nw_kernel2 for the rest), so its launch count grows with `n`;
// Gaussian interleaves Fan1 and Fan2; SRAD launches its two kernels once per
// iteration at every size.
export const launchValues = {
  hw: {name: 'GPU kernel time', unit: 'ns', role: 'hardware_measurement'},
  sim: {name: 'Simulator kernel time', unit: 'ns', role: 'simulator_output'},
};
export const nwBenchmark = {
  scaling_param: 'n',
  params: {n: {unit: 'cells'}, penalty: {unit: ''}},
  values: launchValues,
};
export const gaussianBenchmark = {
  scaling_param: 'size',
  params: {size: {unit: ''}},
  values: launchValues,
};
export const sradBenchmark = {
  scaling_param: 'size',
  params: {size: {unit: ''}, iterations: {unit: ''}},
  values: launchValues,
};

// The k-th launch of a case (1-based over all kernels) at x.
export const hwOf = (x, k) => x * 10 + k;
export const simOf = (x, k) => Math.round(hwOf(x, k) * (0.9 + (k % 5) / 20));
const launchPoint = (group, benchmark, x, params, kernel, index, k) => ({
  group,
  benchmark,
  x,
  non_scaling_params: params,
  launch: {kernel, index},
  values: {hw: hwOf(x, k), sim: simOf(x, k)},
});

// `unavailable(n, k)` may return a status for the simulator result of the
// k-th launch.
export function nwPoints({
  group = 'gpu',
  benchmark = 'rodinia_nw',
  sizes = [32, 48, 64],
  penalties = [1, 10],
  unavailable = () => null,
} = {}) {
  const data = [];
  for (const penalty of penalties)
    for (const n of sizes)
      for (let k = 1; k < (2 * n) / 16; k++) {
        const first = k <= n / 16;
        const point = launchPoint(
          group, benchmark, n, {penalty},
          first ? 'nw_kernel1' : 'nw_kernel2', first ? k : k - n / 16, k,
        );
        const status = unavailable(n, k);
        if (status) {
          point.values = {hw: point.values.hw};
          point.statuses = {sim: status};
        }
        data.push(point);
      }
  return data;
}

export function gaussianPoints({group = 'gpu', benchmark = 'rodinia_gaussian', sizes = [3, 4]} = {}) {
  const data = [];
  for (const n of sizes)
    for (let k = 1; k <= 2 * (n - 1); k++)
      data.push(
        launchPoint(group, benchmark, n, {}, k % 2 ? 'Fan1' : 'Fan2', Math.ceil(k / 2), k),
      );
  return data;
}

export function sradPoints({
  group = 'gpu',
  benchmark = 'rodinia_srad',
  sizes = [64, 128, 256],
  iterations = [1],
} = {}) {
  return iterations.flatMap((count) =>
    sizes.flatMap((size) =>
      Array.from({length: 2 * count}, (_, i) =>
        launchPoint(
          group, benchmark, size, {iterations: count},
          'srad_cuda_' + ((i % 2) + 1), Math.floor(i / 2) + 1, i + 1,
        ),
      ),
    ),
  );
}

export function launchReport(
  data = [...nwPoints(), ...gaussianPoints(), ...sradPoints()],
  benchmarks = {},
) {
  return {
    report: {title: 'Launches', description: '', live: false, groups: {gpu: {name: 'GPU'}}},
    benchmarks: {
      rodinia_nw: nwBenchmark,
      rodinia_gaussian: gaussianBenchmark,
      rodinia_srad: sradBenchmark,
      ...benchmarks,
    },
    data,
  };
}
