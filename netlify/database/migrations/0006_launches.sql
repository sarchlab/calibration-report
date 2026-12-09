-- Launches as a point property (README, "Launches"). A point may name the
-- kernel launch it measures, {"kernel": ..., "index": k}, k counting the
-- kernel's calls within the point's case. Plots are keyed by (group,
-- benchmark, params, kernel), kernel NULL for points without a launch, and
-- points by (plot, x, launch index), launch NULL likewise. `launched`
-- columns tie a point to its plot's kind, so a plot never mixes points with
-- and without a launch. Runs written before this migration keep `launch`
-- inside non_scaling_params, as an ordinary parameter.
--
-- Benchmarks may name a default promoted parameter, `promote`: a declared
-- non-scaling parameter, fixed at declaration like the scaling parameter.

-- Every lock this migration needs, taken at once before any change, so it
-- cannot deadlock with live writers (cr.put_points, cr.open_run,
-- cr.finish_run) or hosted read transactions. Taking them statement by
-- statement did: the migration held cr.plots and waited for cr.benchmarks,
-- held by a transaction that then waited for cr.plots. The tables are the
-- ones altered here (cr.benchmarks, cr.plots, cr.points) and the ones
-- their new foreign keys reference (cr.params, cr.plots), in the order in
-- which put_points first touches them: benchmarks, params, plots, points.
-- cr.runs comes first: every writer and every read transaction touches
-- cr.runs before any of the others (cr.lock_run, open_run's INSERT,
-- currentRun and the manifest query; open_run's project check reads only
-- cr.projects, which this migration leaves alone). So the migration waits
-- until the transactions in flight end, holding nothing else meanwhile,
-- and every new one waits for it at cr.runs, before holding any table it
-- needs. LOCK TABLE takes its tables in the order listed. No lock_timeout:
-- a timed-out migration is a failed deploy too, while waiting cannot
-- deadlock and lasts only as long as the longest transaction in flight.
-- Apply it with producers drained: a put_points call queued behind it
-- resumes with the old function body, whose ON CONFLICT names the plots key
-- replaced here, and fails (42P10).
LOCK TABLE cr.runs, cr.benchmarks, cr.params, cr.plots, cr.points IN ACCESS EXCLUSIVE MODE;

ALTER TABLE cr.plots
  ADD COLUMN kernel text CHECK (kernel <> '' AND octet_length(kernel) <= 200 AND kernel !~ '[[:cntrl:]]'),
  ADD COLUMN launched boolean GENERATED ALWAYS AS (kernel IS NOT NULL) STORED,
  DROP CONSTRAINT plots_group_id_benchmark_id_params_key,
  ADD CONSTRAINT plots_group_id_benchmark_id_params_kernel_key
    UNIQUE NULLS NOT DISTINCT (group_id, benchmark_id, params, kernel),
  ADD CONSTRAINT plots_id_launched_key UNIQUE (id, launched);

ALTER TABLE cr.points
  ADD COLUMN launch integer CHECK (launch >= 1),
  ADD COLUMN launched boolean GENERATED ALWAYS AS (launch IS NOT NULL) STORED,
  DROP CONSTRAINT points_plot_id_x_key,
  ADD CONSTRAINT points_plot_id_x_launch_key UNIQUE NULLS NOT DISTINCT (plot_id, x, launch),
  ADD CONSTRAINT points_plot_launched_fkey FOREIGN KEY (plot_id, launched)
    REFERENCES cr.plots (id, launched) ON DELETE CASCADE;

DROP INDEX cr.points_group_id_id_benchmark_id_plot_id_x_idx;
CREATE INDEX ON cr.points (group_id) INCLUDE (id, benchmark_id, plot_id, x, launch);

ALTER TABLE cr.benchmarks ADD COLUMN promote text;
ALTER TABLE cr.benchmarks
  ADD FOREIGN KEY (id, promote) REFERENCES cr.params (benchmark_id, key)
  DEFERRABLE INITIALLY DEFERRED;

-- As in 0001, plus `promote`.
CREATE OR REPLACE FUNCTION cr.check_benchmark(k text, b json) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  p text;
  v json;
  ctx text := 'benchmarks.' || k;
