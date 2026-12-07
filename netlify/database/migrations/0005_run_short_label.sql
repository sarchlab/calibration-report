ALTER TABLE cr.runs ADD COLUMN short_label text;

UPDATE cr.runs
SET title = 'MGPUSim v5.6.0 MI300X calibration',
    short_label = 'v5.6.0',
    revision = revision + 1
WHERE project_key = 'mgpusim' AND key = 'mgpusim-mi300x-preview-c9ae7dc1';
