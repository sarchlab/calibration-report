import {createHash} from 'node:crypto';

export const digest = (value) => createHash('sha256').update(value).digest('hex');
export const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
export const text = (v, bytes) => typeof v === 'string' && v.trim() && !/[\p{Cc}]/u.test(v) && Buffer.byteLength(v) <= bytes;
export const integer = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
export const runKey = (v) => typeof v === 'string' && /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/.test(v);
export const uuid = (v) => typeof v === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/.test(v);

export class TaskError extends Error {}
export function check(ok, message = 'Invalid task request.', status = 400) {
  if (!ok) throw Object.assign(new TaskError(message), {status});
}
export function fields(data, keys) {
  check(object(data) && Object.keys(data).every(k => keys.includes(k)), 'Invalid or unknown fields.');
}

// Validate the portable subset of the SLAIM task-source contract at submission,
// before a bad file or run could poison a whole claim response.
function paths(mapping, input) {
  check(object(mapping));
  const names = new Set();
  for (const path of Object.keys(mapping)) {
    const parts = path.split('/');
    check(text(path, input ? 1000 : 800) && parts.every(p => text(p, 255) && p !== '.' && p !== '..'),
      'Use plain relative file paths.');
    if (input) check(!['stdout','stderr','.slaim'].includes(parts[0].toLowerCase()), 'Reserved input path.');
    const normalized = path.normalize('NFC').toLowerCase();
    check(!names.has(normalized), 'Conflicting file paths.');
    names.add(normalized);
  }
  for (const path of names) {
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1))
      check(!names.has(path.slice(0, i)), 'A file cannot be a parent directory.');
  }
}

export function validateManifest(data) {
  fields(data, ['run','total','report','benchmarks','job','logicalRun','device']);
  const {job, total, report, benchmarks, logicalRun, device} = data;
  check(integer(total, 1, 2147483647) && object(report) && object(benchmarks) && Object.keys(benchmarks).length);
  if (logicalRun !== undefined || device !== undefined) check(runKey(logicalRun) && text(device, 200));
  fields(job, ['name','intent','files','constraints']);
  if (job.name !== undefined) check(text(job.name, 200));
  if (job.intent !== undefined) check(typeof job.intent === 'string' && job.intent.length <= 4000);
  const {constraints = {}, files = {}} = job;
  fields(constraints, ['os','arch','labels']);
  if (constraints.os !== undefined) check(['linux','macos'].includes(constraints.os));
  if (constraints.arch !== undefined) check(['arm64','x86_64'].includes(constraints.arch));
  const {labels = []} = constraints;
  check(Array.isArray(labels) && labels.length <= 100 && labels.every(l => text(l, 200)));
  paths(files, false);
  for (const file of Object.values(files)) {
    fields(file, ['url','sha256']);
    check(typeof file.url === 'string' && URL.canParse(file.url) &&
      ['https:', 'data:'].includes(new URL(file.url).protocol) &&
      typeof file.sha256 === 'string' && /^[\da-f]{64}$/.test(file.sha256), 'Invalid input URL or SHA-256.');
  }
  check(Buffer.byteLength(JSON.stringify(job)) <= 3_000_000, 'Job manifest too large.');
}

function validateWork(work, {constraints = {}, files = {}}) {
  fields(work, ['command','resources','env','inputs','estimateMinutes']);
  const {command, resources, env = {}, inputs = {}, estimateMinutes = 1} = work;
  check(typeof command === 'string' && command.trim() && Buffer.byteLength(JSON.stringify(work)) <= 256000);
  fields(resources, ['cores','memoryMb','gpus','diskMb']);
  const {cores, memoryMb, gpus = 0, diskMb = 0} = resources;
  check([cores, memoryMb, estimateMinutes].every(n => Number.isFinite(n) && n > 0) &&
    Number.isSafeInteger(gpus) && gpus >= 0 && Number.isFinite(diskMb) && diskMb >= 0, 'Invalid resource request.');
  check(object(env) && Object.entries(env).every(([k,v]) => /^[A-Za-z_]\w*$/.test(k) && typeof v === 'string'));
  paths(inputs, true);
  for (const pattern of Object.values(inputs)) {
    check(text(pattern, 1000), 'Invalid input file reference.');
    for (const os of constraints.os ? [constraints.os] : ['linux','macos']) {
      for (const arch of constraints.arch ? [constraints.arch] : ['arm64','x86_64']) {
        const path = pattern.replaceAll('{os}', os).replaceAll('{arch}', arch);
        check(Object.hasOwn(files, path), 'Missing input file for an eligible platform.');
      }
    }
  }
}

