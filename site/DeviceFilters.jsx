import {Button} from '@mantine/core';
import {useState} from 'react';
import {Level} from './Level.jsx';
import {defaultGroups} from './model.js';

// Keep the filter state in the URL, including the selected baseline. Back
// from a device's benchmark page restores the same comparison.
export function useDeviceQuery() {
  const [query, setQuery] = useState(() => new URLSearchParams(window.location.search));
  function change(key, values) {
    const next = new URLSearchParams(query);
    if (key === 'reset') {
      for (const k of ['device', 'group', 'baseline', 'level']) next.delete(k);
    } else next.delete(key);
    for (const value of values) next.append(key, value);
    if (key === 'device' && values.length && !values.includes(next.get('baseline')))
      next.delete('baseline');
    window.history.replaceState(window.history.state, '', '?' + next);
    setQuery(next);
  }
  return {query, change, program: query.get('level') !== 'kernel'};
}

function Options({label, options, selected, change}) {
  if (!options.length) return null;
  return (
    <div className="overview-groups" role="group" aria-label={label}>
      <strong>{label}</strong>
      {options.map(({key, name}) => {
        const on = selected.includes(key);
        const last = on && selected.length === 1;
        return (
          <Button size="compact-sm" key={key} variant={on ? 'filled' : 'default'}
            aria-pressed={on} aria-disabled={last || undefined}
            onClick={() => {
              if (!last) change(on ? selected.filter((id) => key !== id) : [...selected, key]);
            }}>
            {name}
          </Button>
        );
      })}
    </div>
  );
}

export function DeviceFilters({runs, filters, project = false}) {
  const {query, change, program} = filters;
  const devices = new Map();
  const groups = new Map();
  const defaults = new Set();
  const include = (declarations = []) => {
    for (const {key, name} of declarations) {
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(name);
    }
    for (const group of project ? defaultGroups(declarations) : declarations) defaults.add(group.key);
  };
  for (const run of runs) {
    if (run.devices) {
      for (const {key, result, progress} of run.devices) {
        devices.set(key, {key, name: key});
        include((result ?? progress).groups);
      }
    } else {
      devices.set('', {key: '', name: 'Unspecified'});
      include(run.groups);
    }
  }
  const chosen = (key, fallback) => query.has(key) ? query.getAll(key) : [...fallback];
  const canReset = !program || query.has('device') || query.has('group') || query.has('baseline');
  return (
    <div className="device-filters">
      {(devices.size > 1 || !devices.has('')) && (
        <Options label="Devices" options={[...devices.values()]} selected={chosen('device', devices.keys())}
          change={(keys) => change('device', keys.length === devices.size ? [] : keys)} />
      )}
      {groups.size > 1 && (
        <Options label="Groups" options={Array.from(groups, ([key, names]) => ({key, name: [...names].join(' / ')}))} selected={chosen('group', defaults)}
          change={(keys) => change('group', keys)} />
      )}
      <Level label={project ? 'Project level' : 'Summary level'} program={program}
        onChange={(program) => change('level', program ? [] : ['kernel'])} />
      {canReset && (
        <Button variant="subtle" size="compact-xs" onClick={() => change('reset', [])}>
          Reset filters
        </Button>
      )}
    </div>
  );
}
