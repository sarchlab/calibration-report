import {MantineProvider} from '@mantine/core';
import {render, screen} from '@testing-library/react';
import {describe, expect, test} from 'vitest';
import {ReportHeader} from '../site/Layout.jsx';
import {RunCard} from '../site/ProjectRuns.jsx';
import {RUN_IDLE_MS, runStatus, runStatusTitle, withRunStatus} from '../site/model.js';

const now = Date.parse('2026-12-10T12:00:00Z');
const ago = (ms) => new Date(now - ms).toISOString();

describe('runStatus', () => {
  test('a running run is running for just under 24 hours after its last write', () => {
    expect(runStatus({state: 'running', updated_at: ago(0)}, now)).toEqual({status: 'running', ended: null});
    expect(runStatus({state: 'running', updated_at: ago(RUN_IDLE_MS - 1)}, now))
      .toEqual({status: 'running', ended: null});
    // A Date, as Postgres returns it, works too.
    expect(runStatus({state: 'running', updated_at: new Date(now - 1000)}, now).status).toBe('running');
  });

  test('exactly 24 hours or more without a write is finished, stale', () => {
    expect(RUN_IDLE_MS).toBe(24 * 60 * 60 * 1000);
    expect(runStatus({state: 'running', updated_at: ago(RUN_IDLE_MS)}, now)).toEqual({status: 'finished', ended: 'stale'});
    expect(runStatus({state: 'running', updated_at: ago(3 * RUN_IDLE_MS)}, now)).toEqual({status: 'finished', ended: 'stale'});
  });

  test('completed and failed runs are finished however recent', () => {
    expect(runStatus({state: 'completed', updated_at: ago(0)}, now)).toEqual({status: 'finished', ended: 'completed'});
    expect(runStatus({state: 'failed', updated_at: ago(0)}, now)).toEqual({status: 'finished', ended: 'failed'});
  });

  test('the badge tooltip says how a run ended', () => {
    const at = ago(RUN_IDLE_MS + 5);
    const local = new Date(at).toLocaleString();
    expect(runStatusTitle({status: 'finished', ended: 'completed', updated_at: at})).toBe('Workflow finished normally');
    expect(runStatusTitle({status: 'finished', ended: 'failed', updated_at: at})).toBe('Workflow reported a failed job');
    expect(runStatusTitle({status: 'finished', ended: 'stale', updated_at: at})).toBe('No new data since ' + local);
    expect(runStatusTitle({status: 'running', ended: null, updated_at: at})).toBe('Last data ' + local);
    expect(runStatusTitle({status: 'running'})).toBeNull();
  });

  test('an API run keeps its status; one without is worked out', () => {
    const sent = {state: 'running', updated_at: ago(RUN_IDLE_MS * 2), status: 'running', ended: null};
    expect(withRunStatus(sent, now)).toBe(sent);
    expect(withRunStatus({state: 'running', updated_at: ago(RUN_IDLE_MS * 2)}, now))
      .toMatchObject({status: 'finished', ended: 'stale'});
  });
});

const mount = (element) => render(<MantineProvider>{element}</MantineProvider>);
// A status badge's tooltip text, through its aria-describedby.
const tip = (badge) => document.getElementById(badge.getAttribute('aria-describedby'))?.textContent ?? null;
const badge = () => document.querySelector('.run-status');

describe('status badges', () => {
  const recent = new Date(Date.now() - 60_000).toISOString();
  const old = new Date(Date.now() - 2 * RUN_IDLE_MS).toISOString();
  const cases = [
    ['completed', recent, 'finished', 'Workflow finished normally'],
    ['failed', recent, 'finished', 'Workflow reported a failed job'],
    ['running', old, 'finished', 'No new data since ' + new Date(old).toLocaleString()],
    ['running', recent, 'running', 'Last data ' + new Date(recent).toLocaleString()],
  ];
  for (const [state, updated, status, title] of cases)
    test(`a ${state} run last written ${updated === old ? '2 days' : 'a minute'} ago shows ${status}`, () => {
      const run = {key: 'k', title: 'Run', state, updated_at: updated, progress: {}, ...runStatus({state, updated_at: updated})};
      mount(<RunCard run={run} stats={{loading: true}} />);
      expect(badge().textContent).toBe(status);
      expect(tip(badge())).toBe(title);
      // No red failure styling, and no stored state shown.
      expect(badge().outerHTML).not.toMatch(/red/);
      expect(screen.queryByText(state === 'running' ? 'stale' : state, {selector: '.run-status *'})).toBeNull();
    });

  test('the reason is reachable by keyboard: focusable, named and described by a bubble', () => {
    mount(<RunCard run={{key: 'k', title: 'Run', state: 'failed', updated_at: recent, progress: {},
      ...runStatus({state: 'failed', updated_at: recent})}} stats={{loading: true}} />);
    const named = screen.getByLabelText('finished: Workflow reported a failed job');
    expect(named).toBe(badge());
    expect(named.tabIndex).toBe(0);
    named.focus();
    expect(document.activeElement).toBe(named);
    const bubble = document.getElementById(named.getAttribute('aria-describedby'));
    expect(bubble.getAttribute('role')).toBe('tooltip');
    expect(bubble.textContent).toBe('Workflow reported a failed job');
    expect(named.hasAttribute('title')).toBe(false);
  });

  test('a run header shows the run’s status; a live data.json report shows running', () => {
    const {unmount} = mount(
      <ReportHeader report={{title: 'R'}} run={{status: 'finished', ended: 'failed', updated_at: recent}} status="" />,
    );
    expect(badge().textContent).toBe('finished');
    expect(tip(badge())).toBe('Workflow reported a failed job');
    unmount();
    const live = mount(<ReportHeader report={{title: 'R', live: true}} status="" />);
    expect(badge().textContent).toBe('running');
    expect(badge().hasAttribute('aria-describedby')).toBe(false);
    live.unmount();
    mount(<ReportHeader report={{title: 'R', live: false}} status="" />);
    expect(badge()).toBeNull();
  });
});
