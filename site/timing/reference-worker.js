// Only the byte-for-byte pinned v1.4 gzip has this serialization. Stream
// one series at a time instead of cloning a 145 MB decoded object to the UI.
const integrity = 'sha256-aJPLEoRibBJSLp6QGZqiF69zzI12Bo9HVMcH7eLxo1c=';
async function load(url) {
  const res = await fetch(url, {integrity, credentials: 'omit', referrerPolicy: 'no-referrer'});
  if (!res.ok) throw new Error('No reference');
  const input = res.body.pipeThrough(new DecompressionStream('gzip')).pipeThrough(new TextDecoderStream()).getReader();
  const names = new Map(), series = [];
  function add(entry) {
    const {benchmark, axis, kind, parameters, cases} = JSON.parse(entry);
    const slim = cases.map(({x, parameters, launches}) => {
      const times = [], kernels = [];
      for (const launch of launches) {
        const name = launch[0].split('(', 1)[0].replace(/^void /, '').replace(/\.kd$/, '').trim();
        if (!names.has(name)) names.set(name, names.size);
        kernels.push(names.get(name));
        times.push(launch.at(-1));
      }
      return [x, parameters, times, kernels];
    });
    series.push({benchmark, axis, kind, parameters, cases: slim});
  }
  const delimiter = '},{"benchmark":';
  let buffer = '', from = 0;
  for (;;) {
    const {value, done} = await input.read();
    if (done) break;
    buffer += value;
    let end;
    while ((end = buffer.indexOf(delimiter, from)) !== -1) {
      add(buffer.slice(series.length ? 0 : buffer.indexOf('{"benchmark":'), end + 1));
      buffer = buffer.slice(end + 2);
      from = 0;
    }
    from = Math.max(0, buffer.length - delimiter.length);
  }
  add(buffer.trimEnd().slice(0, -2));
  return {names: [...names.keys()], series};
}

self.onmessage = async ({data}) => {
  try { self.postMessage(await load(data)); }
  catch { self.postMessage({error: 'Could not load the pinned v1.4 reference. Open recorded cases only.'}); }
};
