import {Button} from '@mantine/core';
import {useState} from 'react';

export function Level({label, program, onChange}) {
  return (
    <div className="overview-groups report-level" role="group" aria-label={label}>
      {['Program', 'Kernel'].map((name) => {
        const selected = program === (name === 'Program');
        return (
          <Button key={name} size="compact-sm" variant={selected ? 'filled' : 'default'}
            aria-pressed={selected} onClick={() => !selected && onChange(!program)}>
            {name}
          </Button>
        );
      })}
      <span className="muted">{program ? 'Sum of all launches per configuration' :
        'Individual launches in statistics, calls summed per kernel in charts'}</span>
    </div>
  );
}

export function useLevels() {
  const [program, setProgram] = useState(true);
  const [programs, setPrograms] = useState(new Set());
  const select = (key, value) => setPrograms((previous) => {
    if (previous.has(key) === value) return previous;
    const next = new Set(previous);
    if (value) next.add(key);
    else next.delete(key);
    return next;
  });
  return {program, setProgram, programs, select};
}