BEGIN
  PERFORM cr.check_object(b, ARRAY['scaling_param', 'params', 'values', 'promote'],
    ARRAY['scaling_param', 'params', 'values'], ctx);
  PERFORM cr.check_string(b -> 'scaling_param', ctx || '.scaling_param');
  PERFORM cr.check_object(b -> 'params', NULL, NULL, ctx || '.params');
  PERFORM cr.check_object(b -> 'values', NULL, NULL, ctx || '.values');
  IF NOT EXISTS (SELECT FROM json_object_keys(b -> 'params')) THEN
    PERFORM cr.fail(ctx || '.params must not be empty');
  END IF;
  IF NOT EXISTS (SELECT FROM json_object_keys(b -> 'values')) THEN
    PERFORM cr.fail(ctx || '.values must not be empty');
  END IF;
  IF (SELECT count(*) FROM json_object_keys(b -> 'params')) > 32 THEN
    PERFORM cr.fail(ctx || ' declares more than 32 parameters');
  END IF;
  IF (SELECT count(*) FROM json_object_keys(b -> 'values')) > 64 THEN
    PERFORM cr.fail(ctx || ' declares more than 64 series');
  END IF;
  IF (b -> 'params' -> (b ->> 'scaling_param')) IS NULL THEN
    PERFORM cr.fail(ctx || '.scaling_param is not a declared parameter');
  END IF;
  IF b -> 'promote' IS NOT NULL THEN
    IF (b -> 'params' -> cr.check_string(b -> 'promote', ctx || '.promote')) IS NULL
       OR b ->> 'promote' = b ->> 'scaling_param' THEN
      PERFORM cr.fail(ctx || '.promote is not a declared parameter other than the scaling parameter');
    END IF;
  END IF;
  FOR p, v IN SELECT * FROM json_each(b -> 'params') LOOP
    PERFORM cr.check_object(v, ARRAY['unit'], ARRAY['unit'], ctx || '.params.' || p);
    PERFORM cr.check_string(v -> 'unit', ctx || '.params.' || p || '.unit', true);
  END LOOP;
  FOR p, v IN SELECT * FROM json_each(b -> 'values') LOOP
    PERFORM cr.check_object(v, ARRAY['name', 'unit', 'role'], ARRAY['name', 'unit'], ctx || '.values.' || p);
    PERFORM cr.check_string(v -> 'name', ctx || '.values.' || p || '.name');
    PERFORM cr.check_string(v -> 'unit', ctx || '.values.' || p || '.unit', true);
    IF v -> 'role' IS NOT NULL AND (json_typeof(v -> 'role') <> 'string'
        OR v ->> 'role' NOT IN ('hardware_measurement', 'simulator_output')) THEN
      PERFORM cr.fail(ctx || '.values.' || p || '.role must be hardware_measurement or simulator_output');
    END IF;
  END LOOP;
END $$;

-- As in 0004, plus benchmarks.promote.
CREATE OR REPLACE FUNCTION cr.open_run(run_key text, report json, benchmarks json, progress json)
RETURNS bigint
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  run cr.runs;
  created boolean;
  changed boolean;
  g_key text;
  g json;
  b_key text;
  b json;
  b_id bigint;
  stored_scaling text;
  stored_promote text;
  p_key text;
  p json;
  s_key text;
  s json;
  ord integer;
  conflict cr.series;
