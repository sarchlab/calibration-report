import {Button, Tooltip, VisuallyHidden} from '@mantine/core';
import {useId, useMemo, useState} from 'react';
import {KERNEL_LAUNCH_LIMIT} from './model.js';

export function Level({label, program, onChange, compact = false, programOnly = false}) {
  const hint = useId();
  const reason = `Kernel view is unavailable because one configuration exceeds ${KERNEL_LAUNCH_LIMIT} launches.`;
  return (
    <div className={compact ? 'curve-level' : 'report-level'}>
      <div className="level-options" role="group" aria-label={label}>
        {(compact ? ['Kernel', 'Program'] : ['Program', 'Kernel']).map((name) => {
          const selected = program === (name === 'Program');
          return (
            <Button key={name} size="compact-sm" variant="subtle"
              disabled={programOnly && name === 'Kernel'}
              aria-describedby={programOnly && name === 'Kernel' ? hint : undefined}
              aria-pressed={selected} onClick={() => !selected && onChange(!program)}>
              {name}
            </Button>
          );
        })}
      </div>
      {programOnly && (
        <>
          <VisuallyHidden id={hint}>{reason}</VisuallyHidden>
          <Tooltip label={reason} multiline maw={230} events={{hover: true, focus: true, touch: true}}>
            <button type="button" className="level-hint" aria-describedby={hint}
              aria-label="Why Kernel view is disabled">i</button>
          </Tooltip>
        </>
      )}
      {!compact && <span className="muted">{program ? 'One total per configuration' : 'One point per launch'}</span>}
    </div>
  );
}

export function useLevels(programOnly) {
  const [program, setProgram] = useState(true);
  const [chosen, setPrograms] = useState(new Set());
  const programs = useMemo(() => programOnly ? new Set([...chosen, ...programOnly]) : chosen, [chosen, programOnly]);
  const select = (key, value) => setPrograms((previous) => {
    if (previous.has(key) === value) return previous;
    const next = new Set(previous);
    if (value) next.add(key);
    else next.delete(key);
    return next;
  });
  return {program, setProgram, programs, select};
}