// Order of object keys must not enable another task to overwrite a configuration.
const canonical = (value) => JSON.stringify(value, (_, v) => object(v)
  ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);

export function validateTask(item, manifest) {
  fields(item, ['task','labOnly','maxAttempts','work','points']);
  const {task, labOnly = false, maxAttempts = 3, work, points} = item;
  check(text(task, 200) && typeof labOnly === 'boolean' && integer(maxAttempts, 1, 10));
  validateWork(work, manifest.job);
  check(Array.isArray(points) && points.length && object(points[0]), 'Expected report points.');
  const {group, benchmark, x, non_scaling_params: params} = points[0];
  check(typeof group === 'string' && Object.hasOwn(manifest.report.groups, group) &&
    typeof benchmark === 'string' && Object.hasOwn(manifest.benchmarks, benchmark) && Number.isFinite(x));
  const spec = manifest.benchmarks[benchmark];
  check(object(params) && Object.values(params).every(v => typeof v === 'string' || typeof v === 'boolean' || Number.isFinite(v)) &&
    Object.keys(params).length === Object.keys(spec.params).length - 1 &&
    Object.keys(params).every(k => Object.hasOwn(spec.params, k) && k !== spec.scaling_param), 'Invalid parameters.');
  // Numbered launch parameters collapse into a different historical identity in the viewer.
  check(!/^#[0-9]+ /.test(params.launch), 'Use the launch field for kernel launches.');
  const simulators = Object.keys(spec.values).filter(k => spec.values[k].role === 'simulator_output');
  const references = Object.keys(spec.values).filter(k => spec.values[k].role === 'hardware_measurement');
  const launches = new Set();
  for (const [index, p] of points.entries()) {
    fields(p, ['group','benchmark','x','non_scaling_params','launch','values']);
    check(p.group === group && p.benchmark === benchmark && p.x === x &&
      canonical(p.non_scaling_params) === canonical(params), 'A task must describe exactly one configuration.');
    if (p.launch !== undefined || points.length > 1) {
      fields(p.launch, ['kernel','index']);
      check(text(p.launch.kernel, 200) && integer(p.launch.index, 1, 2147483647));
      launches.add(canonical(p.launch));
      check(launches.size === index + 1, 'Duplicate kernel launch.');
    }
    check(object(p.values) && simulators.length && simulators.every(k => p.values[k] === null) &&
      references.every(k => Number.isFinite(p.values[k])) &&
      Object.entries(p.values).every(([k,v]) => Object.hasOwn(spec.values, k) &&
        (simulators.includes(k) || Number.isFinite(v))), 'Supply hardware values and declare all simulator outputs as null.');
  }
  return {task, labOnly, maxAttempts, work, points, configuration: digest(canonical([group, benchmark, x, params]))};
}

// Only fill the explicitly declared slots. Neither the executor's file names nor
// arbitrary identifiers from its result enter the public report.
export function completedPoints(report, points) {
  if (report.exitCode !== 0 || !object(report.files) || !object(report.missing) ||
      Object.keys(report.missing).length || Object.keys(report.files).length !== 1) return null;
  const file = report.files['result.json'];
  if (typeof file !== 'string') return null;
  const bytes = Buffer.from(file, 'base64');
  if (bytes.length > 4 * 1024 * 1024 || bytes.toString('base64') !== file) return null;
  let result;
  try { result = JSON.parse(new TextDecoder('utf8', {fatal: true}).decode(bytes)); } catch { return null; }
  if (!object(result) || Object.keys(result).length !== 1 ||
      !Array.isArray(result.values) || result.values.length !== points.length) return null;
  const rows = [];
  for (const [i, p] of points.entries()) {
    const values = result.values[i];
    const slots = Object.keys(p.values).filter(k => p.values[k] === null);
    if (!object(values) || Object.keys(values).length !== slots.length ||
        !slots.every(k => Number.isFinite(values[k]))) return null;
    rows.push({...p, values: {...p.values, ...values}});
  }
  return rows;
}