BEGIN
  PERFORM cr.check_report(report);
  PERFORM cr.check_progress(progress);
  PERFORM cr.check_object(benchmarks, NULL, NULL, 'benchmarks');
  IF NOT EXISTS (SELECT FROM json_each(benchmarks)) THEN
    PERFORM cr.fail('benchmarks must not be empty');
  END IF;
  FOR b_key, b IN SELECT * FROM json_each(benchmarks) LOOP
    PERFORM cr.check_benchmark(b_key, b);
  END LOOP;

  INSERT INTO cr.runs (key, title, description, progress)
  VALUES (run_key, report ->> 'title', report ->> 'description', progress::jsonb)
  ON CONFLICT (key) DO NOTHING;
  created := FOUND;
  run := cr.lock_run(run_key);
  IF run.state = 'completed' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'run "' || run_key || '" is completed';
  END IF;
  changed := created;
  IF NOT created THEN
    IF run.title <> report ->> 'title' OR run.description <> report ->> 'description' THEN
      UPDATE cr.runs SET title = report ->> 'title', description = report ->> 'description'
      WHERE id = run.id;
      changed := true;
    END IF;
    IF run.state = 'failed' THEN
      UPDATE cr.runs SET state = 'running' WHERE id = run.id;
      changed := true;
    END IF;
  END IF;

  FOR g_key, g IN SELECT * FROM json_each(report -> 'groups') LOOP
    IF EXISTS (SELECT FROM cr.groups WHERE run_id = run.id AND key = g_key) THEN
      IF NOT EXISTS (SELECT FROM cr.groups WHERE run_id = run.id AND key = g_key AND name = g ->> 'name') THEN
        PERFORM cr.fail('report.groups.' || g_key || '.name differs from the stored name');
      END IF;
      IF NOT EXISTS (SELECT FROM cr.groups WHERE run_id = run.id AND key = g_key
                     AND headline = coalesce((g ->> 'headline')::boolean, false)) THEN
        PERFORM cr.fail('report.groups.' || g_key || '.headline differs from the stored value');
      END IF;
    ELSE
      INSERT INTO cr.groups (run_id, key, name, headline)
      VALUES (run.id, g_key, g ->> 'name', coalesce((g ->> 'headline')::boolean, false));
      changed := true;
    END IF;
  END LOOP;

  FOR b_key, b IN SELECT * FROM json_each(benchmarks) LOOP
    SELECT id, scaling_param, promote INTO b_id, stored_scaling, stored_promote
    FROM cr.benchmarks WHERE run_id = run.id AND key = b_key;
    IF FOUND THEN
      IF stored_scaling <> b ->> 'scaling_param' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.scaling_param differs from the stored value');
      END IF;
      IF stored_promote IS DISTINCT FROM b ->> 'promote' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.promote differs from the stored value');
      END IF;
      -- The parameter set (names, units, order) is frozen at declaration:
      -- every (ordinal, key, unit) must match on both sides.
      IF EXISTS (
        SELECT FROM (SELECT ordinal, key, unit FROM cr.params WHERE benchmark_id = b_id) stored
        FULL JOIN (
          SELECT (n - 1)::integer AS ordinal, d.key, d.value ->> 'unit' AS unit
          FROM json_each(b -> 'params') WITH ORDINALITY AS d(key, value, n)
        ) declared USING (ordinal, key, unit)
        WHERE stored.ordinal IS NULL OR declared.ordinal IS NULL
      ) THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.params differ from the stored parameters');
      END IF;
    ELSE
      INSERT INTO cr.benchmarks (run_id, key, scaling_param, promote)
      VALUES (run.id, b_key, b ->> 'scaling_param', b ->> 'promote') RETURNING id INTO b_id;
      ord := 0;
      FOR p_key, p IN SELECT * FROM json_each(b -> 'params') LOOP
        INSERT INTO cr.params (benchmark_id, key, unit, ordinal) VALUES (b_id, p_key, p ->> 'unit', ord);
        ord := ord + 1;
      END LOOP;
      changed := true;
    END IF;

    FOR s_key, s IN SELECT * FROM json_each(b -> 'values') LOOP
      IF EXISTS (SELECT FROM cr.series WHERE benchmark_id = b_id AND key = s_key) THEN
        IF NOT EXISTS (SELECT FROM cr.series WHERE benchmark_id = b_id AND key = s_key
                       AND name = s ->> 'name' AND unit = s ->> 'unit'
                       AND role IS NOT DISTINCT FROM s ->> 'role') THEN
          PERFORM cr.fail('benchmarks.' || b_key || '.values.' || s_key || ' differs from the stored series');
        END IF;
      ELSE
        -- A role-tagged key means the same series everywhere in the run.
        SELECT se.* INTO conflict FROM cr.series se JOIN cr.benchmarks be ON be.id = se.benchmark_id
        WHERE be.run_id = run.id AND se.key = s_key
          AND (se.role IS NOT NULL OR s ->> 'role' IS NOT NULL)
          AND (se.name, se.unit, se.role) IS DISTINCT FROM (s ->> 'name', s ->> 'unit', s ->> 'role')
        LIMIT 1;
        IF FOUND THEN
          PERFORM cr.fail('benchmarks.' || b_key || '.values.' || s_key
            || ' differs from the role-tagged series "' || s_key || '" declared by another benchmark');
        END IF;
        INSERT INTO cr.series (benchmark_id, key, name, unit, role)
        VALUES (b_id, s_key, s ->> 'name', s ->> 'unit', s ->> 'role');
        changed := true;
      END IF;
    END LOOP;
  END LOOP;

  IF changed THEN
    IF (SELECT count(*) FROM cr.groups WHERE run_id = run.id) > 16 THEN
      PERFORM cr.fail('a run has at most 16 groups');
    END IF;
    IF (SELECT count(*) FROM cr.benchmarks WHERE run_id = run.id) > 1000 THEN
      PERFORM cr.fail('a run has at most 1,000 benchmarks');
    END IF;
    -- Appending series can exceed the per-benchmark cap that each call checks.
    SELECT be.key INTO b_key FROM cr.benchmarks be JOIN cr.series se ON se.benchmark_id = be.id
    WHERE be.run_id = run.id AND be.key IN (SELECT json_object_keys(benchmarks))
    GROUP BY be.id, be.key HAVING count(*) > 64 LIMIT 1;
    IF FOUND THEN
      PERFORM cr.fail('benchmarks.' || b_key || ' has more than 64 series');
    END IF;
    IF (SELECT count(DISTINCT se.key) FROM cr.series se JOIN cr.benchmarks be ON be.id = se.benchmark_id
        WHERE be.run_id = run.id AND se.role IS NOT NULL) > 32 THEN
      PERFORM cr.fail('a run has at most 32 role-tagged series keys');
    END IF;
    IF octet_length(cr.declared_metadata(run.id)::text) > 2 * 1024 * 1024 THEN
      PERFORM cr.fail('a run''s declared metadata exceeds 2 MB');
    END IF;
    UPDATE cr.runs SET revision = revision + 1, updated_at = now() WHERE id = run.id;
  END IF;
  RETURN run.id;
