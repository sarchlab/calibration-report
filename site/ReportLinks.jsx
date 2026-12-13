import {ActionIcon} from '@mantine/core';
import {useCallback, useEffect, useState} from 'react';

export const projectHref = (key) => '?project=' + encodeURIComponent(key);
export const runHref = (key) => '?run=' + encodeURIComponent(key);

const prefix = 'report-';

function targetHash(parts) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  const binary = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('');
  return prefix + btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

export const benchmarkAnchor = (group, benchmark) => targetHash(['benchmark', group, benchmark]);
export const chartAnchor = (group, benchmark, parameters, unit, program = false) =>
  targetHash(['chart', group, benchmark, parameters, unit, ...(program ? [null, null, true] : [])]);
export const summaryAnchor = (scope, chart, unit = null) =>
  targetHash(['summary', scope, chart, unit]);
// A point of a benchmark chart, by its group, benchmark, plot id (exact and
// run-scoped) and x; `unit` and `series` name the plot and curve to select
// it in.
export const pointAnchor = (group, benchmark, plot, x, unit, series, program = false) =>
  targetHash(['point', group, benchmark, plot, x, unit, series, ...(program ? [true] : [])]);

function readTarget() {
  const id = window.location.hash.slice(1);
  if (!id.startsWith(prefix)) return null;
  try {
    const binary = atob(id.slice(prefix.length).replaceAll('-', '+').replaceAll('_', '/'));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const [kind, group, name, parameters, x, unit, series, program] =
      JSON.parse(new TextDecoder().decode(bytes));
    if (typeof name !== 'string') return null;
    if (kind === 'point' && typeof group === 'string' && Number.isFinite(x) &&
        Number.isSafeInteger(parameters) && parameters >= 0 &&
        typeof unit === 'string' && typeof series === 'string')
      return {id, kind, group, name, plot: parameters, x, unit, series, program};
    if (kind === 'summary' && (group === null || typeof group === 'string'))
      return {id, kind, group, name};
    if (typeof group === 'string' &&
        (kind === 'benchmark' || (kind === 'chart' && typeof parameters === 'string')))
      return {id, kind, group, name, parameters, program};
  } catch {
    // An unrelated or malformed fragment does not select a report view.
  }
  return null;
}

// A deep link may first need to select a tab, then load a page over the API.
// The caller resolves a point target itself, or `redirect`s it to another
// target (its benchmark, say) that this hook then scrolls to.
export function useReportTarget() {
  const [target, setTarget] = useState(readTarget);
  const cancelTarget = useCallback((expected) => {
    setTarget((current) => expected && current !== expected ? current : null);
  }, []);
  const redirect = useCallback((expected, next) => {
    setTarget((current) => (current === expected ? next : current));
  }, []);
  useEffect(() => {
    const changed = () => {
      document.querySelector('[data-current-permalink]')?.removeAttribute('data-current-permalink');
      setTarget(readTarget());
    };
    window.addEventListener('hashchange', changed);
    return () => window.removeEventListener('hashchange', changed);
  }, []);
  useEffect(() => {
    if (!target || target.kind === 'point') return;
    // A target hidden for now (the desktop summary under pinned details)
    // is scrolled to once it shows.
    const find = () => {
      const heading = document.getElementById(target.id);
      if (!heading || heading.checkVisibility?.() === false) return;
      observer.disconnect();
      heading.setAttribute('data-current-permalink', '');
      heading.scrollIntoView?.({block: 'start'});
      cancelTarget(target);
    };
    const observer = new MutationObserver(find);
    // Classes too: the body's tell when pinned details close.
    observer.observe(document.body, {childList: true, subtree: true, attributeFilter: ['class']});
    find();
    return () => observer.disconnect();
  }, [target, cancelTarget]);
  return [target, cancelTarget, redirect];
}

export function SectionLink({id, title}) {
  return (
    <ActionIcon
      component="a"
      href={'#' + id}
      variant="subtle"
      className="section-link"
      size={24}
      aria-label={'Link to ' + title}
      title="Permalink"
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24"
        fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
        <path d="M10 13a4 4 0 0 0 6 0l3-3a4 4 0 0 0-6-6l-2 2m3 5a4 4 0 0 0-6 0l-3 3a4 4 0 0 0 6 6l2-2" />
      </svg>
    </ActionIcon>
  );
}
