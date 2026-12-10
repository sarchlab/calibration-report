// Which groups the Overview summary covers, shared by both viewers.
import {Button} from '@mantine/core';
import {useCallback, useMemo, useState} from 'react';
import {MAX_SELECTABLE_GROUPS} from './model.js';

// A run offers the choice when it has a headline group and 2 to
// MAX_SELECTABLE_GROUPS groups; any other run has only its default Overview.
const selectable = (groups) =>
  groups.length >= 2 &&
  groups.length <= MAX_SELECTABLE_GROUPS &&
  groups.some(({headline}) => headline);

// The keys of the selected `groups` ([{key, name, headline}]): all groups
// until the viewer toggles one, and always at least one. The choice lasts
// while the page is open. (A project page's run cards and trend use the
// headline groups, defaultGroups.) Returns [selected, toggle].
export function useOverviewGroups(groups) {
  const [choice, setChoice] = useState(null);
  const selected = useMemo(() => {
    const chosen = selectable(groups) ? groups.filter(({key}) => choice?.includes(key)) : [];
    return new Set((chosen.length ? chosen : groups).map(({key}) => key));
  }, [groups, choice]);
  const toggle = useCallback(
    (key) => {
      const next = selected.has(key)
        ? [...selected].filter((other) => other !== key)
        : [...selected, key];
      if (next.length) setChoice(next);
    },
    [selected],
  );
  return [selected, toggle];
}

// One toggle per group, above the Overview summary, when there is a choice.
export function OverviewGroups({groups, selected, toggle}) {
  if (!selectable(groups)) return null;
  return (
    <div className="overview-groups" role="group" aria-label="Groups in the summary">
      {groups.map(({key, name}) => {
        const on = selected.has(key);
        // Not `disabled`, which would drop keyboard focus.
        const last = on && selected.size === 1;
        return (
          <Button
            key={key}
            size="compact-sm"
            variant={on ? 'filled' : 'default'}
            aria-pressed={on}
            aria-disabled={last || undefined}
            title={last ? 'At least one group stays selected' : undefined}
            onClick={() => toggle(key)}
          >
            {name}
          </Button>
        );
      })}
    </div>
  );
}
