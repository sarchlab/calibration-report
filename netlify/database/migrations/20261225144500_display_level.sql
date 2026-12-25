-- Optional scope for the existing chart preferences. NULL keeps both
-- levels using their declared defaults on new and existing benchmarks.
ALTER TABLE cr.benchmarks ADD COLUMN display_level text
  CHECK (display_level IN ('program', 'kernel'));

ALTER TABLE cr.benchmarks ADD COLUMN promote_breaks double precision[]
  CHECK (promote_breaks IS NULL OR (
    promote IS NOT NULL AND array_ndims(promote_breaks) = 1 AND array_lower(promote_breaks, 1) = 1
    AND cardinality(promote_breaks) BETWEEN 1 AND 2
    AND promote_breaks[1] IS NOT NULL AND promote_breaks[1] > '-Infinity' AND promote_breaks[1] < 'Infinity'
    AND (cardinality(promote_breaks) = 1 OR
         (promote_breaks[2] IS NOT NULL AND promote_breaks[2] > promote_breaks[1] AND promote_breaks[2] < 'Infinity'))
  ));

CREATE OR REPLACE FUNCTION cr.check_benchmark(k text, b json) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  p text;
  v json;
  previous_bound double precision;
  ctx text := 'benchmarks.' || k;
BEGIN
  PERFORM cr.check_object(b, ARRAY['scaling_param', 'params', 'values', 'promote', 'promote_breaks', 'divide_by_x', 'display_level'],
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
  IF b -> 'divide_by_x' IS NOT NULL AND json_typeof(b -> 'divide_by_x') <> 'boolean' THEN
    PERFORM cr.fail(ctx || '.divide_by_x must be a boolean');
  END IF;
  IF b -> 'display_level' IS NOT NULL AND (json_typeof(b -> 'display_level') <> 'string'
      OR b ->> 'display_level' NOT IN ('program', 'kernel')) THEN
    PERFORM cr.fail(ctx || '.display_level must be program or kernel');
  END IF;
  IF b -> 'promote' IS NOT NULL THEN
    IF (b -> 'params' -> cr.check_string(b -> 'promote', ctx || '.promote')) IS NULL
       OR b ->> 'promote' = b ->> 'scaling_param' THEN
      PERFORM cr.fail(ctx || '.promote is not a declared parameter other than the scaling parameter');
    END IF;
  END IF;
  IF b -> 'promote_breaks' IS NOT NULL THEN
    IF b -> 'promote' IS NULL OR json_typeof(b -> 'promote_breaks') <> 'array' THEN
      PERFORM cr.fail(ctx || '.promote_breaks requires promote and an array of bounds');
    END IF;
    IF json_array_length(b -> 'promote_breaks') NOT BETWEEN 1 AND 2 THEN
      PERFORM cr.fail(ctx || '.promote_breaks must have one or two bounds');
    END IF;
    FOR v IN SELECT value FROM json_array_elements(b -> 'promote_breaks') LOOP
      IF json_typeof(v) <> 'number' OR NOT pg_input_is_valid(v::text, 'double precision') THEN
        PERFORM cr.fail(ctx || '.promote_breaks must contain finite numbers');
      END IF;
      IF previous_bound >= v::text::double precision THEN
        PERFORM cr.fail(ctx || '.promote_breaks must be strictly increasing');
      END IF;
      previous_bound := v::text::double precision;
    END LOOP;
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

-- As in 20261225131000, plus display_level and promote_breaks.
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
  stored_divide boolean;
  stored_level text;
  stored_breaks double precision[];
  declared_breaks double precision[];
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
    declared_breaks := CASE WHEN b -> 'promote_breaks' IS NOT NULL THEN
      ARRAY(SELECT value::double precision FROM json_array_elements_text(b -> 'promote_breaks')) END;
    SELECT id, scaling_param, promote, divide_by_x, display_level, promote_breaks
    INTO b_id, stored_scaling, stored_promote, stored_divide, stored_level, stored_breaks
    FROM cr.benchmarks WHERE run_id = run.id AND key = b_key;
    IF FOUND THEN
      IF stored_scaling <> b ->> 'scaling_param' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.scaling_param differs from the stored value');
      END IF;
      IF stored_promote IS DISTINCT FROM b ->> 'promote' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.promote differs from the stored value');
      END IF;
      -- Older writers may omit these optional fields when resuming a run.
      IF b -> 'divide_by_x' IS NOT NULL
         AND stored_divide IS DISTINCT FROM (b ->> 'divide_by_x')::boolean THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.divide_by_x differs from the stored value');
      END IF;
      IF b -> 'display_level' IS NOT NULL AND stored_level IS DISTINCT FROM b ->> 'display_level' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.display_level differs from the stored value');
      END IF;
      IF declared_breaks IS NOT NULL AND stored_breaks IS DISTINCT FROM declared_breaks THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.promote_breaks differs from the stored value');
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
      INSERT INTO cr.benchmarks (run_id, key, scaling_param, promote, divide_by_x, display_level, promote_breaks)
      VALUES (run.id, b_key, b ->> 'scaling_param', b ->> 'promote',
              (b ->> 'divide_by_x')::boolean, b ->> 'display_level', declared_breaks) RETURNING id INTO b_id;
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

-- As in 20261225131000, plus display_level and promote_breaks.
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
        'promote_breaks', b.promote_breaks,
        'divide_by_x', b.divide_by_x,
        'display_level', b.display_level,
        'params', (SELECT jsonb_object_agg(p.key, jsonb_build_object('unit', p.unit))
                   FROM cr.params p WHERE p.benchmark_id = b.id),
        'values', (SELECT jsonb_object_agg(s.key, jsonb_strip_nulls(
                     jsonb_build_object('name', s.name, 'unit', s.unit, 'role', s.role)))
                   FROM cr.series s WHERE s.benchmark_id = b.id)))), '{}')
      FROM cr.benchmarks b WHERE b.run_id = run));
$$;