END $$;

-- As in 0004, plus benchmarks.promote.
CREATE OR REPLACE FUNCTION cr.declared_metadata(run bigint) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'report', (SELECT jsonb_build_object('title', title, 'description', description,
                 'groups', (SELECT coalesce(jsonb_object_agg(key, jsonb_build_object('name', name)
                              || CASE WHEN headline THEN '{"headline": true}'::jsonb ELSE '{}' END), '{}')
                            FROM cr.groups WHERE run_id = run))
               FROM cr.runs WHERE id = run),
    'benchmarks', (SELECT coalesce(jsonb_object_agg(b.key, jsonb_strip_nulls(jsonb_build_object(
        'scaling_param', b.scaling_param,
        'promote', b.promote,
        'params', (SELECT jsonb_object_agg(p.key, jsonb_build_object('unit', p.unit))
                   FROM cr.params p WHERE p.benchmark_id = b.id),
        'values', (SELECT jsonb_object_agg(s.key, jsonb_strip_nulls(
                     jsonb_build_object('name', s.name, 'unit', s.unit, 'role', s.role)))
                   FROM cr.series s WHERE s.benchmark_id = b.id)))), '{}')
      FROM cr.benchmarks b WHERE b.run_id = run));
$$;

-- As in 0001, plus points' `launch`.
CREATE OR REPLACE FUNCTION cr.put_points(run_key text, points json, progress json DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = cr, pg_temp AS $$
DECLARE
  run cr.runs;
  point json;
  i bigint;
  ctx text;
  g_id bigint;
  b_id bigint;
  b_scaling text;
  nsp jsonb;
  px double precision;
  lv json;
  k text;
  li integer;
  plot bigint;
  pt bigint;
  touched bigint[] := '{}';
  s_key text;
  v json;
  status json;
  s_id bigint;
BEGIN
  run := cr.lock_run(run_key);
  PERFORM cr.require_state(run, 'running');
  IF progress IS NOT NULL AND json_typeof(progress) <> 'null' THEN
    PERFORM cr.check_progress(progress);
  END IF;
  IF points IS NULL OR json_typeof(points) <> 'array' THEN
    PERFORM cr.fail('points must be an array');
  END IF;

  FOR point, i IN SELECT * FROM json_array_elements(points) WITH ORDINALITY LOOP
    ctx := 'points[' || (i - 1) || ']';
    PERFORM cr.check_object(point, ARRAY['group', 'benchmark', 'x', 'non_scaling_params', 'launch', 'values', 'statuses'],
      ARRAY['group', 'benchmark', 'x', 'non_scaling_params', 'values'], ctx);
    SELECT id INTO g_id FROM cr.groups
    WHERE run_id = run.id AND key = cr.check_string(point -> 'group', ctx || '.group');
    IF NOT FOUND THEN
      PERFORM cr.fail(ctx || '.group "' || (point ->> 'group') || '" is not declared');
    END IF;
    SELECT id, scaling_param INTO b_id, b_scaling FROM cr.benchmarks
    WHERE run_id = run.id AND key = cr.check_string(point -> 'benchmark', ctx || '.benchmark');
    IF NOT FOUND THEN
      PERFORM cr.fail(ctx || '.benchmark "' || (point ->> 'benchmark') || '" is not declared');
    END IF;
    IF json_typeof(point -> 'x') <> 'number' THEN
      PERFORM cr.fail(ctx || '.x must be a number');
    END IF;
    px := (point ->> 'x')::double precision;

    PERFORM cr.check_object(point -> 'non_scaling_params', NULL, NULL, ctx || '.non_scaling_params');
    IF (SELECT array_agg(key ORDER BY key) FROM json_object_keys(point -> 'non_scaling_params') AS key)
       IS DISTINCT FROM
       (SELECT array_agg(key ORDER BY key) FROM cr.params WHERE benchmark_id = b_id AND key <> b_scaling) THEN
      PERFORM cr.fail(ctx || '.non_scaling_params must name exactly the declared parameters other than "'
        || b_scaling || '"');
    END IF;
    nsp := (point -> 'non_scaling_params')::jsonb;

    -- A launch names its kernel and its index among the kernel's calls.
    lv := point -> 'launch';
    k := NULL;
    li := NULL;
    IF lv IS NOT NULL THEN
      PERFORM cr.check_object(lv, ARRAY['kernel', 'index'], ARRAY['kernel', 'index'], ctx || '.launch');
      k := cr.check_string(lv -> 'kernel', ctx || '.launch.kernel');
      IF octet_length(k) > 200 OR k ~ '[[:cntrl:]]' THEN
        PERFORM cr.fail(ctx || '.launch.kernel must be at most 200 bytes without control characters');
      END IF;
      IF json_typeof(lv -> 'index') <> 'number'
         OR (lv ->> 'index')::numeric <> trunc((lv ->> 'index')::numeric)
         OR (lv ->> 'index')::numeric NOT BETWEEN 1 AND 2147483647 THEN
        PERFORM cr.fail(ctx || '.launch.index must be an integer from 1 to 2147483647');
      END IF;
      li := (lv ->> 'index')::numeric::integer;
    END IF;

    PERFORM cr.check_object(point -> 'values', NULL, NULL, ctx || '.values');
    IF NOT EXISTS (SELECT FROM json_object_keys(point -> 'values')) THEN
      PERFORM cr.fail(ctx || '.values must not be empty');
    END IF;
    IF point -> 'statuses' IS NOT NULL THEN
      PERFORM cr.check_object(point -> 'statuses', NULL, NULL, ctx || '.statuses');
    END IF;

    -- A plot is a (group, benchmark, params, kernel); a point is a plot's
    -- (x, launch index). A plot's points all have a launch or none do.
    INSERT INTO cr.plots (run_id, group_id, benchmark_id, params, kernel)
    VALUES (run.id, g_id, b_id, nsp, k)
    ON CONFLICT (group_id, benchmark_id, params, kernel) DO NOTHING;
    SELECT id INTO plot FROM cr.plots
    WHERE group_id = g_id AND benchmark_id = b_id AND params = nsp AND kernel IS NOT DISTINCT FROM k;
    INSERT INTO cr.points (plot_id, group_id, benchmark_id, x, launch) VALUES (plot, g_id, b_id, px, li)
    ON CONFLICT (plot_id, x, launch) DO NOTHING;
    SELECT id INTO pt FROM cr.points WHERE plot_id = plot AND x = px AND launch IS NOT DISTINCT FROM li;
    IF NOT plot = ANY (touched) THEN
      touched := touched || plot;
    END IF;

    -- Each series named in values or statuses replaces its stored observation.
    FOR s_key IN
      SELECT key FROM json_object_keys(point -> 'values') AS key
      UNION
      SELECT key FROM json_object_keys(coalesce(point -> 'statuses', '{}')) AS key
    LOOP
      SELECT id INTO s_id FROM cr.series WHERE benchmark_id = b_id AND key = s_key;
      IF NOT FOUND THEN
        PERFORM cr.fail(ctx || ': series "' || s_key || '" is not declared by benchmark "'
          || (point ->> 'benchmark') || '"');
      END IF;
      v := point -> 'values' -> s_key;
      IF v IS NOT NULL AND json_typeof(v) NOT IN ('number', 'null') THEN
        PERFORM cr.fail(ctx || '.values.' || s_key || ' must be a number or null');
      END IF;
      status := point -> 'statuses' -> s_key;
      IF status IS NOT NULL THEN
        PERFORM cr.check_object(status, ARRAY['state', 'reason', 'symbol'], ARRAY['state'],
          ctx || '.statuses.' || s_key);
        PERFORM cr.check_string(status -> 'state', ctx || '.statuses.' || s_key || '.state');
        IF status ->> 'state' NOT IN ('queued', 'running', 'failed', 'verification_failed',
                                     'timeout', 'memory_limit', 'unsupported') THEN
          PERFORM cr.fail(ctx || '.statuses.' || s_key || '.state "' || (status ->> 'state') || '" is unknown');
        END IF;
        IF status -> 'reason' IS NOT NULL THEN
          PERFORM cr.check_string(status -> 'reason', ctx || '.statuses.' || s_key || '.reason');
        END IF;
        IF status -> 'symbol' IS NOT NULL THEN
          PERFORM cr.check_string(status -> 'symbol', ctx || '.statuses.' || s_key || '.symbol');
        END IF;
      END IF;
      INSERT INTO cr.observations AS o (point_id, benchmark_id, series_id, in_values, value, state, reason, symbol)
      VALUES (pt, b_id, s_id, v IS NOT NULL,
              CASE WHEN json_typeof(v) = 'number' THEN (v #>> '{}')::double precision END,
              status ->> 'state', status ->> 'reason', status ->> 'symbol')
      ON CONFLICT (point_id, series_id) DO UPDATE
        SET in_values = excluded.in_values, value = excluded.value, state = excluded.state,
            reason = excluded.reason, symbol = excluded.symbol;
    END LOOP;
  END LOOP;

  -- Same rule as indexReport's row filter: a finite value, or a drawn status.
  UPDATE cr.plots pl SET visible = EXISTS (
    SELECT FROM cr.points p JOIN cr.observations o ON o.point_id = p.id
    WHERE p.plot_id = pl.id
      AND (o.value IS NOT NULL
           OR o.state IN ('failed', 'verification_failed', 'timeout', 'memory_limit', 'unsupported', 'running')))
  WHERE pl.id = ANY (touched);

  UPDATE cr.runs SET
    progress = CASE WHEN put_points.progress IS NULL OR json_typeof(put_points.progress) = 'null'
                    THEN cr.runs.progress ELSE put_points.progress::jsonb END,
    revision = revision + 1,
    updated_at = now()
  WHERE id = run.id;
END $$;
