-- A producer may mark groups of a run as headline groups: the default Overview
-- summary covers them. A run without headline groups is summarized over all
-- its groups. A group's flag is fixed when the group is declared, like its
-- name; omitting it means false.
ALTER TABLE cr.groups ADD COLUMN headline boolean NOT NULL DEFAULT false;

-- As in 0001, plus groups.headline.
CREATE OR REPLACE FUNCTION cr.check_report(report json) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  k text;
  v json;
BEGIN
  PERFORM cr.check_object(report, ARRAY['title', 'description', 'live', 'groups'],
    ARRAY['title', 'description', 'live', 'groups'], 'report');
  PERFORM cr.check_string(report -> 'title', 'report.title');
  PERFORM cr.check_string(report -> 'description', 'report.description', true);
  IF json_typeof(report -> 'live') <> 'boolean' THEN
    PERFORM cr.fail('report.live must be a boolean');
  END IF;
  PERFORM cr.check_object(report -> 'groups', NULL, NULL, 'report.groups');
  IF NOT EXISTS (SELECT FROM json_object_keys(report -> 'groups')) THEN
    PERFORM cr.fail('report.groups must not be empty');
  END IF;
  FOR k, v IN SELECT * FROM json_each(report -> 'groups') LOOP
    PERFORM cr.check_object(v, ARRAY['name', 'headline'], ARRAY['name'], 'report.groups.' || k);
    PERFORM cr.check_string(v -> 'name', 'report.groups.' || k || '.name');
    IF v -> 'headline' IS NOT NULL AND json_typeof(v -> 'headline') <> 'boolean' THEN
      PERFORM cr.fail('report.groups.' || k || '.headline must be a boolean');
    END IF;
  END LOOP;
END $$;

-- As in 0001, plus groups.headline.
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
    SELECT id, scaling_param INTO b_id, stored_scaling
    FROM cr.benchmarks WHERE run_id = run.id AND key = b_key;
    IF FOUND THEN
      IF stored_scaling <> b ->> 'scaling_param' THEN
        PERFORM cr.fail('benchmarks.' || b_key || '.scaling_param differs from the stored value');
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
      INSERT INTO cr.benchmarks (run_id, key, scaling_param)
      VALUES (run.id, b_key, b ->> 'scaling_param') RETURNING id INTO b_id;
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

-- As in 0001, plus groups.headline.
CREATE OR REPLACE FUNCTION cr.declared_metadata(run bigint) RETURNS jsonb
LANGUAGE sql STABLE AS $$
  SELECT jsonb_build_object(
    'report', (SELECT jsonb_build_object('title', title, 'description', description,
                 'groups', (SELECT coalesce(jsonb_object_agg(key, jsonb_build_object('name', name)
                              || CASE WHEN headline THEN '{"headline": true}'::jsonb ELSE '{}' END), '{}')
                            FROM cr.groups WHERE run_id = run))
               FROM cr.runs WHERE id = run),
    'benchmarks', (SELECT coalesce(jsonb_object_agg(b.key, jsonb_build_object(
        'scaling_param', b.scaling_param,
        'params', (SELECT jsonb_object_agg(p.key, jsonb_build_object('unit', p.unit))
                   FROM cr.params p WHERE p.benchmark_id = b.id),
        'values', (SELECT jsonb_object_agg(s.key, jsonb_strip_nulls(
                     jsonb_build_object('name', s.name, 'unit', s.unit, 'role', s.role)))
                   FROM cr.series s WHERE s.benchmark_id = b.id))), '{}')
      FROM cr.benchmarks b WHERE b.run_id = run));
$$;
